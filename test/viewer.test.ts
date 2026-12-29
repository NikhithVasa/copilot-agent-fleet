import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { startViewer } from "../src/viewer.js";
import type { RunSummary, FleetEvent } from "../src/types.js";

const summary: RunSummary = {
  runId: "viewer-test", status: "running", mode: "copilot", model: "<script>alert(1)</script>",
  agents: 100, workers: 20, followUps: 2, completedTurns: 0, verifiedHandoffs: 0,
  maxConcurrent: 0, startedAt: "2026-12-28T00:00:00.000Z",
};
const started: FleetEvent = {
  seq: 1, time: summary.startedAt, type: "turn.started", agentId: "agent-001", workerId: 1, phase: "save",
};

async function fixture(t: TestContext) {
  const runDir = await mkdtemp(join(tmpdir(), "fleet-viewer-"));
  const viewer = await startViewer({ runDir, port: 0 });
  t.after(async () => {
    await viewer.close();
    await rm(runDir, { recursive: true, force: true });
  });
  return { runDir, ...viewer };
}

// node:http preserves the raw request target, unlike fetch's URL normalization.
async function rawRequest(url: string, path: string, method = "GET") {
  const result = Promise.withResolvers<{ status: number; body: string; allow: string | undefined }>();
  const parsed = new URL(url);
  const req = request({ hostname: parsed.hostname, port: parsed.port, path, method }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => { body += chunk; });
    response.on("error", result.reject);
    response.on("end", () => result.resolve({ status: response.statusCode!, body, allow: response.headers.allow }));
  });
  req.on("error", result.reject);
  req.end();
  return result.promise;
}

test("viewer reads initialization and subsequent persisted updates without restart", async (t) => {
  const viewer = await fixture(t);
  assert.match(viewer.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const initial = await fetch(`${viewer.url}/api/run`);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.deepEqual(await initial.json(), { summary: null, events: [] });
  await writeFile(join(viewer.runDir, "summary.json"), JSON.stringify(summary));
  await writeFile(join(viewer.runDir, "events.jsonl"), `${JSON.stringify(started)}\n`);
  const first = await fetch(`${viewer.url}/api/run`);
  assert.deepEqual(await first.json(), { summary, events: [started] });
  const completed: FleetEvent = { ...started, seq: 2, type: "turn.completed", detail: "verified handoff to worker 2" };
  const done: RunSummary = { ...summary, status: "completed", completedTurns: 1, verifiedHandoffs: 1 };
  await appendFile(join(viewer.runDir, "events.jsonl"), `${JSON.stringify(completed)}\n`);
  await writeFile(join(viewer.runDir, "summary.json"), JSON.stringify(done));
  const latest = await fetch(`${viewer.url}/api/run`);
  assert.deepEqual(await latest.json(), { summary: done, events: [started, completed] });
});

test("viewer tolerates only an unfinished final JSONL record and resumes after append", async (t) => {
  const viewer = await fixture(t);
  const path = join(viewer.runDir, "events.jsonl");
  await writeFile(path, `${JSON.stringify(started)}\n{"seq":2,"time":"unfinished`);
  assert.deepEqual(await (await fetch(`${viewer.url}/api/run`)).json(), { summary: null, events: [started] });
  await appendFile(path, '","type":"run.completed"}\n');
  const recovered = await (await fetch(`${viewer.url}/api/run`)).json() as { events: FleetEvent[] };
  assert.equal(recovered.events.length, 2);
  await writeFile(path, `${JSON.stringify(started)}\nnot-json\n`);
  assert.equal((await fetch(`${viewer.url}/api/run`)).status, 500);
  await writeFile(path, `${JSON.stringify(started)}\nnot-json`);
  assert.equal((await fetch(`${viewer.url}/api/run`)).status, 500);
  await writeFile(path, `${JSON.stringify(started)}\n{"seq":2}`);
  assert.equal((await fetch(`${viewer.url}/api/run`)).status, 500);
  await writeFile(path, `${JSON.stringify(started)}\n{"seq":`);
  assert.equal((await fetch(`${viewer.url}/api/run`)).status, 200);
  await writeFile(path, `${JSON.stringify(started)}\n{"seq":\n`);
  assert.equal((await fetch(`${viewer.url}/api/run`)).status, 500);
});

test("viewer rejects invalid summary data instead of reporting an empty run", async (t) => {
  const viewer = await fixture(t);
  for (const text of ['{"status":', '{"status":"running"}', JSON.stringify({ ...summary, workers: -1 })]) {
    await writeFile(join(viewer.runDir, "summary.json"), text);
    const response = await fetch(`${viewer.url}/api/run`);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Unable to read persisted run data" });
  }
});

test("viewer serves only fixed assets with a restrictive CSP and no mutation routes", async (t) => {
  const viewer = await fixture(t);
  for (const [path, type] of [["/", "text/html"], ["/viewer.js", "text/javascript"], ["/style.css", "text/css"]]) {
    const response = await fetch(`${viewer.url}${path}`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type")?.startsWith(type!));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const csp = response.headers.get("content-security-policy")!;
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(!csp.includes("unsafe-inline"));
    assert.ok((await response.text()).length > 0);
  }
  for (const path of ["/../summary.json", "/%2e%2e/summary.json", "/public/index.html", "/summary.json", "/api/run?file=summary.json", "/constructor", "/%2e%2e/"]) {
    assert.equal((await rawRequest(viewer.url, path)).status, 404, path);
  }
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
    const response = await rawRequest(viewer.url, "/api/run", method);
    assert.equal(response.status, 405, method);
    assert.equal(response.allow, "GET");
  }
});

test("viewer shutdown is idempotent and stops accepting requests", async (t) => {
  const viewer = await fixture(t);
  await fetch(`${viewer.url}/api/run`).then((response) => response.text());
  const first = viewer.close();
  assert.equal(viewer.close(), first);
  await first;
  await assert.rejects(rawRequest(viewer.url, "/api/run"));
});
