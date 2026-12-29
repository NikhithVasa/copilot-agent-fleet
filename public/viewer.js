"use strict";

const byId = (id) => document.getElementById(id);
let current = { summary: null, events: [] };
let agentKey = "";

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

function renderTimeline() {
  const selected = byId("agent").value;
  const events = current.events.filter((event) => !selected || event.agentId === selected);
  // Keep the page responsive for long runs without hiding the persisted total.
  const visible = events.slice(-500).reverse();
  byId("timeline-count").textContent = `${events.length} matching events${events.length > 500 ? " · showing latest 500" : ""}`;
  const fragment = document.createDocumentFragment();
  for (const event of visible) {
    const row = element("li");
    const heading = element("div", undefined, "event-heading");
    heading.append(element("strong", event.type), element("time", event.time));
    row.append(heading);
    const context = [`#${event.seq}`];
    if (event.agentId !== undefined) context.push(event.agentId);
    if (event.workerId !== undefined) context.push(`worker ${event.workerId}`);
    if (event.phase) context.push(event.phase);
    row.append(element("p", context.join(" · "), "muted"));
    if (event.detail) row.append(element("p", event.detail, "detail"));
    fragment.append(row);
  }
  if (visible.length === 0) fragment.append(element("li", "No events yet for this selection.", "muted"));
  byId("timeline").replaceChildren(fragment);
}

function render() {
  const { summary, events } = current;
  const status = summary?.status ?? "waiting";
  byId("status").textContent = status;
  byId("status").className = `badge ${status}`;
  byId("identity").textContent = summary
    ? `${summary.runId} · ${summary.model} · started ${summary.startedAt}${summary.endedAt ? ` · ended ${summary.endedAt}` : ""}`
    : "Waiting for summary.json — the run has not initialized yet.";
  byId("mapping").textContent = summary
    ? `${summary.agents} logical agents → ${summary.workers} OS workers. Independent resumable sessions, bounded process concurrency.`
    : "Independent agent sessions share a bounded pool of OS workers (fleet preset: 100 agents → 20 workers).";
  const counts = summary ? [
    ["Logical agents", summary.agents], ["OS workers", summary.workers],
    ["Completed turns", summary.completedTurns], ["Verified handoffs", summary.verifiedHandoffs],
    ["Peak concurrency", summary.maxConcurrent], ["Returning agents", summary.followUps],
  ] : [];
  byId("counts").replaceChildren(...counts.map(([label, value]) => {
    const card = element("div");
    card.append(element("dt", label), element("dd", value));
    return card;
  }));
  byId("run-error").hidden = !summary?.error;
  byId("run-error").textContent = summary?.error ?? "";

  const ids = [...new Set(events.flatMap((event) => event.agentId === undefined ? [] : [event.agentId]))].sort();
  const nextAgentKey = JSON.stringify(ids);
  if (nextAgentKey !== agentKey) {
    const selected = byId("agent").value;
    byId("agent").replaceChildren(new Option("All agents", ""), ...ids.map((id) => new Option(id, id)));
    if (ids.includes(selected)) byId("agent").value = selected;
    agentKey = nextAgentKey;
  }

  const workers = new Map();
  for (const event of events) {
    if (event.workerId === undefined) continue;
    if (event.type === "turn.started") workers.set(event.workerId, event);
    if (event.type === "turn.completed" || event.type === "turn.failed") workers.set(event.workerId, null);
  }
  // Worker IDs in fleet runs are one-based; also display any recorded IDs so
  // persisted events remain visible even before their summary arrives.
  const workerIds = new Set(workers.keys());
  if (summary) for (let id = 1; id <= summary.workers; id++) workerIds.add(id);
  const cards = [...workerIds].sort((a, b) => a - b).map((id) => {
    const turn = summary && summary.status !== "running" ? null : workers.get(id);
    const card = element("article", undefined, `worker ${turn ? "busy" : "idle"}`);
    card.append(element("h3", `Worker ${id}`), element("span", turn ? "Busy" : "Idle", "badge"));
    card.append(element("p", turn ? `${turn.agentId ?? "Agent"} · ${turn.phase ?? "turn"}` : "Available for the next turn"));
    return card;
  });
  byId("workers").replaceChildren(...(cards.length ? cards : [element("p", "Worker assignments appear when the run starts.", "muted")]));
  renderTimeline();
}

byId("agent").addEventListener("change", renderTimeline);
async function poll() {
  try {
    const response = await fetch("/api/run", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}: persisted run data unavailable`);
    current = await response.json();
    render();
    byId("connection").textContent = `${current.summary?.status === "running" ? "Live" : current.summary ? "Persisted replay" : "Waiting for initialization"} · last refreshed ${new Date().toLocaleTimeString()}`;
    byId("connection").className = "muted";
  } catch (error) {
    byId("connection").textContent = `Refresh failed: ${error.message}. Retaining the last successful view; retrying in one second.`;
    byId("connection").className = "error";
  } finally {
    setTimeout(poll, 1000);
  }
}
void poll();
