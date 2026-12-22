// End-to-end tests: the real CLI and server against a static page served here. Run with: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const cli = join(root, "../bin/drd.mjs");
const work = mkdtempSync(join(tmpdir(), "drd-test-"));
const out = join(work, "out");
const env = { ...process.env, DRD_STATE_DIR: join(work, "state") };
let site, base;

// Runs the CLI with --json and returns its parsed output.
const drd = (...args) => new Promise((resolve, reject) => {
  execFile(process.execPath, [cli, ...args, "--json"], { env, timeout: 60000 }, (err, stdout) => {
    try { resolve(JSON.parse(stdout)); } catch { reject(err || new Error(stdout)); }
  });
});
const act = (persona, actions) => drd(persona, JSON.stringify(actions));
const startPersona = (name, ...extra) => drd("start", "--persona", name, "--out", out, ...extra);

before(async () => {
  site = http.createServer((req, res) => {
    const file = join(root, "site", req.url === "/" ? "index.html" : req.url.split("?")[0]);
    if (!file.startsWith(join(root, "site")) || !existsSync(file)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": extname(file) === ".html" ? "text/html" : "text/plain" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${site.address().port}/`;
});

after(async () => {
  await new Promise((r) => execFile(process.execPath, [cli, "stop"], { env }, r));
  site.close();
  rmSync(work, { recursive: true, force: true });
});

test("two personas started in parallel are isolated: storage doesn't leak", async () => {
  const [a, b] = await Promise.all([startPersona("A"), startPersona("B", "--viewport", "375x812", "--mobile")]);
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
  await act("A", [{ cmd: "goto", url: base }, { cmd: "fill", label: "Name", value: "Ana" }, { cmd: "click", role: "button", name: "Save name" }]);
  await act("A", { cmd: "reload" });
  assert.match((await act("A", { cmd: "look" })).page, /Stored: Ana/);
  const gotoB = await act("B", { cmd: "goto", url: base });
  assert.match(gotoB.page, /Stored: none/);
});

test("results carry a diff of what changed, not the whole tree", async () => {
  const [fill, save] = await act("A", [{ cmd: "fill", label: "Name", value: "Bo" }, { cmd: "click", role: "button", name: "Save name" }]);
  assert.deepEqual(fill.changed, ['~ textbox "Name": Bo  (was: textbox "Name")']);
  assert.equal(save.page, undefined);
  assert.ok(save.changed.some((l) => l.startsWith("+ ") && l.includes("Stored: Bo")), save.changed.join("\n"));
  assert.ok(!save.changed.some((l) => l.includes("Test shop")), "unchanged lines are left out");
  const look = await act("A", { cmd: "look" });
  assert.match(look.page, /heading "Test shop"/);
});

test("a toast on screen for 200 ms is still reported in messages", async () => {
  const r = await act("A", { cmd: "click", role: "button", name: "Flash" });
  assert.ok(r.messages.includes("status: Saved for a moment"), JSON.stringify(r.messages));
});

test("dialogs, console errors and failed requests are reported, without query strings", async () => {
  const no = await act("A", { cmd: "click", role: "button", name: "Ask" });
  assert.ok(no.messages.includes(`dialog: confirm "Really delete? This can't be undone." → dismissed`), JSON.stringify(no.messages));
  const yes = await act("A", { cmd: "click", role: "button", name: "Ask", dialog: "accept" });
  assert.ok(yes.messages.some((m) => m.includes("→ accepted")));
  assert.ok(yes.changed.some((l) => l.includes("Answer: yes")));
  const net = await act("A", { cmd: "click", role: "button", name: "Load missing" });
  assert.ok(net.messages.includes("network: GET /missing → 404"), JSON.stringify(net.messages));
  assert.ok(net.messages.includes("console error: load failed"));
  assert.ok(!JSON.stringify(net.messages).includes("secret"));
});

test("hold triggers a hold-to-confirm button; a click doesn't", async () => {
  const click = await act("A", { cmd: "click", role: "button", name: "Hold to delete" });
  assert.deepEqual(click.changed, []);
  const hold = await act("A", { cmd: "hold", role: "button", name: "Hold to delete", ms: 1300 });
  assert.ok(hold.changed.includes('+ heading "Deleted" [level=2]'), JSON.stringify(hold.changed));
});

test("switch opens a named tab and keeps the first tab's state", async () => {
  await act("B", [{ cmd: "click", role: "button", name: "Add one" }, { cmd: "click", role: "button", name: "Add one" }]);
  const other = await act("B", { cmd: "switch", to: "console", url: `${base}page2.html` });
  assert.equal(other.tab, "console");
  assert.match(other.page, /Page two/);
  const back = await act("B", { cmd: "switch", to: "main" });
  assert.equal(back.url, base);
  assert.deepEqual(back.changed, [], "nothing changed on the first tab while away");
  assert.match((await act("B", { cmd: "look" })).page, /Count: 2/);
});

test("a batch runs in order and stops at the first error", async () => {
  const res = await act("B", [
    { cmd: "click", role: "button", name: "Add one" },
    { cmd: "click", role: "button", name: "No such button" },
    { cmd: "click", role: "button", name: "Add one" },
  ]);
  assert.equal(res.length, 2);
  assert.equal(res[1].ok, false);
  assert.match(res[1].error, /^No element matches/);
  assert.ok(!res[1].error.includes("\n"));
  assert.equal(res[1].notRun, 1);
  assert.match((await act("B", { cmd: "look" })).page, /Count: 3/);
});

test("the action log records every step, and replay reproduces the state", async () => {
  await startPersona("C");
  await act("C", [
    { cmd: "goto", url: base },
    { cmd: "fill", label: "Name", value: "Replayed" },
    { cmd: "click", role: "button", name: "Save name" },
    { cmd: "click", role: "button", name: "Add one" },
    { cmd: "click", role: "button", name: "Add one" },
  ]);
  const log = readFileSync(join(out, "C", "actions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => e.step), [1, 2, 3, 4, 5]);
  assert.equal(log[1].action.cmd, "fill");
  const shot = await act("C", { cmd: "shot", name: "evidence" });
  assert.ok(existsSync(shot.saved) && shot.saved.startsWith(join(out, "C")));

  const rep = await drd("replay", "--persona", "C", "--until", "4", "--out", out);
  assert.equal(rep.ok, true, JSON.stringify(rep));
  assert.equal(rep.as, "C-replay");
  assert.equal(rep.replayed, 4);
  assert.ok(rep.steps.every((s) => s.endsWith("same")), rep.steps.join("\n"));
  assert.match(rep.page, /Stored: Replayed/);
  assert.match(rep.page, /Count: 1/);
  const more = await act("C-replay", { cmd: "click", role: "button", name: "Add one" });
  assert.ok(more.changed.some((l) => l.includes("Count: 2")));
});

test("what the persona expects is logged and handed back, and never used to find the element", async () => {
  await startPersona("E");
  const [, save, miss] = await act("E", [
    { cmd: "goto", url: base },
    { cmd: "click", role: "button", name: "Save name", expect: "My name is kept" },
    { cmd: "click", role: "button", name: "Nowhere", expect: "Something else", surprise: "Nothing told me it saved" },
  ]);
  assert.equal(save.expected, "My name is kept");
  assert.equal(miss.ok, false);
  assert.ok(!miss.error.includes("Something else") && !miss.error.includes("Nothing told me"), miss.error);
  const log = readFileSync(join(out, "E", "actions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log[1].action.expect, "My name is kept");
  assert.equal(log[2].action.surprise, "Nothing told me it saved");
});

test("each action leaves a small picture of the screen, without the page noticing", async () => {
  await startPersona("L", "--viewport", "375x812", "--mobile");
  await act("L", [{ cmd: "goto", url: base }, { cmd: "look" }]);
  const png = readFileSync(join(out, "L", "live.png"));
  assert.equal(png.toString("latin1", 1, 4), "PNG");
  assert.ok(png.readUInt32BE(16) <= 400, `width ${png.readUInt32BE(16)}`);
  assert.ok(png.length < 300_000, `${png.length} bytes`);
  const look = await act("L", { cmd: "look" });
  assert.match(look.page, /Resized: 0/);
});

test("requests without the token are refused", async () => {
  const { port } = JSON.parse(readFileSync(join(work, "state", "state.json"), "utf8"));
  const res = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.equal(res.status, 401);
});

test("report saves the persona's JSON next to its log", async () => {
  const r = await act("B", { cmd: "report", data: { persona: "B", findings: [{ title: "x" }] } });
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "B", "report.json"), "utf8")).findings[0].title, "x");
  assert.equal((await act("B", { cmd: "report" })).ok, false);
});

test("stop closes one persona; quit closes one from inside", async () => {
  assert.equal((await act("A", { cmd: "quit" })).bye, true);
  const gone = await act("A", { cmd: "look" });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /no persona "A"/);
  assert.equal((await drd("stop", "--persona", "B")).ok, true);
});

test("replay works after the whole server has stopped", async () => {
  assert.equal((await drd("stop")).ok, true);
  const rep = await drd("replay", "--persona", "C", "--until", "3", "--out", out);
  assert.equal(rep.ok, true, JSON.stringify(rep));
  assert.match(rep.page, /Stored: Replayed/);
  assert.match(rep.page, /Count: 0/);
});
