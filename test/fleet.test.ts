import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { runFleet, validateFleet } from "../src/fleet.js";
import type { TurnExecutor } from "../src/pool.js";
import { readCsv, saveCsv, signupCsv } from "../src/signups.js";
import { SnapshotStore } from "../src/store.js";
import type { FleetEvent, TurnJob, TurnResult } from "../src/types.js";

// A deliberately explicit offline harness, not a model or a user-selectable run mode.
// Memory is read ONLY from a copied transcript on disk, never from an in-memory batch map.
class DiskHarness implements TurnExecutor {
  active = 0;
  peak = 0;
  closed = false;
  seen: Array<{ agentId: string; phase: string; workerId: number }> = [];
  constructor(private readonly corrupt?: (job: TurnJob, result: TurnResult) => void | Promise<void>) {}

  async run(workerId: number, job: TurnJob, onTool: (name: string) => void, signal: AbortSignal): Promise<TurnResult> {
    signal.throwIfAborted();
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    this.seen.push({ agentId: job.agentId, phase: job.phase, workerId });
    try {
      await delay(1, undefined, { signal });
      const workspace = join(job.workerDirectory, "workspace");
      const sessionDirectory = join(job.workerDirectory, "copilot", "session-state", job.sessionId);
      let answer: string;
      const name = job.phase === "save" ? "save_csv" : "read_csv";
      if (job.phase === "save") {
        const batch = /Remember batch ID ([a-f0-9]+)/.exec(job.prompt)?.[1];
        assert.ok(batch);
        await saveCsv(workspace, signupCsv(job.number));
        await mkdir(sessionDirectory, { recursive: true });
        await writeFile(join(sessionDirectory, "transcript.json"), JSON.stringify({ batch, agentId: job.agentId }));
        answer = "SAVED";
      } else {
        const history = JSON.parse(await readFile(join(sessionDirectory, "transcript.json"), "utf8"));
        assert.equal(history.agentId, job.agentId, "restored another agent's conversation");
        assert.ok(!job.prompt.includes(history.batch), "follow-up must not repeat the conversation-only secret");
        const csv = await readCsv(workspace);
        const days = csv.trim().split("\n").slice(1).map(row => row.split(",")[1]);
        answer = `${history.batch} ${["Mon", "Tue", "Wed", "Thu", "Fri"].map(day => days.filter(value => value === day).length).join(" ")}`;
      }
      onTool(name);
      const result = { answer, sessionId: job.sessionId, toolCalls: [name] };
      await this.corrupt?.(job, result);
      return result;
    } finally { this.active--; }
  }
  async close() { this.closed = true; }
}

