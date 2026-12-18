// Where the server's port and token live: a private folder under the OS temp dir, one per user.
import { mkdirSync, lstatSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const uid = process.getuid ? process.getuid() : "user";
export const stateDir = process.env.DRD_STATE_DIR || join(tmpdir(), `drd-${uid}`);
export const stateFile = join(stateDir, "state.json");
export const lockFile = join(stateDir, "start.lock");
export const logFile = join(stateDir, "server.log");

// Create the folder (0700) and refuse one that someone else owns or others can read.
export function ensureStateDir() {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(stateDir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077))
    throw new Error(`unsafe state folder ${stateDir}: it must be a folder you own with mode 700`);
}

export function readState() {
  ensureStateDir();
  try { return JSON.parse(readFileSync(stateFile, "utf8")); } catch { return null; }
}

export function writeState(state) {
  ensureStateDir();
  const tmp = `${stateFile}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, stateFile);
}

export function clearState(pid) {
  if (readState()?.pid === pid) rmSync(stateFile, { force: true });
}

// Talk to the server. Returns the parsed JSON reply, or throws.
export async function call(state, path, body, timeoutMs = 600_000) {
  const res = await fetch(`http://127.0.0.1:${state.port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${state.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401) throw new Error("the server refused the token");
  return res.json();
}

export async function ping(state) {
  if (!state) return false;
  try { return (await call(state, "/ping", undefined, 1500)).ok === true; } catch { return false; }
}
