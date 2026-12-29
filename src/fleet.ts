import { randomUUID } from "node:crypto";
import { appendFileSync, constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { publicError } from "./auth.js";
import { WorkerPool, type TurnExecutor } from "./pool.js";
import { countPrompt, openCsv, readCsv, savePrompt, verifyAnswer, verifyCsv } from "./signups.js";
import { atomicJson, SnapshotStore, type AgentState } from "./store.js";
import type { FleetEvent, Phase, RunSummary, TurnJob } from "./types.js";

export interface FleetOptions {
  runDirectory: string;
  agents: number;
  workers: number;
  followUps: number;
  model: string;
  timeoutMs: number;
  token?: string;
  signal?: AbortSignal;
  onEvent?: (event: FleetEvent) => void;
  executor?: TurnExecutor;
}

export function validateFleet(options: Pick<FleetOptions, "agents" | "workers" | "followUps" | "timeoutMs" | "model">): void {
  const { agents, workers, followUps, timeoutMs, model } = options;
  if (!Number.isSafeInteger(agents) || agents < 1 || agents > 1000) throw new Error("agents must be an integer from 1 to 1000");
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > Math.min(64, agents)) throw new Error("workers must be an integer from 1 to min(64, agents)");
  if (!Number.isSafeInteger(followUps) || followUps < 0 || followUps > agents) throw new Error("follow-ups must be an integer from 0 to agents");
  if (followUps && workers < 2) throw new Error("Cross-worker handoffs require at least 2 workers");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw new Error("timeout must be from 1 to 3600 seconds");
  if (!model.trim()) throw new Error("model must not be empty");
}

