import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

export interface AgentState {
  agentId: string;
  number: number;
  sessionId: string;
  batch: string;
  previousWorker?: number;
  generation?: string;
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  try {
    const deadline = performance.now() + 2000;
    let pause = 5;
    for (;;) {
      try { await rename(temporary, path); break; }
      catch (error) {
        // Windows can deny replacement while a dashboard/virus scanner has the
        // destination open. Keep the old file intact and yield so readers close.
        if (process.platform !== "win32" || !(error instanceof Error) || !("code" in error)
          || !["EPERM", "EACCES", "EBUSY"].includes(String(error.code))
          || performance.now() >= deadline) throw error;
        await delay(pause);
        pause = Math.min(pause * 2, 100);
      }
    }
  }
  catch (error) { await rm(temporary, { force: true }); throw error; }
}

async function checkTree(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) {
    throw new Error("Snapshots reject symlinks, hardlinks, and non-regular files");
  }
  if (info.isDirectory()) {
    for (const entry of await readdir(path)) await checkTree(join(path, entry));
  }
}

export class SnapshotStore {
  constructor(readonly runDirectory: string) {}

  agentDirectory(agentId: string): string {
    if (!/^agent-\d{3,6}$/.test(agentId)) throw new Error("Invalid agent ID");
    return join(this.runDirectory, "agents", agentId);
  }

  workerDirectory(workerId: number): string {
    if (!Number.isSafeInteger(workerId) || workerId < 1) throw new Error("Invalid worker ID");
    return join(this.runDirectory, "workers", `worker-${workerId}`);
  }

  async checkout(state: AgentState, workerId: number): Promise<string> {
    const target = this.workerDirectory(workerId);
    // These are disposable directories owned exclusively by this run's worker pool.
    await rm(target, { recursive: true, force: true });
    await mkdir(join(target, "workspace"), { recursive: true, mode: 0o700 });
    await mkdir(join(target, "copilot", "session-state"), { recursive: true, mode: 0o700 });
    if (state.generation) {
      const source = join(this.agentDirectory(state.agentId), state.generation);
      await checkTree(source);
      await cp(join(source, "workspace"), join(target, "workspace"), { recursive: true });
      await cp(join(source, "session"), join(target, "copilot", "session-state", state.sessionId), { recursive: true });
    }
    return target;
  }

  async checkpoint(state: AgentState, workerId: number): Promise<AgentState> {
    const agent = this.agentDirectory(state.agentId);
    const worker = this.workerDirectory(workerId);
    const session = join(worker, "copilot", "session-state", state.sessionId);
    await checkTree(join(worker, "workspace"));
    await checkTree(session);
    if ((await readdir(session)).length === 0) throw new Error("Copilot did not persist session state");
    const generation = `snapshot-${randomUUID()}`;
    const target = join(agent, generation);
    await mkdir(target, { recursive: true, mode: 0o700 });
    try {
      await cp(join(worker, "workspace"), join(target, "workspace"), { recursive: true });
      await cp(session, join(target, "session"), { recursive: true });
      const next = { ...state, previousWorker: workerId, generation };
      // Publish the new checkpoint only after both file trees have been copied.
      await atomicJson(join(agent, "state.json"), next);
      return next;
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
  }

  async load(agentId: string): Promise<AgentState> {
    const state: unknown = JSON.parse(await readFile(join(this.agentDirectory(agentId), "state.json"), "utf8"));
    if (!state || typeof state !== "object"
      || !("agentId" in state) || state.agentId !== agentId
      || !("number" in state) || typeof state.number !== "number" || !Number.isSafeInteger(state.number) || state.number < 1 || state.number > 1000
      || !("sessionId" in state) || typeof state.sessionId !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(state.sessionId)
      || !("batch" in state) || typeof state.batch !== "string" || state.batch.length < 1 || state.batch.length > 128
      || !("generation" in state) || typeof state.generation !== "string" || !/^snapshot-[a-f0-9-]{36}$/.test(state.generation)
      || !("previousWorker" in state) || typeof state.previousWorker !== "number" || !Number.isSafeInteger(state.previousWorker) || state.previousWorker < 1
    ) throw new Error("Invalid persisted agent checkpoint");
    return {
      agentId, number: state.number, sessionId: state.sessionId, batch: state.batch,
      generation: state.generation, previousWorker: state.previousWorker,
    };
  }
}
