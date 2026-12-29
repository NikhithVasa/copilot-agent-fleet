import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { WorkerPool } from "../src/pool.js";
import type { TurnJob } from "../src/types.js";

for (const mode of ["abort", "timeout"] as const) {
  test(`worker ${mode} stops its owned runtime, rejects overlap, and allows clean shutdown`, { skip: process.platform === "win32" }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "fleet-process-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const pool = new WorkerPool(1, "not-a-credential", new URL("./fixtures/worker.mjs", import.meta.url));
    t.after(() => pool.close());
    const job: TurnJob = { agentId: "agent-001", number: 1, sessionId: "session", phase: "save", model: "offline", workerDirectory: directory, prompt: "hang", timeoutMs: 1000 };
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const running = pool.run(1, job, () => ready.resolve(), controller.signal);
    // Attach rejection handling before waiting for IPC, so a failed spawn isn't unhandled.
    const rejected = assert.rejects(running, mode === "abort" ? /aborted/ : /deadline/);
    await ready.promise;
    await assert.rejects(pool.run(1, job, () => {}, controller.signal), /already has an active turn/);
    if (mode === "abort") controller.abort();
    await rejected;
    await pool.close();
    await delay(1750);
    await assert.rejects(access(join(directory, "leaked-runtime")), /ENOENT/);
    await assert.rejects(pool.run(1, job, () => {}, controller.signal), /closed/);
  });
}

test("idle workers can run consecutive jobs without stale IPC results", async t => {
  const pool = new WorkerPool(1, "not-a-credential", new URL("./fixtures/worker.mjs", import.meta.url));
  t.after(() => pool.close());
  const job: TurnJob = { agentId: "agent-001", number: 1, sessionId: "first", phase: "save", model: "offline", workerDirectory: "/unused", prompt: "return", timeoutMs: 5000 };
  const controller = new AbortController();
  const first = await pool.run(1, job, () => {}, controller.signal);
  const second = await pool.run(1, { ...job, sessionId: "second" }, () => {}, controller.signal);
  assert.equal(first.sessionId, "first");
  assert.equal(second.sessionId, "second");
});
