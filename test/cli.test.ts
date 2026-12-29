import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../", import.meta.url));

test("CLI help describes runnable commands without requiring credentials", async () => {
  const { stdout } = await exec(process.execPath, ["--import", "tsx", "src/cli.ts", "--help"], { cwd });
  assert.match(stdout, /run --small/);
  assert.match(stdout, /doctor/);
  assert.match(stdout, /No scripted model fallback/);
});

for (const args of [["run", "--small", "--fleet"], ["run", "--agents", "0"], ["run", "--small", "--workers", "1"], ["view", "--small"], ["run", "--timeout", "no"], ["run", "--port", "65536"], ["unknown"]]) {
  test(`CLI rejects invalid configuration: ${args.join(" ")}`, async () => {
    await assert.rejects(exec(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { cwd, env: { ...process.env, COPILOT_GITHUB_TOKEN: "deliberately-invalid-never-used" } }), error => {
      assert.ok(error instanceof Error && "stderr" in error);
      assert.match(String(error.stderr), /Error:/);
      assert.ok(!String(error.stderr).includes("deliberately-invalid-never-used"));
      return true;
    });
  });
}
