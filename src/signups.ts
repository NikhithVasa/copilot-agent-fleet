import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

export const COUNTS = [6, 1, 1, 1, 2] as const;
export const CSV_NAME = "signup_clean.csv";
const MAX_CSV_BYTES = 16_384;

export function signupCsv(number: number, updated = false): string {
  const days = ["Mon", "Mon", "Mon", "Mon", "Mon", "Mon", "Tue", "Wed", "Thu", "Fri"];
  const rows = days.map((day, i) => `Person${String(number).padStart(3, "0")}_${i + 1},${day}`);
  if (updated) rows.push(`Rae${String(number).padStart(3, "0")},Fri`);
  return `name,day\n${rows.join("\n")}\n`;
}

// No path parameter: the model can access exactly this one file, not its session state.
export async function saveCsv(workspace: string, value: unknown): Promise<string> {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_CSV_BYTES) {
    throw new Error("csv must be a string of at most 16384 bytes");
  }
  const file = await open(join(workspace, CSV_NAME), "wx", 0o600);
  try { await file.writeFile(value, "utf8"); } finally { await file.close(); }
  return "Saved signup_clean.csv";
}

export async function saveSignups(workspace: string, number: number, value: unknown): Promise<string> {
  const expected = signupCsv(number);
  if (typeof value !== "string" || value.trim() !== expected.trim()) {
    // Reject before opening the file, so a normal tool correction can still save it.
    // Never repair or replace model-proposed rows silently.
    throw new Error(`CSV must contain all ten requested rows exactly. Correct the CSV and call save_csv again. Expected:\n${expected}`);
  }
  return saveCsv(workspace, value);
}

export async function readCsv(workspace: string): Promise<string> {
  const file = await open(join(workspace, CSV_NAME), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CSV_BYTES) {
      throw new Error("Expected a small, unlinked regular CSV file");
    }
    return await file.readFile("utf8");
  } finally { await file.close(); }
}

export async function verifyCsv(workspace: string, number: number, updated: boolean): Promise<void> {
  if ((await readCsv(workspace)).trim() !== signupCsv(number, updated).trim()) {
    throw new Error(`Agent ${number}: CSV contents do not match its own signup rows`);
  }
}

export function savePrompt(batch: string, number: number): string {
  return `Remember batch ID ${batch} in this conversation only. Never write the batch ID into a file. Use save_csv to save exactly this CSV, then reply SAVED.\n${signupCsv(number)}`;
}

export function countPrompt(): string {
  return "The signup CSV was changed outside this conversation. Use read_csv to reopen it. Recall the batch ID from our earlier conversation. Reply with that batch ID followed by the five daily counts Monday through Friday. Six space-separated values only, no labels, Markdown, or punctuation.";
}

export function verifyAnswer(answer: string, batch: string): void {
  const actual = answer.trim().split(/\s+/);
  const expected = [batch, ...COUNTS.map(String)];
  if (actual.length !== expected.length || actual.some((value, i) => value !== expected[i])) {
    throw new Error("Resumed agent did not recall its conversation batch ID and updated Monday-Friday counts");
  }
}