export async function runFleet(options: FleetOptions): Promise<RunSummary> {
  validateFleet(options);
  if (!options.executor && !options.token) throw new Error("Copilot authentication is required");
  const { runDirectory, agents, workers, followUps, model, timeoutMs } = options;
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  // Refuse to overwrite any existing run, including one still being written by another process.
  const eventsFile = join(runDirectory, "events.jsonl");
  const lock = await open(eventsFile, "wx", 0o600);
  await lock.close();
  const summary: RunSummary = {
    runId: basename(runDirectory), status: "running", mode: "copilot", model,
    agents, workers, followUps, completedTurns: 0, verifiedHandoffs: 0,
    maxConcurrent: 0, startedAt: new Date().toISOString(),
  };
  let publication = Promise.resolve();
  const persist = () => {
    const snapshot = { ...summary };
    const write = publication.then(() => atomicJson(join(runDirectory, "summary.json"), snapshot));
    // Each caller observes its own failure. Keep the queue usable so the final
    // failed state can still be published after a preceding write failed.
    publication = write.catch(() => {});
    return write;
  };
  let sequence = 0;
  const emit = (event: Omit<FleetEvent, "seq" | "time">) => {
    const full = { ...event, seq: ++sequence, time: new Date().toISOString() };
    appendFileSync(eventsFile, `${JSON.stringify(full)}\n`);
    options.onEvent?.(full);
  };
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const store = new SnapshotStore(runDirectory);
  const executor = options.executor ?? new WorkerPool(workers, options.token!);
  const states: AgentState[] = Array.from({ length: agents }, (_, i) => ({
    agentId: `agent-${String(i + 1).padStart(3, "0")}`,
    number: i + 1,
    sessionId: `fleet-${randomUUID()}`,
    batch: randomUUID().replaceAll("-", ""),
  }));
  let active = 0;
  const turn = async (index: number, workerId: number, phase: Phase) => {
    controller.signal.throwIfAborted();
    let state = states[index]!;
    if (phase === "count") {
      // Reload the host checkpoint as well: no suspended actor depends on an in-memory object.
      state = await store.load(state.agentId);
      if (state.previousWorker === workerId) throw new Error("Follow-up must move to a different worker");
    }
    const workerDirectory = await store.checkout(state, workerId);
    const workspace = join(workerDirectory, "workspace");
    if (phase === "count") await verifyCsv(workspace, state.number, true);
    const job: TurnJob = {
      agentId: state.agentId, number: state.number, sessionId: state.sessionId,
      phase, model, workerDirectory, timeoutMs,
      prompt: phase === "save" ? savePrompt(state.batch, state.number) : countPrompt(),
    };
    controller.signal.throwIfAborted();
    active++;
    summary.maxConcurrent = Math.max(summary.maxConcurrent, active);
    emit({ type: "turn.started", agentId: state.agentId, workerId, phase });
    try {
      await persist();
      const result = await executor.run(workerId, job, name => emit({ type: "tool.called", agentId: state.agentId, workerId, phase, detail: name }), controller.signal);
      if (result.sessionId !== state.sessionId) throw new Error("Copilot returned a different conversation identity");
      const requiredTool = phase === "save" ? "save_csv" : "read_csv";
      if (!result.toolCalls.includes(requiredTool) || result.toolCalls.some(name => name !== requiredTool)) {
        throw new Error(`Turn must use only ${requiredTool}`);
      }
      await verifyCsv(workspace, state.number, phase === "count");
      if (phase === "save") {
        // Make a host-side change the original conversation cannot know about.
        const original = await readCsv(workspace);
        const csv = await openCsv(workspace, constants.O_WRONLY | constants.O_APPEND);
        try { await csv.writeFile(`${original.endsWith("\n") ? "" : "\n"}Rae${String(state.number).padStart(3, "0")},Fri\n`); }
        finally { await csv.close(); }
        await verifyCsv(workspace, state.number, true);
      } else { verifyAnswer(result.answer, state.batch); }
      states[index] = await store.checkpoint(state, workerId);
      emit({ type: "snapshot.saved", agentId: state.agentId, workerId, phase });
      summary.completedTurns++;
      if (phase === "count") summary.verifiedHandoffs++;
      emit({ type: "turn.completed", agentId: state.agentId, workerId, phase,
        detail: phase === "count" ? `Verified handoff from worker ${state.previousWorker}; counts 6 1 1 1 2` : "CSV and conversation checkpoint saved" });
    } catch (error) {
      emit({ type: "turn.failed", agentId: state.agentId, workerId, phase, detail: publicError(error, options.token) });
      throw error;
    } finally { active--; await persist(); }
  };
  const batch = async (assignments: Array<{ index: number; workerId: number }>, phase: Phase) => {
    let firstFailure: unknown;
    const results = await Promise.allSettled(Array.from({ length: workers }, async (_, slot) => {
      const workerId = slot + 1;
      for (const assignment of assignments) {
        if (assignment.workerId !== workerId) continue;
        try { await turn(assignment.index, workerId, phase); }
        catch (error) { firstFailure ??= error; controller.abort(); throw error; }
      }
    }));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) throw firstFailure ?? failure.reason;
  };
  emit({ type: "run.started" });
  try {
    await persist();
    await batch(states.map((_, index) => ({ index, workerId: index % workers + 1 })), "save");
    const returning = Array.from({ length: followUps }, (_, i) => {
      const index = Math.floor(i * agents / followUps);
      return { index, workerId: (states[index]!.previousWorker! % workers) + 1 };
    });
    await batch(returning, "count");
    summary.status = "completed";
  } catch (error) {
    summary.status = "failed";
    summary.error = publicError(error, options.token);
  } finally {
    controller.abort();
    try { await executor.close(); }
    catch (error) {
      summary.status = "failed";
      summary.error ??= publicError(error, options.token);
    }
    options.signal?.removeEventListener("abort", abort);
    summary.endedAt = new Date().toISOString();
    await persist();
    if (summary.status === "completed") emit({ type: "run.completed" });
    else emit({ type: "run.failed", detail: summary.error ?? "Run failed" });
  }
  return summary;
}
