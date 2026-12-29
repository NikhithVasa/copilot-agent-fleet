import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { WorkerPool } from "../src/pool.js";
import type { TurnJob } from "../src/types.js";

for (const mode of ["abort", "timeout"] as const) {
  test(`worker ${mode} stops its owned runtime, rejects overlap, and allows clean shutdown`, { timeout: 15_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "fleet processes "));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const pool = new WorkerPool(1, "not-a-credential", new URL("./fixtures/worker.mjs", import.meta.url));
    t.after(() => pool.close());
    const job: TurnJob = { agentId: "agent-001", number: 1, sessionId: "session", phase: "save", model: "offline", workerDirectory: directory, prompt: "hang", timeoutMs: 1000 };
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const running = pool.run(1, job, () => ready.resolve(), controller.signal);
    // Attach rejection handling before waiting for IPC, so a failed spawn isn't unhandled.
    const rejected = assert.rejects(running, mode === "abort" ? /aborted/ : /deadline/);
    await Promise.race([ready.promise, running]);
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

test("Windows force-stop terminates an uncooperative worker and its runtime descendant", { skip: process.platform !== "win32", timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fleet windows process tree "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pool = new WorkerPool(1, "not-a-credential", new URL("./fixtures/worker.mjs", import.meta.url));
  const pids: number[] = [];
  t.after(async () => {
    await pool.close();
    // Keep a failing regression isolated: never leave test-owned processes behind.
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
    }
  });
  const job: TurnJob = { agentId: "agent-001", number: 1, sessionId: "stubborn", phase: "save", model: "offline", workerDirectory: directory, prompt: "stubborn", timeoutMs: 5000 };
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const running = pool.run(1, job, () => ready.resolve(), controller.signal);
  const rejected = assert.rejects(running, /aborted/);
  await Promise.race([ready.promise, running]);
  const recorded: unknown = JSON.parse(await readFile(join(directory, "pids.json"), "utf8"));
  assert.ok(Array.isArray(recorded) && recorded.length === 2 && recorded.every(pid => Number.isSafeInteger(pid) && pid > 0));
  pids.push(...recorded);
  controller.abort();
  await rejected;
  await pool.close();
  for (const pid of pids) {
    let alive = true;
    for (let attempt = 0; attempt < 80; attempt++) {
      try { process.kill(pid, 0); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") { alive = false; break; }
        throw error;
      }
      await delay(25);
    }
    assert.equal(alive, false, `Owned process ${pid} survived Windows tree termination`);
  }
});
