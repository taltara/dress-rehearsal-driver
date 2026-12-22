// One persona: an isolated browser context with named tabs, a message log and an action log.
import { mkdirSync, appendFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { OBSERVER } from "./observer.mjs";
import { clean, diffTrees } from "./diff.mjs";

const PAGE_CAP = 8000;      // characters of a full tree
const CHANGE_CAP = 80;      // lines of a diff
const MSG_CAP = 30;         // messages per result
const LIVE_WIDTH = 360;     // pixels across the live picture
const ACTION_TIMEOUT = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const validName = (s) => typeof s === "string" && /^[\w-]{1,40}$/.test(s);

export const COMMANDS = "goto, look, click, fill, select, type, press, hold, scroll, reload, back, forward, wait, switch, shot, report, quit";

// First line of an error, plus Playwright's reason when it says why an element couldn't be used. Never a stack.
const oneLine = (e) => {
  const lines = String(e?.message ?? e).split("\n");
  const why = lines.find((l) => /intercepts pointer events|not visible|not enabled|is disabled|not stable|not editable|outside of the viewport/.test(l));
  const first = lines[0].replace(/^\w+\.\w+: /, "");
  return (why && !first.includes(why.trim()) ? `${first} (${why.trim()})` : first).slice(0, 400);
};

// One blank page per browser, shared by every persona, that only shrinks pictures.
const shrinkers = new WeakMap();
const shrinker = (browser) => {
  if (!shrinkers.has(browser)) shrinkers.set(browser, browser.newContext().then((c) => c.newPage()));
  return shrinkers.get(browser);
};

export class Persona {
  constructor(browser, name, opts) {
    this.browser = browser;
    this.name = name;
    this.opts = opts; // { viewport: {width,height}, mobile, scale, out, tab }
    this.dir = join(opts.out, name);
    this.tabs = new Map();       // tab name -> page
    this.trees = new WeakMap();  // page -> last tree lines seen by the persona
    this.cdp = new WeakMap();    // page -> its devtools session, for the live picture
    this.inflight = new WeakMap(); // page -> requests in flight (document, fetch, xhr)
    this.messages = [];
    this.step = 0;
    this.queue = Promise.resolve();
    this.dialogPolicy = "dismiss";
    this.popups = 0;
    this.opening = 0;  // pages the driver is opening itself (not popups)
    this.closed = false;
  }

  async open({ rotate = true } = {}) {
    const { viewport, mobile, scale } = this.opts;
    mkdirSync(this.dir, { recursive: true });
    const log = join(this.dir, "actions.jsonl");
    if (rotate && existsSync(log)) renameSync(log, join(this.dir, `actions.${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`));
    writeFileSync(join(this.dir, "session.json"), JSON.stringify({ persona: this.name, ...this.opts }, null, 1));
    this.log = log;

    const ctx = this.ctx = await this.browser.newContext({
      viewport, isMobile: !!mobile, hasTouch: !!mobile, deviceScaleFactor: scale ?? (mobile ? 3 : 1),
    });
    ctx.setDefaultTimeout(ACTION_TIMEOUT);
    await ctx.exposeBinding("__drd_report", ({ page }, kind, text) => this.note(page, String(kind).slice(0, 10), String(text).slice(0, 300)));
    await ctx.addInitScript(OBSERVER);

    ctx.on("dialog", (d) => {
      const accept = d.type() === "alert" || d.type() === "beforeunload" || this.dialogPolicy === "accept";
      this.note(d.page(), "dialog", `${d.type()} "${d.message().slice(0, 200)}" → ${accept ? "accepted" : "dismissed"}`);
      (accept ? d.accept() : d.dismiss()).catch(() => {});
    });
    // Chromium also logs every failed request as a console error; the network line already covers it.
    ctx.on("console", (m) => {
      if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) this.note(m.page(), "console error", m.text().split("\n")[0].slice(0, 200));
    });
    ctx.on("weberror", (e) => this.note(e.page(), "page error", oneLine(e.error()).slice(0, 200)));
    ctx.on("response", (r) => {
      if (r.status() < 400) return;
      const u = new URL(r.url());
      if (u.pathname === "/favicon.ico") return;
      this.note(this.pageOf(r.request()), "network", `${r.request().method()} ${this.where(u, r.request())} → ${r.status()}`);
    });
    ctx.on("request", (r) => this.track(r, 1));
    ctx.on("requestfinished", (r) => this.track(r, -1));
    ctx.on("requestfailed", (r) => {
      this.track(r, -1);
      const err = r.failure()?.errorText || "";
      if (!/ABORTED|cancel/i.test(err)) this.note(this.pageOf(r), "network", `${r.method()} ${this.where(new URL(r.url()), r)} failed (${err})`);
    });
    ctx.on("page", (p) => {
      if (this.opening) return;
      const name = `popup${++this.popups}`;
      this.tabs.set(name, p);
      this.note(p, "tab", `a new tab opened: "${name}" (use switch to go there)`);
    });

    this.tab = validName(this.opts.tab) ? this.opts.tab : "main";
    this.tabs.set(this.tab, await this.newPage());
  }

  async newPage() {
    this.opening++;
    try { return await this.ctx.newPage(); } finally { this.opening--; }
  }

  get page() { return this.tabs.get(this.tab); }

  pageOf(req) { try { return req.frame().page(); } catch { return null; } }

  // Method and path only: no query string (sign-in links carry tokens), no bodies, no headers.
  where(u, req) {
    const page = this.pageOf(req);
    let host = "";
    try { if (page && new URL(page.url()).host !== u.host) host = u.host; } catch {}
    return host + u.pathname;
  }

  track(req, d) {
    if (!["document", "fetch", "xhr"].includes(req.resourceType())) return;
    const page = this.pageOf(req);
    if (page) this.inflight.set(page, Math.max(0, (this.inflight.get(page) || 0) + d));
  }

  note(page, kind, text) {
    let tag = "";
    for (const [name, p] of this.tabs) if (p === page && name !== this.tab) tag = `[${name}] `;
    const line = `${tag}${kind}: ${text}`.replace(/\s+/g, " "); // one line each, whatever the page sent
    const same = this.messages.find((m) => m.line === line);
    if (same) same.n++;
    else if (this.messages.length < 200) this.messages.push({ line, n: 1 });
  }

  drain() {
    const all = this.messages.splice(0).map((m) => (m.n > 1 ? `${m.line} (×${m.n})` : m.line));
    return all.length > MSG_CAP ? [...all.slice(0, MSG_CAP), `…${all.length - MSG_CAP} more`] : all;
  }

  // Wait until the DOM has been quiet for `quiet` ms and no page request is in flight, at most `max` ms.
  async settle(quiet = 150, max = 3000) {
    const page = this.page, t0 = Date.now();
    await sleep(60);
    while (Date.now() - t0 < max) {
      const idle = await page.evaluate(() => performance.now() - (window.__drd_last || 0)).catch(() => 0);
      if (idle >= quiet && !(this.inflight.get(page) > 0)) return;
      await sleep(40);
    }
  }

  async tree() {
    try { return clean(await this.page.ariaSnapshot({ timeout: 4000 })); }
    catch (e) { return [`(couldn't read the page: ${oneLine(e).slice(0, 120)})`]; }
  }

  async focused() {
    try {
      const f = this.page.locator("*:focus");
      if (!(await f.count())) return "nothing";
      const line = (await f.first().ariaSnapshot({ timeout: 500 })).split("\n")[0];
      const m = line.match(/^- ([\w-]+(?: "(?:[^"\\]|\\.)*")?)/);
      return (m ? m[1] : line).slice(0, 120) || "nothing";
    } catch { return "nothing"; }
  }

  // The compact state after an action: what changed since the last result on this tab, or the whole page.
  async state(full) {
    const page = this.page, lines = await this.tree();
    const before = this.trees.get(page);
    this.trees.set(page, lines);
    const out = { url: page.url(), focused: await this.focused() };
    if (this.tabs.size > 1) { out.tab = this.tab; out.tabs = [...this.tabs.keys()]; }
    const text = lines.join("\n");
    let diff = !full && before ? diffTrees(before, lines) : null;
    if (diff && diff.join("\n").length > text.length * 0.6) diff = null; // most of the page changed: show it all
    if (diff) {
      out.changed = diff.length > CHANGE_CAP ? [...diff.slice(0, CHANGE_CAP), `…${diff.length - CHANGE_CAP} more changes (look shows the whole page)`] : diff;
    } else {
      out.page = text.length > PAGE_CAP ? `${text.slice(0, PAGE_CAP)}\n…(cut: ${text.length - PAGE_CAP} more characters; scroll and look again)` : text;
    }
    out.messages = this.drain();
    return out;
  }

  // A small picture of the screen as it is now, replaced after each action, for whoever watches the run.
  // Shrunk in a blank page of its own: asking the browser for a scaled picture fires a resize in the persona's page.
  async picture() {
    try {
      const page = this.page;
      if (!this.cdp.has(page)) this.cdp.set(page, await this.ctx.newCDPSession(page));
      const { data } = await Promise.race([
        this.cdp.get(page).send("Page.captureScreenshot", { format: "jpeg", quality: 70, optimizeForSpeed: true }),
        sleep(1500).then(() => ({})),
      ]);
      if (!data) return;
      const png = await (await shrinker(this.browser)).evaluate(async ([jpeg, width]) => {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${jpeg}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = Math.min(width, img.width);
        c.height = Math.round(img.height * c.width / img.width);
        const g = c.getContext("2d");
        g.imageSmoothingQuality = "high";
        g.drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL("image/png").split(",")[1];
      }, [data, LIVE_WIDTH]);
      const path = join(this.dir, "live.png");
      writeFileSync(`${path}.tmp`, Buffer.from(png, "base64"));
      renameSync(`${path}.tmp`, path);
    } catch {}
  }

  async find(b) {
    const page = this.page;
    const l = b.role ? page.getByRole(b.role, { name: b.name, exact: !!b.exact })
      : b.label ? page.getByLabel(b.label, { exact: !!b.exact })
      : b.text ? page.getByText(b.text, { exact: !!b.exact })
      : null;
    if (!l) throw new Error(`${b.cmd} needs "role" and "name", or "label", or "text"`);
    let n = await l.count();
    if (!n) { await l.first().waitFor({ state: "attached", timeout: 1500 }).catch(() => {}); n = await l.count(); }
    if (!n) throw new Error(`No element matches ${JSON.stringify(strip(b))}${await this.similar(b)}`);
    if (n > 1 && b.nth === undefined) throw new Error(`${n} elements match ${JSON.stringify(strip(b))}; add "nth": 0..${n - 1}`);
    if (b.nth !== undefined && (b.nth < 0 || b.nth >= n)) throw new Error(`"nth" must be 0..${n - 1}`);
    return l.nth(b.nth ?? 0);
  }

  // A hint for a missed target: lines of the current page that look close.
  async similar(b) {
    const want = String(b.name ?? b.label ?? b.text ?? "").toLowerCase();
    const lines = (await this.tree()).map((l) => l.trim().replace(/^- /, ""));
    const words = want.split(/\W+/).filter((w) => w.length > 2);
    const hits = lines.filter((l) => (!b.role || l.startsWith(`${b.role} `)) &&
      (!words.length || words.some((w) => l.toLowerCase().includes(w)))).slice(0, 5);
    return hits.length ? `. On the page: ${hits.join(" | ")}` : b.role ? `. No ${b.role} with a similar name on the page` : "";
  }

  async act(b) {
    const page = this.page, mobile = !!this.opts.mobile;
    switch (b.cmd) {
      case "goto":
        await page.goto(b.url, { waitUntil: "domcontentloaded", timeout: 20000 });
        return this.settle(300, 6000);
      case "look": return this.settle(100, 1500);
      case "click": { const el = await this.find(b); await (mobile ? el.tap() : el.click()); return this.settle(); }
      case "fill": { const el = await this.find(b); await el.fill(String(b.value ?? "")); return this.settle(); }
      case "select": { const el = await this.find(b); await el.selectOption(b.value); return this.settle(); }
      case "type": await page.keyboard.type(String(b.text ?? ""), { delay: 20 }); return this.settle();
      case "press": await page.keyboard.press(b.key); return this.settle();
      case "hold": {
        const el = await this.find(b);
        await el.hover();
        await page.mouse.down();
        await sleep(Math.min(b.ms ?? 1500, 10000));
        await page.mouse.up();
        return this.settle();
      }
      case "scroll": {
        const vp = page.viewportSize();
        await page.mouse.move(vp.width / 2, vp.height / 2);
        await page.mouse.wheel(0, b.dy ?? 500);
        return this.settle();
      }
      case "reload": await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }); return this.settle(300, 6000);
      case "back": await page.goBack({ waitUntil: "domcontentloaded", timeout: 10000 }); return this.settle(300, 4000);
      case "forward": await page.goForward({ waitUntil: "domcontentloaded", timeout: 10000 }); return this.settle(300, 4000);
      case "wait": await sleep(Math.min(b.ms ?? 1000, 15000)); return this.settle(100, 1500);
      case "switch": {
        if (!validName(b.to)) throw new Error(`switch needs "to": a tab name (letters, digits, - or _). Tabs: ${[...this.tabs.keys()].join(", ")}`);
        if (!this.tabs.has(b.to)) {
          const p = await this.newPage();
          this.tabs.set(b.to, p);
          if (b.url) await p.goto(b.url, { waitUntil: "domcontentloaded", timeout: 20000 });
        }
        this.tab = b.to;
        await this.page.bringToFront();
        return this.settle(b.url ? 300 : 100, 4000);
      }
      case "shot": {
        const name = String(b.name ?? `step-${this.step}`).replace(/[^\w-]/g, "_").slice(0, 80);
        const path = join(this.dir, `${name}.png`);
        await page.screenshot({ path, fullPage: !!b.full });
        return { saved: path };
      }
      case "report": {
        // The persona's final report, saved next to its log so the runner merges files, not chat.
        if (!b.data || typeof b.data !== "object") throw new Error(`report needs "data": the report as a JSON object`);
        const path = join(this.dir, "report.json");
        writeFileSync(path, JSON.stringify(b.data, null, 1));
        return { saved: path };
      }
      default: throw new Error(`Unknown cmd ${JSON.stringify(b.cmd)}. Use ${COMMANDS}`);
    }
  }

  // Run one action and return its compact result. Errors come back as one line plus the state.
  async run(b) {
    const step = ++this.step, t0 = Date.now();
    if (b?.cmd === "quit") {
      appendFileSync(this.log, JSON.stringify({ step, t: new Date(t0).toISOString(), action: b, ok: true }) + "\n");
      await this.close();
      return { step, cmd: "quit", ok: true, bye: true, messages: this.drain() };
    }
    const res = { step, cmd: b?.cmd };
    let extra;
    const policy = this.dialogPolicy;
    if (b?.dialog === "accept") this.dialogPolicy = "accept";
    try {
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error(`each action is an object like {"cmd":"look"}`);
      extra = await this.act(b);
      res.ok = true;
    } catch (e) {
      res.ok = false;
      res.error = oneLine(e);
    } finally {
      this.dialogPolicy = policy;
    }
    if (extra?.saved) res.saved = extra.saved;
    if (b?.expect) res.expected = String(b.expect).slice(0, 300);
    Object.assign(res, await this.state(b?.cmd === "look" || (b?.full === true && b?.cmd !== "shot")));
    res.ms = Date.now() - t0;
    appendFileSync(this.log, JSON.stringify({
      step, t: new Date(t0).toISOString(), tab: this.tab, action: b, ms: res.ms, ok: res.ok, error: res.error,
      url: res.url, changed: res.changed?.length, messages: res.messages,
    }) + "\n");
    await this.picture();
    return res;
  }

  // Run one action or a batch; a batch stops at the first error. Actions of one persona never overlap.
  runAll(actions) {
    const job = this.queue.then(async () => {
      const list = Array.isArray(actions) ? actions : [actions];
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const r = await this.run(list[i]);
        out.push(r);
        if (r.bye) break;
        if (!r.ok) { if (i < list.length - 1) r.notRun = list.length - 1 - i; break; }
      }
      return Array.isArray(actions) ? out : out[0];
    });
    this.queue = job.catch(() => {});
    return job;
  }

  async close() { this.closed = true; await this.ctx?.close().catch(() => {}); }
}

const strip = ({ cmd, expect, surprise, ...rest }) => rest;
