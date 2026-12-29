import { executeCopilotTurn } from "./copilot.js";
import { publicError } from "./auth.js";
import type { WorkerRequest, WorkerResponse } from "./types.js";

let busy = false;
let active: AbortController | undefined;
const token = process.env.COPILOT_GITHUB_TOKEN;
const send = (message: WorkerResponse) => { if (process.connected) process.send?.(message); };

process.on("message", async (request: WorkerRequest) => {
  if (request?.type === "cancel") { active?.abort(); return; }
  if (request?.type !== "run" || busy) {
    send({ type: "error", message: "Worker received an invalid or overlapping turn" });
    return;
  }
  busy = true;
  active = new AbortController();
  try {
    if (!token) throw new Error("Worker has no Copilot credential");
    const result = await executeCopilotTurn(request.job, token, name => send({ type: "tool", name }), active.signal);
    send({ type: "result", result });
  } catch (error) {
    send({ type: "error", message: publicError(error, token) });
  } finally {
    busy = false;
    active = undefined;
    if (!process.connected) process.exit(0);
  }
});

// A dead orchestrator must not leave a runtime (and a billable turn) behind.
process.on("disconnect", () => {
  if (active) active.abort();
  else process.exit(0);
});
process.on("SIGTERM", () => {
  if (active) active.abort();
  else process.exit(0);
});