for (const [agents, workers, followUps] of [[3, 2, 1], [20, 5, 2], [100, 20, 10]]) {
  test(`${agents} agents share ${workers} workers with ${followUps} verified disk-restored handoffs`, async t => {
    const directory = await mkdtemp(join(tmpdir(), "fleet-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const harness = new DiskHarness();
    const events: FleetEvent[] = [];
    const summary = await runFleet({ runDirectory: directory, agents: agents!, workers: workers!, followUps: followUps!, model: "offline-harness", timeoutMs: 1000, executor: harness, onEvent: event => events.push(event) });
    assert.equal(summary.status, "completed");
    assert.equal(summary.completedTurns, agents! + followUps!);
    assert.equal(summary.verifiedHandoffs, followUps);
    assert.ok(harness.peak <= workers! && harness.peak > 1);
    assert.ok(harness.closed);
    for (const returning of harness.seen.filter(item => item.phase === "count")) {
      const original = harness.seen.find(item => item.agentId === returning.agentId && item.phase === "save")!;
      assert.notEqual(returning.workerId, original.workerId);
    }
    const store = new SnapshotStore(directory);
    for (let number = 1; number <= agents!; number++) {
      const state = await store.load(`agent-${String(number).padStart(3, "0")}`);
      const csv = await readFile(join(store.agentDirectory(state.agentId), state.generation!, "workspace", "signup_clean.csv"), "utf8");
      assert.equal(csv, signupCsv(number, true));
      assert.ok(!csv.includes(state.batch));
      assert.ok(!JSON.stringify(events).includes(state.batch));
    }
    assert.deepEqual(JSON.parse(await readFile(join(directory, "summary.json"), "utf8")), summary);
    assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
    assert.equal(events.at(-1)?.type, "run.completed");
    await assert.rejects(runFleet({ runDirectory: directory, agents: 3, workers: 2, followUps: 1, model: "offline", timeoutMs: 1000, executor: new DiskHarness() }), /EEXIST/);
  });
}

test("a saved CSV without a terminal newline gets a distinct appended Friday row", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fleet-newline-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const harness = new DiskHarness(async job => {
    if (job.phase === "save") await writeFile(join(job.workerDirectory, "workspace", "signup_clean.csv"), signupCsv(job.number).trimEnd());
  });
  const summary = await runFleet({ runDirectory: directory, agents: 3, workers: 2, followUps: 1, model: "offline", timeoutMs: 1000, executor: harness });
  assert.equal(summary.status, "completed");
  assert.equal(summary.verifiedHandoffs, 1);
  const store = new SnapshotStore(directory);
  const state = await store.load("agent-001");
  assert.equal(await readFile(join(store.agentDirectory(state.agentId), state.generation!, "workspace", "signup_clean.csv"), "utf8"), signupCsv(1, true));
});

const corruptions: Array<[string, (job: TurnJob, result: TurnResult) => void | Promise<void>, RegExp]> = [
  ["wrong remembered batch", (job, result) => { if (job.phase === "count") result.answer = "wrong 6 1 1 1 2"; }, /batch ID/],
  ["stale pre-update counts", (job, result) => { if (job.phase === "count") result.answer = result.answer.replace(/2$/, "1"); }, /batch ID/],
  ["swapped CSV despite matching totals", async (job) => { if (job.phase === "save") await writeFile(join(job.workerDirectory, "workspace", "signup_clean.csv"), signupCsv(999)); }, /own signup rows/],
  ["changed conversation identity", (job, result) => { if (job.phase === "count") result.sessionId = "other-session"; }, /conversation identity/],
  ["answer without reopening file", (job, result) => { if (job.phase === "count") result.toolCalls = []; }, /read_csv/],
  ["missing conversation snapshot", async (job) => { if (job.phase === "save") await rm(join(job.workerDirectory, "copilot", "session-state", job.sessionId), { recursive: true }); }, /ENOENT/],
];

for (const [name, corrupt, error] of corruptions) {
  test(`rejects ${name} instead of reporting a successful handoff`, async t => {
    const directory = await mkdtemp(join(tmpdir(), "fleet-bad-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const harness = new DiskHarness(corrupt);
    const summary = await runFleet({ runDirectory: directory, agents: 3, workers: 2, followUps: 1, model: "offline", timeoutMs: 1000, executor: harness });
    assert.equal(summary.status, "failed");
    assert.equal(summary.verifiedHandoffs, 0);
    assert.match(summary.error!, error);
    assert.ok(harness.closed);
  });
}

test("pre-aborted run starts no turns and persists failure", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fleet-abort-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const harness = new DiskHarness();
  const controller = new AbortController();
  controller.abort();
  const summary = await runFleet({ runDirectory: directory, agents: 3, workers: 2, followUps: 1, model: "offline", timeoutMs: 1000, executor: harness, signal: controller.signal });
  assert.equal(summary.status, "failed");
  assert.equal(harness.seen.length, 0);
  assert.equal(summary.completedTurns, 0);
  assert.ok(harness.closed);
});

test("service failure redacts credentials and cancels other workers without masking the cause", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fleet-service-error-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const token = "gho_privateCredentialMustNotLeak";
  let closed = false;
  const executor: TurnExecutor = {
    async run(workerId, _job, _onTool, signal) {
      if (workerId === 2) throw new Error(`Copilot quota denied for ${token}`);
      await delay(1000, undefined, { signal });
      throw new Error("must have been cancelled");
    },
    async close() { closed = true; },
  };
  const summary = await runFleet({ runDirectory: directory, agents: 3, workers: 2, followUps: 1, model: "offline", timeoutMs: 1000, token, executor });
  assert.equal(summary.status, "failed");
  assert.match(summary.error!, /Copilot quota denied/);
  assert.ok(!summary.error!.includes(token));
  assert.ok(!(await readFile(join(directory, "events.jsonl"), "utf8")).includes(token));
  assert.ok(closed);
});

test("validates impossible sizing and deadlines before execution", () => {
  const defaults = { agents: 3, workers: 2, followUps: 1, model: "offline", timeoutMs: 1000 };
  for (const change of [{ agents: 0 }, { workers: 4 }, { workers: 1 }, { followUps: 4 }, { followUps: -1 }, { agents: 2.5 }, { timeoutMs: 0 }, { model: " " }]) {
    assert.throws(() => validateFleet({ ...defaults, ...change }));
  }
  validateFleet({ ...defaults, agents: 1, workers: 1, followUps: 0 });
});

test("cleanup failures persist a terminal failed summary rather than leaving the viewer running", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fleet-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const harness = new DiskHarness();
  harness.close = async () => { throw new Error("runtime cleanup failed"); };
  const summary = await runFleet({ runDirectory: directory, agents: 1, workers: 1, followUps: 0, model: "offline", timeoutMs: 1000, executor: harness });
  assert.equal(summary.status, "failed");
  assert.match(summary.error!, /runtime cleanup failed/);
  assert.ok(summary.endedAt);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "summary.json"), "utf8")), summary);
  const events = (await readFile(join(directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.at(-1).type, "run.failed");
  assert.ok(!events.some(event => event.type === "run.completed"));
});
