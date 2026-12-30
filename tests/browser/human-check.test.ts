import { test } from "node:test";
import assert from "node:assert/strict";
import {
  releaseHumanCheck,
  resumeHumanCheck,
  runBrowserCommands,
  workerStatus,
} from "../../src/browser/client.ts";
import {
  cleanupSandbox,
  makeSandbox,
  readFakeState,
  readLog,
  readWorkerState,
  sleep,
  startWorker,
  stopWorkerProc,
} from "./helpers.ts";

test("human-check policy keeps the one tab open, blocks operations, and release closes it", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const blocked = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/cuba.html", "get text"],
      { home: sandbox.home, blockedUrlPatterns: ["cuba.html"] },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "human_check_required");
    assert.equal(blocked.exitCode, 5);
    assert.equal(blocked.tabId, "1");
    assert.match(blocked.url, /cuba\.html$/);
    assert.equal(blocked.title, "CUBA human verification");

    const fakeOpen = readFakeState(sandbox);
    assert.equal(fakeOpen.tabs.length, 1);
    assert.equal(fakeOpen.tabs[0].id, "1");

    const status = await workerStatus({ home: sandbox.home });
    assert.equal(status.awaitingHuman.tabId, "1");
    assert.equal(status.awaitingHuman.url, blocked.url);
    assert.equal(status.tab.awaitingHuman, true);

    const second = await runBrowserCommands("freebuff-26", ["goto https://example.com/other", "get text"], {
      home: sandbox.home,
    });
    assert.equal(second.ok, false);
    assert.equal(second.code, "human_check_required");
    assert.equal(readFakeState(sandbox).maxOpenTabs, 1);
    assert.equal(readLog(sandbox).filter((entry) => entry.event === "tab_open").length, 1);

    const released = await releaseHumanCheck({ home: sandbox.home });
    assert.equal(released.ok, true, JSON.stringify(released));
    assert.equal(released.released, true);
    assert.equal(released.tabId, "1");
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    const closes = readLog(sandbox).filter((entry) => entry.event === "tab_close");
    assert.equal(closes.length, 1);
    assert.equal(closes[0].owner, "hermes");
    assert.equal(readWorkerState(sandbox).awaitingHuman, null);

    const after = await runBrowserCommands("hermes", ["goto https://example.com/after", "get text"], {
      home: sandbox.home,
    });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.equal(readFakeState(sandbox).tabs.length, 0);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("resume clears the handoff and the next operation reuses and closes the held tab", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const blocked = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/cuba.html"],
      { home: sandbox.home, blockedUrlPatterns: ["cuba.html"] },
    );
    assert.equal(blocked.code, "human_check_required");

    const resumed = await resumeHumanCheck({ home: sandbox.home });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.resumed, true);

    const next = await runBrowserCommands("hermes", ["get text"], { home: sandbox.home });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(next.tabId, "1");
    assert.match(next.output, /cuba\.html/);
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    const log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 1);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 1);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("a crashed worker leaves an orphan tab; a fresh worker refuses to open anything", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  let proc2 = null;
  try {
    proc = await startWorker(sandbox);
    const hanging = runBrowserCommands(
      "hermes",
      ["goto https://example.com/slow", "sleep 5000"],
      { home: sandbox.home },
    );
    // Wait until the tab is opened and persisted as active, then kill the worker hard.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const state = readWorkerState(sandbox);
      if (state?.activeTab?.tabId === "1" && readFakeState(sandbox).tabs.length === 1) break;
      await sleep(25);
    }
    const stateBeforeKill = readWorkerState(sandbox);
    assert.equal(stateBeforeKill.activeTab.tabId, "1");
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    proc.child.kill("SIGKILL");
    await proc.exited;
    proc = null;
    const abandoned = await hanging;
    assert.equal(abandoned.ok, false);
    // Give the fake child a moment to exit after its stdin closed.
    await sleep(150);
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    proc2 = await startWorker(sandbox);
    const opensBefore = readLog(sandbox).filter((entry) => entry.event === "tab_open").length;
    const refused = await runBrowserCommands("hermes", ["goto https://example.com/new", "get text"], {
      home: sandbox.home,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "orphan_tab", JSON.stringify(refused));
    assert.equal(refused.exitCode, 4);
    assert.equal(refused.tabId, "1");
    assert.match(refused.url, /slow/);

    const log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, opensBefore);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 0);
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    const status = await workerStatus({ home: sandbox.home });
    assert.equal(status.running, true);
    assert.equal(status.orphanTab.tabId, "1");
    assert.match(status.orphanTab.url, /slow/);
  } finally {
    await stopWorkerProc(proc);
    await stopWorkerProc(proc2);
    cleanupSandbox(sandbox);
  }
});
