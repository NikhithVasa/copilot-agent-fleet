import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { publicError, resolveToken } from "../src/auth.js";
import { openCsv, readCsv, saveCsv, saveSignups, signupCsv } from "../src/signups.js";
import { atomicJson, SnapshotStore, type AgentState } from "../src/store.js";

test("CSV tools refuse symlinks, junctions, hardlinks, oversized writes, and overwriting existing files", async t => {
  const root = await mkdtemp(join(tmpdir(), "fleet storage "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const outside = join(root, "outside.csv");
  await writeFile(outside, "private");
  const target = join(workspace, "signup_clean.csv");
  await symlink(outside, target);
  await assert.rejects(readCsv(workspace));
  await assert.rejects(openCsv(workspace, constants.O_WRONLY | constants.O_APPEND), /regular CSV/);
  await assert.rejects(saveCsv(workspace, "overwrite"));
  assert.equal(await readFile(outside, "utf8"), "private");
  await rm(target);
  await link(outside, target);
  await assert.rejects(readCsv(workspace), /regular CSV/);
  await assert.rejects(openCsv(workspace, constants.O_WRONLY | constants.O_APPEND), /regular CSV/);
  await assert.rejects(saveCsv(workspace, "overwrite"));
  assert.equal(await readFile(outside, "utf8"), "private");
  await rm(target);
  const outsideDirectory = join(root, "outside directory");
  await mkdir(outsideDirectory);
  await symlink(outsideDirectory, target, "junction");
  await assert.rejects(readCsv(workspace), /regular CSV/);
  await assert.rejects(openCsv(workspace, constants.O_WRONLY | constants.O_APPEND), /regular CSV/);
  await rm(target);
  await assert.rejects(saveCsv(workspace, "x".repeat(16_385)), /16384/);
  await assert.rejects(saveCsv(workspace, undefined), /string/);
  await saveCsv(workspace, signupCsv(1));
  await assert.rejects(saveCsv(workspace, "overwrite"), /EEXIST/);
  assert.equal(await readCsv(workspace), signupCsv(1));
  await assert.rejects(openCsv(workspace, constants.O_WRONLY | constants.O_TRUNC), /without creation or truncation/);
  assert.equal(await readCsv(workspace), signupCsv(1));
  const csv = await openCsv(workspace, constants.O_WRONLY | constants.O_APPEND);
  try { await csv.writeFile("Rae001,Fri\n"); } finally { await csv.close(); }
  assert.equal(await readCsv(workspace), signupCsv(1, true));
  await writeFile(target, "x".repeat(16_385));
  await assert.rejects(readCsv(workspace), /regular CSV/);
  await assert.rejects(openCsv(workspace, constants.O_WRONLY | constants.O_APPEND), /regular CSV/);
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
  const root = await mkdtemp(join(tmpdir(), "fleet snapshot with spaces "));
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

test("snapshot checkpoints and restores reject junctions and hardlinks in either tree", async t => {
  const root = await mkdtemp(join(tmpdir(), "fleet snapshot links "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SnapshotStore(root);
  const initial: AgentState = { agentId: "agent-001", number: 1, sessionId: "fleet-session", batch: "conversation-only" };
  const worker = await store.checkout(initial, 1);
  const workspace = join(worker, "workspace");
  const session = join(worker, "copilot", "session-state", initial.sessionId);
  await saveCsv(workspace, signupCsv(1));
  await mkdir(session);
  await writeFile(join(session, "events.jsonl"), "private conversation\n");
  const saved = await store.checkpoint(initial, 1);
  const snapshot = join(store.agentDirectory(initial.agentId), saved.generation!);
  const outside = join(root, "outside directory");
  const privateFile = join(outside, "private.txt");
  await mkdir(outside);
  await writeFile(privateFile, "private");

  for (const phase of ["checkpoint", "restore"] as const) {
    const trees = phase === "checkpoint" ? [workspace, session] : [join(snapshot, "workspace"), join(snapshot, "session")];
    for (const tree of trees) {
      const target = join(tree, "bad junction");
      await symlink(outside, target, "junction");
      assert.equal((await lstat(target)).isSymbolicLink(), true);
      assert.equal((await stat(target)).isDirectory(), true);
      await assert.rejects(
        phase === "checkpoint" ? store.checkpoint(saved, 1) : store.checkout(saved, 2),
        /reject symlinks/,
      );
      await rm(target);
      await link(privateFile, target);
      await assert.rejects(
        phase === "checkpoint" ? store.checkpoint(saved, 1) : store.checkout(saved, 2),
        /hardlinks/,
      );
      await rm(target);
      assert.equal(await readFile(privateFile, "utf8"), "private");
      assert.deepEqual(await store.load(initial.agentId), saved, "rejected trees must not replace the good generation");
    }
  }
  const restored = await store.checkout(saved, 2);
  assert.equal(await readCsv(join(restored, "workspace")), signupCsv(1));
  assert.equal(await readFile(join(restored, "copilot", "session-state", initial.sessionId, "events.jsonl"), "utf8"), "private conversation\n");
});

test("atomic metadata replacement keeps complete JSON visible to concurrent readers", async t => {
  const root = await mkdtemp(join(tmpdir(), "fleet atomic metadata "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state.json");
  const metadata = (revision: number) => ({ revision, payload: `metadata revision ${revision} `.repeat(128) });
  await atomicJson(path, metadata(0));
  let finished = false;
  let reads = 0;
  await Promise.all([
    (async () => {
      try {
        for (let revision = 1; revision <= 20; revision++) {
          await atomicJson(path, metadata(revision));
          assert.deepEqual(JSON.parse(await readFile(path, "utf8")), metadata(revision));
        }
      } finally { finished = true; }
    })(),
    (async () => {
      do {
        const observed = JSON.parse(await readFile(path, "utf8")) as { revision: number; payload: string };
        assert.ok(Number.isInteger(observed.revision) && observed.revision >= 0 && observed.revision <= 20);
        assert.deepEqual(observed, metadata(observed.revision));
        reads++;
      } while (!finished);
    })(),
  ]);
  assert.ok(reads > 0);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), metadata(20));
  assert.deepEqual(await readdir(root), ["state.json"]);
});

test("authentication has explicit precedence and credentials are redacted from errors", async () => {
  assert.equal(await resolveToken({ COPILOT_GITHUB_TOKEN: "copilot", GH_TOKEN: "gh", GITHUB_TOKEN: "github" }), "copilot");
  assert.equal(await resolveToken({ GH_TOKEN: "gh", GITHUB_TOKEN: "github" }), "gh");
  assert.equal(await resolveToken({ GITHUB_TOKEN: "github" }), "github");
  assert.equal(publicError(new Error("denied raw-secret and gho_hiddenToken"), "raw-secret"), "denied [REDACTED] and [REDACTED]");
});
