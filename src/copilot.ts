import { CopilotClient, defineTool, RuntimeConnection } from "@microsoft/copilot-sdk";
import { join } from "node:path";
import { readCsv, saveSignups } from "./signups.js";
import type { TurnJob, TurnResult } from "./types.js";

export function copilotClient(directory: string, token: string): CopilotClient {
  // An explicit spawned runtime gives each activation a fresh process and private state root.
  return new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forSpawnedStdio({ baseDirectory: directory }),
    github: { token, useLoggedInUser: false },
    clientInfo: { applicationName: "copilot-agent-fleet", applicationVersion: "1.0.0" },
  });
}

export async function executeCopilotTurn(
  job: TurnJob,
  token: string,
  onTool: (name: string) => void,
  signal: AbortSignal,
): Promise<TurnResult> {
  const workspace = join(job.workerDirectory, "workspace");
  const client = copilotClient(join(job.workerDirectory, "copilot"), token);
  let stopping: Promise<void> | undefined;
  const cancel = () => {
    stopping ??= client.forceStop();
    void stopping.catch(() => {}); // Awaited below; cancellation must not create an unhandled rejection.
  };
  signal.addEventListener("abort", cancel, { once: true });
  const calls: string[] = [];
  const record = (name: string) => { calls.push(name); onTool(name); };
  const tool = job.phase === "save"
    ? defineTool<{ csv: string }>("save_csv", {
      description: "Save all ten requested CSV rows verbatim to this agent's signup_clean.csv. Missing or changed rows are rejected before writing; correct any tool validation error and call again. No other files can be accessed.",
      parameters: { type: "object", properties: { csv: { type: "string" } }, required: ["csv"], additionalProperties: false },
      skipPermission: true,
      defer: "never",
      handler: async (args) => { const result = await saveSignups(workspace, job.number, args.csv); record("save_csv"); return result; },
    })
    : defineTool("read_csv", {
      description: "Read the current contents of this agent's signup_clean.csv. Always reopen it: it may have changed.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      skipPermission: true,
      defer: "never",
      handler: async () => { const result = await readCsv(workspace); record("read_csv"); return result; },
    });
  const config = {
    model: job.model,
    workingDirectory: workspace,
    enableConfigDiscovery: false,
    tools: { definitions: [tool], availableTools: [`custom:${tool.name}`] },
    execution: { maxToolTurns: 4 },
    state: {
      infiniteSessions: { enabled: true },
      memory: { enabled: false },
      skipEmbeddingRetrieval: true,
      enableCrossSessionStore: false,
    },
    systemMessage: {
      mode: "replace" as const,
      content: "You are an isolated CSV assistant. Use only the requested CSV tool. Remember information in this conversation. Follow the user's output format exactly. No Markdown.",
    },
  };
  let result: TurnResult;
  try {
    signal.throwIfAborted();
    const session = job.phase === "save"
      ? await client.createSession({ ...config, sessionId: job.sessionId })
      : await client.resumeSession(job.sessionId, { ...config, allowTranscriptRecovery: false, continuePendingWork: false });
    const response = await session.sendAndWait({ prompt: job.prompt }, job.timeoutMs);
    if (!response?.data.content) throw new Error("Copilot returned no final assistant message");
    result = { answer: response.data.content.trim(), sessionId: session.sessionId, toolCalls: calls };
    await session.disconnect();
  } catch (error) {
    try { await client.forceStop(); } catch { /* Preserve the turn error; the pool also reaps this worker. */ }
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    await stopping?.catch(() => {});
  }
  const errors = await client.stop();
  if (errors.length) throw new Error(`Copilot runtime did not shut down cleanly: ${errors[0]!.message}`);
  // The runtime has exited before the caller copies its on-disk conversation state.
  return result;
}
