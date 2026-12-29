import assert from "node:assert/strict";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { publicError, resolveToken } from "../src/auth.js";
import { readCsv, saveCsv, saveSignups, signupCsv } from "../src/signups.js";
import { SnapshotStore, type AgentState } from "../src/store.js";

test("CSV tools refuse symlinks, hardlinks, oversized writes, and overwriting existing files", async t => {
  const root = await mkdtemp(join(tmpdir(), "fleet-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const outside = join(root, "outside.csv");
  await writeFile(outside, "private");
  const target = join(workspace, "signup_clean.csv");
  await symlink(outside, target);
  await assert.rejects(readCsv(workspace));
  await assert.rejects(saveCsv(workspace, "overwrite"));
  assert.equal(await readFile(outside, "utf8"), "private");
  await rm(target);
  await link(outside, target);
  await assert.rejects(readCsv(workspace), /regular CSV/);
  await rm(target);
  await assert.rejects(saveCsv(workspace, "x".repeat(16_385)), /16384/);
  await assert.rejects(saveCsv(workspace, undefined), /string/);
  await saveCsv(workspace, signupCsv(1));
  await assert.rejects(saveCsv(workspace, "overwrite"), /EEXIST/);
  assert.equal(await readCsv(workspace), signupCsv(1));
});

test("an omitted signup row fails before writing and can be corrected by the next tool call", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "fleet-tool-validation-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const incomplete = signupCsv(3).replace("Person003_6,Mon\n", "");
  await assert.rejects(saveSignups(workspace, 3, incomplete), /all ten requested rows/);
  await assert.rejects(access(join(workspace, "signup_clean.csv")), /ENOENT/);
  await saveSignups(workspace, 3, signupCsv(3));
  assert.equal(await readCsv(workspace), signupCsv(3));
});

test("snapshot restoration preserves files and conversation while excluding runtime credential/config files", async t => {
  const root = await mkdtemp(join(tmpdir(), "fleet-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SnapshotStore(root);
  const initial: AgentState = { agentId: "agent-001", number: 1, sessionId: "fleet-session", batch: "conversation-only" };
  const worker = await store.checkout(initial, 1);
  await saveCsv(join(worker, "workspace"), signupCsv(1));
  const session = join(worker, "copilot", "session-state", initial.sessionId);
  await mkdir(session);
  await writeFile(join(session, "events.jsonl"), "private conversation\n");
  await writeFile(join(worker, "copilot", "config.json"), '{"token":"do-not-copy"}');
  const saved = await store.checkpoint(initial, 1);
  await rm(store.workerDirectory(1), { recursive: true });
  const restored = await store.checkout(await store.load(initial.agentId), 2);
  assert.equal(await readCsv(join(restored, "workspace")), signupCsv(1));
  assert.equal(await readFile(join(restored, "copilot", "session-state", initial.sessionId, "events.jsonl"), "utf8"), "private conversation\n");
  await assert.rejects(readFile(join(restored, "copilot", "config.json")), /ENOENT/);
  await symlink(join(root, "outside"), join(restored, "workspace", "bad-link"));
  await assert.rejects(store.checkpoint(saved, 2), /reject symlinks/);
  assert.deepEqual(await store.load(initial.agentId), saved, "failed checkpoint must not replace the good generation");
  assert.throws(() => store.agentDirectory("../../outside"), /Invalid agent/);
  await writeFile(join(store.agentDirectory(initial.agentId), "state.json"), JSON.stringify({ ...saved, generation: "../../outside" }));
  await assert.rejects(store.load(initial.agentId), /Invalid persisted agent checkpoint/);
});

test("authentication has explicit precedence and credentials are redacted from errors", async () => {
  assert.equal(await resolveToken({ COPILOT_GITHUB_TOKEN: "copilot", GH_TOKEN: "gh", GITHUB_TOKEN: "github" }), "copilot");
  assert.equal(await resolveToken({ GH_TOKEN: "gh", GITHUB_TOKEN: "github" }), "gh");
  assert.equal(await resolveToken({ GITHUB_TOKEN: "github" }), "github");
  assert.equal(publicError(new Error("denied raw-secret and gho_hiddenToken"), "raw-secret"), "denied [REDACTED] and [REDACTED]");
});
