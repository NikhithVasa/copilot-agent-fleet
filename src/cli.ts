import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { publicError, resolveToken } from "./auth.js";
import { copilotClient } from "./copilot.js";
import { runFleet, validateFleet } from "./fleet.js";
import { atomicJson } from "./store.js";
import { startViewer, type FleetViewer } from "./viewer.js";

const HELP = `copilot-agent-fleet — persistent GitHub Copilot agents on shared local workers

Commands:
  run       Run real Copilot agents and verify snapshots and worker handoffs
  view      View a persisted run without making model calls
  doctor    Check SDK authentication and list available model IDs

Examples:
  npm start -- run --small
  npm start -- run --fleet
  npm start -- run --agents 8 --workers 3 --follow-ups 4 --no-viewer
  npm start -- view
  npm start -- doctor

Run options:
  --small             3 agents, 2 workers, 1 follow-up
  --fleet             100 agents, 20 workers, 10 follow-ups (default: 20/5/2)
  --agents N          Logical agents, 1..1000
  --workers N         Worker processes, 1..min(64, agents)
  --follow-ups N      Cross-worker resumes, 0..agents; require >=2 workers
  --model ID          Copilot model (default: auto; account-controlled routing)
  --timeout SECONDS   Hard deadline per turn, 1..3600 (default: 180)
  --no-viewer         Exit after the run instead of keeping the viewer open

Shared options:
  --root PATH         Private run storage (default: .fleet)
  --run PATH          Existing run directory for view
  --port PORT         Loopback viewer port, 0..65535 (default: 8174)
  --help              Show this help

Real runs consume your account's Copilot allowance. No scripted model fallback.
`;

function integer(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${name} must be an integer`);
  return Number(value);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true, strict: true,
    options: {
      help: { type: "boolean", short: "h" }, small: { type: "boolean" }, fleet: { type: "boolean" },
      agents: { type: "string" }, workers: { type: "string" }, "follow-ups": { type: "string" },
      model: { type: "string" }, timeout: { type: "string" }, root: { type: "string" },
      port: { type: "string" }, run: { type: "string" }, "no-viewer": { type: "boolean" },
    },
  });
  if (values.help || positionals.length === 0) { console.log(HELP); return; }
  if (positionals.length !== 1) throw new Error("Expected one command: run, view, or doctor");
  const command = positionals[0];
  if (!["run", "view", "doctor"].includes(command!)) throw new Error(`Unknown command: ${command}`);
  if (values.small && values.fleet) throw new Error("Choose --small or --fleet, not both");
  if (command !== "run" && (values.small || values.fleet || values.agents || values.workers || values["follow-ups"] || values.timeout || values["no-viewer"])) {
    throw new Error("Fleet size, timeout, and --no-viewer options apply only to run");
  }
  if (values.run && command !== "view") throw new Error("--run applies only to view");
  const model = values.model ?? "auto";
  const root = resolve(values.root ?? ".fleet");
  const port = integer(values.port, 8174, "port");
  if (port < 0 || port > 65535) throw new Error("port must be from 0 to 65535");
  if (command === "doctor") {
    const token = await resolveToken();
    const directory = await mkdtemp(join(tmpdir(), "copilot-fleet-doctor-"));
    const client = copilotClient(directory, token);
    try {
      await client.start();
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated) throw new Error("GitHub credential is not authenticated for Copilot");
      console.log(`Authenticated GitHub account: ${auth.login ?? "unknown"}`);
      const models = await client.listModels();
      console.log(`Available models (${models.length}): ${models.map(item => item.id).join(", ") || "none"}`);
      if (model !== "auto" && !models.some(item => item.id === model)) {
        throw new Error(`Model ${model} is not listed. Check Copilot entitlement/organization policy, or choose an available --model. No inference was attempted.`);
      }
      console.log(model === "auto"
        ? "Authentication OK; Copilot Auto routing selected. Some plans hide all picker models. A live run checks inference access. No model prompt was sent."
        : `Model ${model} is listed. A live run checks inference access. No model prompt was sent.`);
    } catch (error) { throw new Error(publicError(error, token)); }
    finally { await client.stop(); await rm(directory, { recursive: true, force: true }); }
    return;
  }
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let viewer: FleetViewer | undefined;
  try {
    if (command === "view") {
      let runDirectory: string;
      if (values.run) { runDirectory = resolve(values.run); }
      else {
        const latest: unknown = JSON.parse(await readFile(join(root, "latest.json"), "utf8"));
        if (!latest || typeof latest !== "object" || !("runDirectory" in latest) || typeof latest.runDirectory !== "string") {
          throw new Error("Invalid latest.json; pass view --run PATH to select a saved run");
        }
        runDirectory = latest.runDirectory;
      }
      await readFile(join(runDirectory, "summary.json"), "utf8");
      viewer = await startViewer({ runDir: runDirectory, port });
      console.log(`Viewer: ${viewer.url}\nRun: ${runDirectory}\nPress Ctrl+C to stop the viewer.`);
    } else {
      const preset = values.small ? [3, 2, 1] : values.fleet ? [100, 20, 10] : [20, 5, 2];
      const config = {
        agents: integer(values.agents, preset[0]!, "agents"),
        workers: integer(values.workers, preset[1]!, "workers"),
        followUps: integer(values["follow-ups"], preset[2]!, "follow-ups"),
        timeoutMs: integer(values.timeout, 180, "timeout") * 1000,
        model,
      };
      validateFleet(config);
      const token = await resolveToken();
      await mkdir(join(root, "runs"), { recursive: true, mode: 0o700 });
      const runDirectory = await mkdtemp(join(root, "runs", `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-`));
      await atomicJson(join(root, "latest.json"), { runDirectory });
      if (!values["no-viewer"]) {
        viewer = await startViewer({ runDir: runDirectory, port });
        console.log(`Viewer: ${viewer.url}`);
      }
      console.log(`Run: ${runDirectory}\nCopilot model: ${model}; ${config.agents} agents / ${config.workers} workers / ${config.followUps} handoffs`);
      const summary = await runFleet({
        ...config, runDirectory, token, signal: shutdown.signal,
        onEvent: event => console.log(`${event.seq} ${event.type}${event.agentId ? ` ${event.agentId}` : ""}${event.workerId ? ` worker-${event.workerId}` : ""}${event.detail ? `: ${event.detail}` : ""}`),
      });
      console.log(`${summary.status.toUpperCase()}: ${summary.completedTurns} turns; ${summary.verifiedHandoffs}/${summary.followUps} verified handoffs; peak ${summary.maxConcurrent}/${summary.workers} workers`);
      if (summary.status !== "completed") process.exitCode = 1;
      if (viewer) console.log("Press Ctrl+C to stop the viewer. Results stay on disk.");
    }
    if (viewer && !shutdown.signal.aborted) {
      const stopped = Promise.withResolvers<void>();
      shutdown.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      await stopped.promise;
    }
  } finally {
    await viewer?.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

await main().catch(error => { console.error(`Error: ${publicError(error)}`); process.exitCode = 1; });
