import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function resolveToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  for (const key of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
    const token = env[key]?.trim();
    if (token) return token;
  }
  try {
    const { stdout } = await exec("gh", ["auth", "token", "--hostname", "github.com"], {
      env, timeout: 10_000, maxBuffer: 64 * 1024,
    });
    if (stdout.trim()) return stdout.trim();
  } catch { /* Report the actionable auth requirement, never command output or credentials. */ }
  throw new Error("No GitHub credential. Set COPILOT_GITHUB_TOKEN or run gh auth login. The account must have Copilot access.");
}

export function publicError(error: unknown, token?: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (token) message = message.split(token).join("[REDACTED]");
  return message.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, "[REDACTED]").slice(0, 2000);
}
