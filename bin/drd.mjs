#!/usr/bin/env node
// drd: drive an isolated browser per persona with one shell command per action (or batch of actions).
import { spawn } from "node:child_process";
import { openSync, closeSync, statSync, rmSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lockFile, logFile, ensureStateDir, readState, call, ping } from "../lib/state.mjs";

const USAGE = `drd: a browser for simulated-user personas

  drd start --persona P1 [--viewport 375x812] [--mobile] [--scale 3] [--tab main] [--out ./drd-out]
  drd P1 '{"cmd":"look"}'                       one action
  drd P1 '[{"cmd":"fill",...},{"cmd":"click",...}]'  a batch, in order, stops at the first error
  drd stop [--persona P1]                       close one persona, or the whole server
  drd replay --persona P1 [--until 12] [--as P1-replay] [--out ./drd-out]

Add --json to print raw JSON. Actions: goto, look, click, fill, select, type, press, hold, scroll, reload, back,
forward, wait, switch, shot, quit. See the README for their fields.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? (args.splice(i, 1), true) : false; };
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};

// Reuse the running server, or start one. A lock file keeps parallel `drd start` calls from starting two.
async function ensureServer() {
  ensureStateDir();
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const state = readState();
    if (await ping(state)) return state;
    let fd;
    try { fd = openSync(lockFile, "wx", 0o600); } catch {
      try { if (Date.now() - statSync(lockFile).mtimeMs > 20000) rmSync(lockFile, { force: true }); } catch {}
      await sleep(150);
      continue;
    }
    try {
      const log = openSync(logFile, "a", 0o600);
      const server = join(dirname(fileURLToPath(import.meta.url)), "../lib/server.mjs");
      spawn(process.execPath, [server], { detached: true, stdio: ["ignore", log, log], env: process.env }).unref();
      closeSync(log);
      while (Date.now() < deadline) {
        await sleep(150);
        const s = readState();
        if (await ping(s)) return s;
      }
    } finally { closeSync(fd); rmSync(lockFile, { force: true }); }
  }
  throw new Error(`the server didn't start within 20 s; see ${logFile}`);
}

async function connected() {
  const state = readState();
  if (!(await ping(state))) throw new Error("no drd server is running; start a persona first (drd start --persona P1)");
  return state;
}

// Plain-text rendering of results, easier for a model to read than escaped JSON.
function render(r, prev) {
  const out = [];
  const head = r.step !== undefined ? `#${r.step} ${r.cmd ?? "?"}` : "";
  out.push(r.ok ? `${head} ok · ${r.ms ?? 0}ms`.trim() : `${head} ERROR: ${r.error}`.trim());
  if (r.notRun) out.push(`(the remaining ${r.notRun} action(s) of the batch were not run)`);
  if (r.bye) out.push("closed");
  if (r.bye || r.url === undefined) return out.join("\n");
  if (r.saved) out.push(`saved: ${r.saved}`);
  if (r.expected) out.push(`you expected: ${r.expected}`);
  if (!prev || r.url !== prev.url) out.push(`url: ${r.url}`);
  if (r.tab && (!prev || r.tab !== prev.tab)) out.push(`tab: ${r.tab} (tabs: ${r.tabs.join(", ")})`);
  if (r.focused && !r._mid) out.push(`focused: ${r.focused}`);
  if (r.messages?.length) out.push("messages:", ...r.messages.map((m) => `  ${m}`));
  if (r.changed) out.push(r.changed.length ? "changed:" : "changed: nothing on screen changed", ...r.changed.map((l) => `  ${l}`));
  if (r.page !== undefined) out.push("page:", r.page);
  return out.join("\n");
}

function print(res, json) {
  if (json) return console.log(JSON.stringify(res, null, 1));
  if (!Array.isArray(res)) return console.log(render(res));
  console.log(res.map((r, i) => render({ ...r, _mid: i < res.length - 1 }, res[i - 1])).join("\n\n"));
}

async function main() {
  const json = flag("json");
  const cmd = args[0];
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return console.log(USAGE);

  if (cmd === "start") {
    const persona = opt("persona");
    const [w, h] = String(opt("viewport", "1280x800")).split("x").map(Number);
    const mobile = flag("mobile");
    const scale = opt("scale");
    const res = await call(await ensureServer(), "/start", {
      persona, viewport: { width: w, height: h }, mobile, scale: scale ? Number(scale) : undefined,
      tab: opt("tab"), out: resolve(opt("out", "drd-out")),
    });
    if (json || !res.ok) print(res, json);
    else console.log(`ready: ${res.persona} · ${res.viewport}${res.mobile ? " mobile" : ""} ×${res.scale} · tab "${res.tab}" · log ${res.log}`);
    return res.ok;
  }

  if (cmd === "stop") {
    const persona = opt("persona");
    const state = readState();
    if (!(await ping(state))) { console.log("no drd server is running"); return true; }
    const res = await call(state, "/stop", { persona });
    if (!persona) for (let i = 0; i < 50 && (await ping(state)); i++) await sleep(100); // wait until it has exited
    if (json) print(res, json);
    else console.log(res.ok ? `stopped ${res.stopped}` : `ERROR: ${res.error}`);
    return res.ok;
  }

  if (cmd === "replay") {
    const until = opt("until"), persona = opt("persona");
    const res = await call(await ensureServer(), "/replay", {
      persona, until: until === undefined ? undefined : Number(until), as: opt("as"),
      out: resolve(opt("out", "drd-out")),
    });
    if (json || !res.ok) print(res, json);
    else console.log(`replayed ${res.replayed} actions of ${persona} up to step ${res.until} into "${res.as}" (drive it with: drd ${res.as} '...')\n` +
      res.steps.map((s) => `  ${s}`).join("\n") + "\n" + render(res));
    return res.ok;
  }

  // drd P1 '<json>'
  if (args.length < 2) throw new Error(`give an action, e.g. drd ${cmd} '{"cmd":"look"}'`);
  let actions;
  try { actions = JSON.parse(args.slice(1).join(" ")); } catch { throw new Error(`the action isn't valid JSON: ${args.slice(1).join(" ").slice(0, 200)}`); }
  const res = await call(await connected(), "/run", { persona: cmd, actions });
  print(res, json);
  return Array.isArray(res) ? res.every((r) => r.ok) : res.ok;
}

main().then((ok) => process.exit(ok === false ? 1 : 0), (e) => {
  console.log(`ERROR: ${String(e.message).split("\n")[0]}`);
  process.exit(1);
});
