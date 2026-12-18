// The long-lived server: one Chromium, one isolated context per persona, driven over HTTP on 127.0.0.1 only.
// Started in the background by `drd start`; every request must carry the random token from the state file.
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { chromium } from "playwright";
import { Persona, validName } from "./persona.mjs";
import { writeState, clearState } from "./state.mjs";

const IDLE_MS = 30 * 60_000; // shut down after 30 minutes without requests
const token = randomBytes(24).toString("hex");
const browser = await chromium.launch();
const personas = new Map();
let idle;

const bump = () => { clearTimeout(idle); idle = setTimeout(shutdown, IDLE_MS); };

async function shutdown() {
  clearState(process.pid);
  await Promise.all([...personas.values()].map((p) => p.close()));
  await browser.close().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
browser.on("disconnected", () => { clearState(process.pid); process.exit(1); });

const fail = (msg) => { throw new Error(msg); };

function getPersona(name) {
  const p = personas.get(name);
  if (!p || p.closed) { personas.delete(name); fail(`no persona "${name}" is running; start it with drd start --persona ${name}`); }
  return p;
}

async function start({ persona, viewport, mobile, scale, out, tab }) {
  if (!validName(persona)) fail("persona names use letters, digits, - and _ (up to 40)");
  if (personas.has(persona) && !personas.get(persona).closed) fail(`${persona} is already running; stop it first (drd stop --persona ${persona})`);
  if (typeof out !== "string" || !isAbsolute(out)) fail("out must be an absolute path");
  const w = viewport?.width, h = viewport?.height;
  if (!(w >= 200 && w <= 4000 && h >= 200 && h <= 4000)) fail("viewport must be WIDTHxHEIGHT, e.g. 375x812");
  const p = new Persona(browser, persona, { viewport: { width: w, height: h }, mobile: !!mobile, scale, out, tab });
  personas.set(persona, p);
  try { await p.open(); } catch (e) { personas.delete(persona); throw e; }
  return { ok: true, persona, viewport: `${w}x${h}`, mobile: !!mobile, scale: p.opts.scale ?? (mobile ? 3 : 1), tab: p.tab, log: p.log };
}

async function run({ persona, actions }) {
  const p = getPersona(persona);
  const res = await p.runAll(actions);
  if (p.closed) personas.delete(persona);
  return res;
}

async function stop({ persona }) {
  if (!persona) { setTimeout(shutdown, 50); return { ok: true, stopped: "server" }; }
  const p = getPersona(persona);
  personas.delete(persona);
  await p.close();
  return { ok: true, stopped: persona };
}

// Replays a persona's log, up to a step, into a fresh context named `as`, and leaves it open.
async function replay({ persona, until, out, as }) {
  if (!validName(persona)) fail("bad persona name");
  if (typeof out !== "string" || !isAbsolute(out)) fail("out must be an absolute path");
  const dir = join(out, persona);
  if (!existsSync(join(dir, "actions.jsonl"))) fail(`no action log at ${join(dir, "actions.jsonl")}`);
  const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
  const log = readFileSync(join(dir, "actions.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const last = Number.isInteger(until) ? until : log.at(-1)?.step ?? 0;
  const name = as ?? `${persona}-replay`;
  if (!validName(name)) fail("bad replay name");
  if (personas.has(name)) { await personas.get(name).close(); personas.delete(name); }
  const p = new Persona(browser, name, { ...session, out });
  personas.set(name, p);
  await p.open();

  const steps = [];
  for (const entry of log) {
    if (entry.step > last) break;
    const cmd = entry.action?.cmd;
    if (["look", "shot", "report", "quit"].includes(cmd)) continue;
    const r = await p.runAll(entry.action);
    const note = !r.ok && entry.ok ? `now fails: ${r.error}`
      : r.ok && !entry.ok ? "failed originally, works now"
      : entry.url && r.url !== entry.url ? `different page: ${r.url} (was ${entry.url})` : null;
    steps.push(`${entry.step} ${cmd}${note ? ` · ${note}` : " · same"}`);
  }
  const final = await p.runAll({ cmd: "look" });
  return { ok: true, replayed: steps.length, until: last, as: name, steps, ...final, step: undefined, cmd: undefined };
}

const routes = { "/start": start, "/run": run, "/stop": stop, "/replay": replay };

const authorized = (req) => {
  const got = Buffer.from(String(req.headers.authorization || ""));
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
};

const server = http.createServer((req, res) => {
  bump();
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (!authorized(req) || req.headers.host !== `127.0.0.1:${server.address().port}`) return send(401, { error: "unauthorized" });
  if (req.method === "GET" && req.url === "/ping") return send(200, { ok: true, personas: [...personas.keys()] });
  const route = req.method === "POST" && routes[req.url];
  if (!route) return send(404, { error: "not found" });
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on("end", async () => {
    try { send(200, await route(JSON.parse(body || "{}"))); }
    catch (e) { send(200, { ok: false, error: String(e.message).split("\n")[0] }); }
  });
});

server.listen(0, "127.0.0.1", () => {
  writeState({ port: server.address().port, token, pid: process.pid });
  bump();
  console.log(`drd server ready on 127.0.0.1:${server.address().port} (pid ${process.pid})`);
});
