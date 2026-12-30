import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  runBrowserCommands,
  stopWorker,
  workerStatus,
} from "../../src/browser/client.ts";
import {
  cleanupSandbox,
  listHomeFiles,
  makeSandbox,
  readFakeState,
  runCli,
  spawnWorkerProc,
  startWorker,
  stopWorkerProc,
  waitFor,
  waitForPing,
} from "./helpers.ts";

test("lazy client start recovers a stale lock from a dead pid", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    fs.writeFileSync(
      path.join(sandbox.home, "worker.lock"),
      `${JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
    const cli = await runCli(sandbox, ["run", "--agent", "hermes", "--json", "--", "goto https://example.com/lazy", "get text"]);
    assert.equal(cli.code, 0, `stdout=${cli.stdout} stderr=${cli.stderr}`);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.ok, true);
    assert.equal(result.tabId, "1");
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    const lock = JSON.parse(fs.readFileSync(path.join(sandbox.home, "worker.lock"), "utf8"));
    assert.notEqual(lock.pid, 999999);
    // The lazily started worker is still alive until stopped explicitly.
    const status = await workerStatus({ home: sandbox.home });
    assert.equal(status.running, true);
    const stopped = await stopWorker({ home: sandbox.home });
    assert.equal(stopped.ok, true);
    await waitFor(() => !listHomeFiles(sandbox).includes("worker.lock"), 3000, "lazy worker lock removal");
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("a live lock rejects a second worker with a non-zero exit naming the pid", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const second = spawnWorkerProc(sandbox);
    const exit = await Promise.race([
      second.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    assert.notEqual(exit, null, "second worker should exit promptly");
    assert.notEqual(exit!.code, 0);
    assert.match(second.stderr, new RegExp(String(proc.child.pid)));
    // First worker is still healthy.
    const status = await workerStatus({ home: sandbox.home });
    assert.equal(status.running, true);
    assert.equal(status.pid, proc.child.pid);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("stop cleans up the socket, lock, and state", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const result = await runBrowserCommands("hermes", ["goto https://example.com/stop", "get text"], {
      home: sandbox.home,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const stopped = await stopWorker({ home: sandbox.home });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    const exit = await Promise.race([
      proc.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    assert.notEqual(exit, null, "worker should exit after stop");
    assert.equal(exit!.code, 0);
    for (const file of ["worker.sock", "worker.lock", "worker.state.json"]) {
      assert.equal(fs.existsSync(path.join(sandbox.home, file)), false, `${file} should be removed`);
    }
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    proc = null;
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("SIGTERM closes an awaiting_human tab and removes socket, lock, and state", async () => {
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
    assert.equal(readFakeState(sandbox).tabs.length, 1);
    proc.child.kill("SIGTERM");
    const exit = await Promise.race([
      proc.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    assert.notEqual(exit, null, "worker should exit on SIGTERM");
    assert.equal(exit!.code, 0);
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    for (const file of ["worker.sock", "worker.lock", "worker.state.json"]) {
      assert.equal(fs.existsSync(path.join(sandbox.home, file)), false, `${file} should be removed`);
    }
    proc = null;
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("idle shutdown cleans up and exits after the configured timeout", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox, { HOUSING_TOOLSET_IDLE_MS: "350" });
    const result = await runBrowserCommands("hermes", ["goto https://example.com/idle", "get text"], {
      home: sandbox.home,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const exit = await Promise.race([
      proc.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    assert.notEqual(exit, null, "worker should exit when idle");
    assert.equal(exit!.code, 0);
    for (const file of ["worker.sock", "worker.lock", "worker.state.json"]) {
      assert.equal(fs.existsSync(path.join(sandbox.home, file)), false, `${file} should be removed`);
    }
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    proc = null;
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test("socket is not world accessible and worker logs contain no credentials", async () => {
  const sandbox = makeSandbox();
  let proc = null;
  try {
    proc = await startWorker(sandbox);
    const secret = "supersecret-token-value";
    const result = await runBrowserCommands(
      "hermes",
      [`goto https://example.com/page?token=${secret}`, "get text"],
      { home: sandbox.home },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    const socketPath = path.join(sandbox.home, "worker.sock");
    const socketMode = fs.statSync(socketPath).mode & 0o777;
    assert.equal(socketMode & 0o077, 0, `socket mode ${socketMode.toString(8)} must not be group/world accessible`);
    const dirMode = fs.statSync(sandbox.home).mode & 0o777;
    assert.equal(dirMode & 0o077, 0, `state dir mode ${dirMode.toString(8)} must not be group/world accessible`);

    const files = listHomeFiles(sandbox);
    assert.ok(files.includes("worker.log"), "worker.log should exist");
    for (const name of files) {
      const full = path.join(sandbox.home, name);
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full, "utf8");
      assert.equal(content.includes(secret), false, `${name} must not contain credentials`);
    }
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});
