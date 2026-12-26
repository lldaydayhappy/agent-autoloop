// A failed close in the parent can leave the Windows supervisor running without its PID or error listener.
// Simulate the handles on every platform. Never start a real supervisor or signal an OS process.
import assert from "node:assert/strict";
import child from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import type { Entry } from "../worker/journal.ts";
import { setup } from "./helpers.ts";

const dir = setup("windows-handles");
const { supervise } = await import("../worker/processes.ts");

test("a live child stays tracked even when releasing the parent's output handle fails", async (t) => {
  const platform = process.platform;
  const log: string[] = [];
  const processHandle = Object.assign(new EventEmitter(), { pid: 901, unref() {}, exitCode: null, signalCode: null });
  const entry = { run: 1, attempt: 1, turn: 1, dir, job: { rule: { cwd: dir }, agent: {} } } as Entry;
  const processes = supervise(
    Date.now,
    async () => assert.fail("should still have its handle"),
    (line) => log.push(line),
  );
  const closed: number[] = [];
  let fd = 10;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    t.mock.method(child, "spawn", () => processHandle);
    t.mock.method(fs, "writeFileSync", () => {});
    t.mock.method(fs, "openSync", () => ++fd);
    t.mock.method(fs, "closeSync", (n: number) => {
      closed.push(n);
      if (n === 11) throw new Error("close failed");
    });
    syncBuiltinESMExports();
    const adapter = { command: () => ["fixture"], read: () => ({}) };
    assert.throws(() => processes.start(entry, adapter, "test"), /close failed/);
    assert.equal(entry.pid, processHandle.pid);
    assert.deepEqual(closed, [11, 12]);
    assert.equal(await processes.alive(entry), true);
    processHandle.emit("error", new Error("child failed"));
    assert.deepEqual(log, ["run 1: Error: child failed"]);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
