import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseHumanCheck, runBrowserCommands, workerStatus } from "../../src/browser/client.ts";
import { parseTabList } from "../../src/browser/protocol.ts";
import { resolveMcpCommand } from "../../src/browser/transport.ts";
import fs from "node:fs";
import {
  cleanupSandbox,
  makeSandbox,
  readFakeState,
  readLog,
  readWorkerState,
  startWorker,
  stopWorkerProc,
  waitFor,
} from "./helpers.ts";

test("two operations for hermes reuse one MCP session and one tab id, then close", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const first = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/one", "get text"],
      { home: sandbox.home },
    );
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.tabId, "1");
    assert.match(first.output, /Page text for https:\/\/example\.com\/one/);

    const second = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/two", "get text"],
      { home: sandbox.home },
    );
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.tabId, "1");

    const log = readLog(sandbox);
    const initializes = log.filter((entry) => entry.event === "initialize");
    assert.equal(initializes.length, 1);
    assert.equal(initializes[0].clientName, "hermes");
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 2);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 2);
    const fake = readFakeState(sandbox);
    assert.equal(fake.tabs.length, 0);
    assert.equal(fake.maxOpenTabs, 1);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("keepTab reuses one tab across batches for the same agent, and release or another agent closes it", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const first = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/keep-one", "get text"],
      { home: sandbox.home, keepTab: true },
    );
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.tabId, "1");
    assert.equal(readFakeState(sandbox).tabs.length, 1, "kept tab stays open after the batch");

    const second = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/keep-two", "get text"],
      { home: sandbox.home, keepTab: true },
    );
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.tabId, "1");
    assert.match(second.output, /https:\/\/example\.com\/keep-two/);
    assert.equal(readWorkerState(sandbox).activeTab.tabId, "1");
    let log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 1);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 0);
    assert.equal(readFakeState(sandbox).maxOpenTabs, 1);

    // A normal batch for the same agent reuses the kept tab and closes it.
    const third = await runBrowserCommands("hermes", ["goto https://example.com/keep-three", "get text"], {
      home: sandbox.home,
    });
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(third.tabId, "1");
    log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 1);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 1);
    assert.equal(readFakeState(sandbox).tabs.length, 0);

    // A kept tab is closed by release and by a batch from another agent.
    const kept = await runBrowserCommands("hermes", ["goto https://example.com/keep-four", "get text"], {
      home: sandbox.home,
      keepTab: true,
    });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    assert.equal(readFakeState(sandbox).tabs.length, 1);
    const other = await runBrowserCommands(
      "freebuff-26",
      ["goto https://example.com/other-agent", "get text"],
      { home: sandbox.home },
    );
    assert.equal(other.ok, true, JSON.stringify(other));
    assert.equal(readFakeState(sandbox).tabs.length, 0);

    const keptAgain = await runBrowserCommands("hermes", ["goto https://example.com/keep-five", "get text"], {
      home: sandbox.home,
      keepTab: true,
    });
    assert.equal(keptAgain.ok, true, JSON.stringify(keptAgain));
    assert.equal(readFakeState(sandbox).tabs.length, 1);
    const released = await releaseHumanCheck({ home: sandbox.home });
    assert.equal(released.ok, true, JSON.stringify(released));
    assert.equal(readFakeState(sandbox).tabs.length, 0);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("hermes then freebuff-26 get separate named sessions with at most one tab", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const first = await runBrowserCommands("hermes", ["goto https://example.com/hermes", "get text"], {
      home: sandbox.home,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await runBrowserCommands(
      "freebuff-26",
      ["goto https://example.com/freebuff", "get text"],
      { home: sandbox.home },
    );
    assert.equal(second.ok, true, JSON.stringify(second));

    const log = readLog(sandbox);
    const initializes = log.filter((entry) => entry.event === "initialize").map((entry) => entry.clientName);
    assert.deepEqual(initializes, ["hermes", "freebuff-26"]);
    const opens = log.filter((entry) => entry.event === "tab_open");
    assert.equal(opens.length, 2);
    assert.deepEqual(
      opens.map((entry) => entry.owner),
      ["hermes", "freebuff-26"],
    );
    const closes = log.filter((entry) => entry.event === "tab_close");
    assert.equal(closes.length, 2);
    assert.deepEqual(
      closes.map((entry) => entry.owner),
      ["hermes", "freebuff-26"],
    );
    const fake = readFakeState(sandbox);
    assert.equal(fake.tabs.length, 0);
    assert.equal(fake.maxOpenTabs, 1);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("a multi-line batch uses only one tab", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const result = await runBrowserCommands(
      "hermes",
      "goto https://example.com/batch\nget text\nget title\ngoto https://example.com/batch2\nget text",
      { home: sandbox.home },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.output, /batch2/);
    const log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "initialize").length, 1);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 1);
    assert.equal(log.filter((entry) => entry.event === "navigate").length, 1);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 1);
    assert.equal(readFakeState(sandbox).tabs.length, 0);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("an error mid-batch still closes the tab and releases the lock", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const failed = await runBrowserCommands(
      "hermes",
      ["goto https://example.com/error", "fail", "get text"],
      { home: sandbox.home },
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "tool_error");
    assert.equal(failed.exitCode, 1);
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    const log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 1);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 1);
    const state = readWorkerState(sandbox);
    assert.equal(state.activeTab, null);
    assert.equal(state.cleanupFailed, null);

    const next = await runBrowserCommands("hermes", ["goto https://example.com/after", "get text"], {
      home: sandbox.home,
    });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(readFakeState(sandbox).tabs.length, 0);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("concurrent client requests are serialised with non-overlapping operations", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const [a, b] = await Promise.all([
      runBrowserCommands("hermes", ["goto https://example.com/a", "get text"], { home: sandbox.home }),
      runBrowserCommands("freebuff-26", ["goto https://example.com/b", "get text"], { home: sandbox.home }),
    ]);
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(b.ok, true, JSON.stringify(b));
    const fake = readFakeState(sandbox);
    assert.equal(fake.activeCalls, 0);
    assert.equal(fake.maxConcurrentCalls, 1);
    assert.equal(fake.maxOpenTabs, 1);
    assert.equal(fake.tabs.length, 0);
    const log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 2);
    assert.equal(log.filter((entry) => entry.event === "tab_close").length, 2);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("invalid agent names and caller tab commands are rejected before MCP runs", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    for (const badAgent of ["Hermes", "a", "bad agent", "-leading", "x".repeat(40)]) {
      const result = await runBrowserCommands(badAgent, ["goto https://example.com/never"], {
        home: sandbox.home,
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "validation_error");
      assert.equal(result.exitCode, 2);
    }
    const forbidden = await runBrowserCommands("hermes", ["goto https://example.com", "tab new"], {
      home: sandbox.home,
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.code, "validation_error");
    assert.equal(readLog(sandbox).filter((entry) => entry.event === "initialize").length, 0);
    assert.equal(readFakeState(sandbox).tabs.length, 0);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("failed tab close yields cleanup_failed, keeps state, and blocks further operations", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox, { FAKE_MCP_FAIL_CLOSE: "1" });
    const first = await runBrowserCommands("hermes", ["goto https://example.com/stuck", "get text"], {
      home: sandbox.home,
    });
    assert.equal(first.ok, false);
    assert.equal(first.code, "cleanup_failed");
    assert.equal(first.exitCode, 6);
    assert.equal(first.tabId, "1");

    await waitFor(() => readWorkerState(sandbox)?.cleanupFailed != null, 3000, "cleanupFailed state");
    const state = readWorkerState(sandbox);
    assert.equal(state.cleanupFailed.tabId, "1");
    assert.equal(state.activeTab.tabId, "1");
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    const status = await workerStatus({ home: sandbox.home });
    assert.equal(status.running, true);
    assert.equal(status.cleanupFailed.tabId, "1");

    const second = await runBrowserCommands("hermes", ["goto https://example.com/other", "get text"], {
      home: sandbox.home,
    });
    assert.equal(second.ok, false);
    assert.equal(second.code, "cleanup_failed");
    const log = readLog(sandbox);
    assert.equal(log.filter((entry) => entry.event === "tab_open").length, 1);
    assert.equal(readFakeState(sandbox).tabs.length, 1);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});


test("parseTabList reads the real Browser MCP tab list format", () => {
  const output = [
    '* 7 "Kleinanzeigen \\"Wohnung\\" — Karlsruhe" — https://www.kleinanzeigen.de/s-anzeige/abc/123-203-9191 (yours, active)',
    '  8 [Chrome] "Other" — https://example.org/other (active)',
    "Several browsers are connected; your new tabs open in Chrome. `browser list`, `browser use \"<name>\"` and `tab new --browser \"<name>\"` choose where",
    "(no tabs)",
  ].join("\n");
  const tabs = parseTabList(output);
  assert.equal(tabs.length, 2);
  assert.deepEqual(tabs[0], {
    id: "7",
    url: "https://www.kleinanzeigen.de/s-anzeige/abc/123-203-9191",
    title: 'Kleinanzeigen "Wohnung" — Karlsruhe',
  });
  assert.deepEqual(tabs[1], { id: "8", url: "https://example.org/other", title: "Other" });
  assert.deepEqual(parseTabList("(no tabs)"), []);
});

test("release clears cleanup_failed once the stuck tab is gone", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox, { FAKE_MCP_FAIL_CLOSE: "1" });
    const first = await runBrowserCommands("hermes", ["goto https://example.com/stuck", "get text"], {
      home: sandbox.home,
    });
    assert.equal(first.code, "cleanup_failed");
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    // Simulate Michael closing the stuck tab by hand in Chrome.
    const fake = readFakeState(sandbox);
    fake.tabs = [];
    fs.writeFileSync(sandbox.stateFile, JSON.stringify(fake));

    const released = await releaseHumanCheck({ home: sandbox.home });
    assert.equal(released.ok, true, JSON.stringify(released));
    assert.equal(released.released, true);
    const state = readWorkerState(sandbox);
    assert.equal(state.cleanupFailed, null);
    assert.equal(state.activeTab, null);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("BROWSERMCP_HOST selects the SSH host and rejects unsafe values", () => {
  const defaulted = resolveMcpCommand({});
  assert.equal(defaulted.command, "ssh");
  assert.ok(defaulted.args.includes("nixos"));
  const custom = resolveMcpCommand({ BROWSERMCP_HOST: "browser-host.example" });
  assert.ok(custom.args.includes("browser-host.example"));
  assert.ok(!custom.args.includes("nixos"));
  assert.throws(() => resolveMcpCommand({ BROWSERMCP_HOST: "-oProxyCommand=bad" }), /BROWSERMCP_HOST/);
});
