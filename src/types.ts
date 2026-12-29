export type Phase = "save" | "count";
export type FleetEventType =
  | "run.started" | "turn.started" | "tool.called" | "turn.completed"
  | "turn.failed" | "snapshot.saved" | "run.completed" | "run.failed";

export interface FleetEvent {
  seq: number;
  time: string;
  type: FleetEventType;
  agentId?: string;
  workerId?: number;
  phase?: Phase;
  detail?: string;
}

export interface RunSummary {
  runId: string;
  status: "running" | "completed" | "failed";
  mode: "copilot";
  model: string;
  agents: number;
  workers: number;
  followUps: number;
  completedTurns: number;
  verifiedHandoffs: number;
  maxConcurrent: number;
  startedAt: string;
  endedAt?: string;
  error?: string;
}

export interface TurnJob {
  agentId: string;
  number: number;
  sessionId: string;
  phase: Phase;
  model: string;
  workerDirectory: string;
  prompt: string;
  timeoutMs: number;
}

export interface TurnResult {
  answer: string;
  sessionId: string;
  toolCalls: string[];
}

export type WorkerRequest = { type: "run"; job: TurnJob } | { type: "cancel" };

export type WorkerResponse =
  | { type: "tool"; name: string }
  | { type: "result"; result: TurnResult }
  | { type: "error"; message: string };
