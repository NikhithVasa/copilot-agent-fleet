import { fork, type ChildProcess } from "node:child_process";
import type { TurnJob, TurnResult, WorkerResponse } from "./types.js";

export interface TurnExecutor {
  run(workerId: number, job: TurnJob, onTool: (name: string) => void, signal: AbortSignal): Promise<TurnResult>;
  close(): Promise<void>;
}

interface Slot { child: ChildProcess; busy: boolean }

export class WorkerPool implements TurnExecutor {
  private slots = new Map<number, Slot>();
  private children = new Set<ChildProcess>();
  private closed = false;
  constructor(
    private readonly size: number,
    private readonly token: string,
    private readonly workerModule = new URL(`./worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url),
  ) {}

  private spawn(workerId: number): Slot {
    const child = fork(this.workerModule, [], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, COPILOT_GITHUB_TOKEN: this.token },
    });
    // Keep an idle child's error event handled; an active job has its own rejecting listener.
    child.on("error", () => {});
    const slot = { child, busy: false };
    this.slots.set(workerId, slot);
    this.children.add(child);
    child.once("exit", () => {
      this.children.delete(child);
      if (this.slots.get(workerId) === slot) this.slots.delete(workerId);
    });
    return slot;
  }

  async run(workerId: number, job: TurnJob, onTool: (name: string) => void, signal: AbortSignal): Promise<TurnResult> {
    if (this.closed) throw new Error("Worker pool is closed");
    if (!Number.isInteger(workerId) || workerId < 1 || workerId > this.size) throw new Error("Worker ID outside pool");
    signal.throwIfAborted();
    const slot = this.slots.get(workerId) ?? this.spawn(workerId);
    if (slot.busy) throw new Error(`Worker ${workerId} already has an active turn`);
    slot.busy = true;
    const { child } = slot;
    const pending = Promise.withResolvers<TurnResult>();
    let settled = false;
    const finish = (error?: Error, result?: TurnResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      child.off("message", message);
      child.off("error", failed);
      child.off("exit", exited);
      slot.busy = false;
      if (error) {
        this.requestStop(child);
        this.slots.delete(workerId);
        pending.reject(error);
      } else { pending.resolve(result!); }
    };
    const abort = () => finish(new Error("Fleet run aborted"));
    const failed = (error: Error) => finish(error);
    const exited = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`Worker ${workerId} exited (${signal ?? code})`));
    const message = (response: WorkerResponse) => {
      if (response.type === "tool") {
        try { onTool(response.name); } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      } else if (response.type === "result") { finish(undefined, response.result); }
      else if (response.type === "error") { finish(new Error(response.message)); }
    };
    const timer = setTimeout(() => finish(new Error(`Worker ${workerId} exceeded ${job.timeoutMs / 1000}s turn deadline`)), job.timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    child.on("message", message);
    child.once("error", failed);
    child.once("exit", exited);
    if (signal.aborted) abort();
    else child.send({ type: "run", job }, error => { if (error) finish(error); });
    return pending.promise;
  }

  private requestStop(child: ChildProcess): void {
    if (child.connected) {
      child.send({ type: "cancel" }, () => { if (child.connected) child.disconnect(); });
    }
  }

  private kill(child: ChildProcess, signal: NodeJS.Signals): void {
    if (!child.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
      if (error instanceof Error && "code" in error && error.code === "EPERM") {
        // Some managed hosts disallow group signals. Cooperative cancellation already
        // asks the worker to stop its owned runtime; reap the direct child as a last resort.
        child.kill(signal);
        return;
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.children].map(child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const pending = Promise.withResolvers<void>();
      child.once("exit", () => { clearTimeout(timer); pending.resolve(); });
      const timer = setTimeout(() => this.kill(child, "SIGKILL"), 2000);
      this.requestStop(child);
      return pending.promise;
    }));
    this.slots.clear();
  }
}
