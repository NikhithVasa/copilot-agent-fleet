import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { FleetEvent, RunSummary } from "./types.js";

const eventTypes: Record<string, true | undefined> = {
  "run.started": true, "turn.started": true, "tool.called": true, "turn.completed": true,
  "turn.failed": true, "snapshot.saved": true, "run.completed": true, "run.failed": true,
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validSummary(value: unknown): value is RunSummary {
  return record(value)
    && typeof value.runId === "string"
    && typeof value.status === "string" && ["running", "completed", "failed"].includes(value.status)
    && value.mode === "copilot" && typeof value.model === "string"
    && ["agents", "workers", "followUps", "completedTurns", "verifiedHandoffs", "maxConcurrent"]
      .every((key) => count(value[key]))
    && typeof value.startedAt === "string"
    && (value.endedAt === undefined || typeof value.endedAt === "string")
    && (value.error === undefined || typeof value.error === "string");
}

function validEvent(value: unknown): value is FleetEvent {
  return record(value) && count(value.seq) && typeof value.time === "string"
    && typeof value.type === "string" && Object.hasOwn(eventTypes, value.type)
    && (value.agentId === undefined || typeof value.agentId === "string")
    && (value.workerId === undefined || count(value.workerId))
    && (value.phase === undefined || value.phase === "save" || value.phase === "count")
    && (value.detail === undefined || typeof value.detail === "string");
}

async function optionalRead(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Only a syntactically unfinished final record may be ignored. A malformed
// committed line or a complete JSON value with the wrong shape is corruption.
function unfinished(error: unknown, line: string): boolean {
  if (!(error instanceof SyntaxError)) return false;
  if (/Unexpected end of JSON input|Unterminated string/.test(error.message)) return true;
  const position = /at position (\d+)/.exec(error.message)?.[1];
  return position !== undefined && Number(position) === line.length;
}

function parseEvents(text: string | null): FleetEvent[] {
  if (text === null || text.length === 0) return [];
  const lines = text.split("\n");
  const terminated = text.endsWith("\n");
  if (terminated) lines.pop();
  const events: FleetEvent[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      if (!terminated && index === lines.length - 1 && unfinished(error, line)) break;
      throw new Error(`Invalid event JSON at line ${index + 1}`, { cause: error });
    }
    if (!validEvent(value)) throw new Error(`Invalid event at line ${index + 1}`);
    events.push(value);
  }
  return events;
}

export interface FleetViewer {
  url: string;
  close(): Promise<void>;
}

/** Read-only persisted-run dashboard; does not launch or connect to Copilot. */
export async function startViewer({ runDir, port = 8174 }: {
  runDir: string;
  port?: number;
}): Promise<FleetViewer> {
  const directory = resolve(runDir);
  // src/ and dist/ are siblings of public/; no asset build or cwd assumption.
  const files = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url)),
    readFile(new URL("../public/viewer.js", import.meta.url)),
    readFile(new URL("../public/style.css", import.meta.url)),
  ]);
  const assets: Record<string, { body: Buffer; type: string } | undefined> = {
    "/": { body: files[0]!, type: "text/html; charset=utf-8" },
    "/viewer.js": { body: files[1]!, type: "text/javascript; charset=utf-8" },
    "/style.css": { body: files[2]!, type: "text/css; charset=utf-8" },
  };
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    const send = (status: number, body: string): void => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(body);
    };
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      send(405, JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    // Match raw targets, not normalized paths: traversal and encoded variants
    // must not accidentally turn into an allowed route.
    const route = request.url;
    const asset = route !== undefined && Object.hasOwn(assets, route) ? assets[route] : undefined;
    if (asset) {
      response.writeHead(200, { "Content-Type": asset.type });
      response.end(asset.body);
      return;
    }
    if (route !== "/api/run") {
      send(404, JSON.stringify({ error: "Not found" }));
      return;
    }
    void (async () => {
      try {
        const [summaryText, eventsText] = await Promise.all([
          optionalRead(resolve(directory, "summary.json")),
          optionalRead(resolve(directory, "events.jsonl")),
        ]);
        const summary: unknown = summaryText === null ? null : JSON.parse(summaryText);
        if (summary !== null && !validSummary(summary)) throw new Error("Invalid run summary");
        send(200, JSON.stringify({ summary, events: parseEvents(eventsText) }));
      } catch {
        send(500, JSON.stringify({ error: "Unable to read persisted run data" }));
      }
    })();
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(port, "127.0.0.1", () => {
    server.removeListener("error", listening.reject);
    listening.resolve();
  });
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Viewer has no TCP address");
  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close() {
      if (!closing) {
        const closed = Promise.withResolvers<void>();
        closing = closed.promise;
        server.close((error) => error ? closed.reject(error) : closed.resolve());
        server.closeAllConnections();
      }
      return closing;
    },
  };
}
