// Injected into every page and frame before the app's own scripts run (context.addInitScript).
// It reports brief messages (toasts, live regions, alerts) to the driver the moment they appear, through the
// __drd_report binding, so a message that comes and goes between two looks is still caught. It also stamps the time
// of the last DOM change, which the driver uses to wait until the page has settled. It only reads the page.
export const OBSERVER = `(() => {
  if (window.__drd_on) return;
  Object.defineProperty(window, "__drd_on", { value: true });
  window.__drd_last = performance.now();
  const SEL = '[role=status],[role=alert],[role=alertdialog],[role=log],[aria-live]:not([aria-live=off]),output,' +
    '[data-sonner-toast],[class*="toast" i],[class*="snackbar" i]';
  const seen = new WeakMap(), pending = new Set();
  let timer = 0;
  const textOf = (el) => (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 300);
  const kindOf = (el) => {
    const r = el.getAttribute("role");
    return r === "alert" || r === "alertdialog" || el.getAttribute("aria-live") === "assertive" ? "alert" : "status";
  };
  const flush = () => {
    timer = 0;
    for (const el of pending) {
      const t = textOf(el);
      if (t === (seen.get(el) || "")) continue;
      seen.set(el, t);
      if (t) try { window.__drd_report(kindOf(el), t); } catch {}
    }
    pending.clear();
  };
  const mark = (el) => { if (el) { pending.add(el); if (!timer) timer = setTimeout(flush, 40); } };
  const regionOf = (node) => {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el && el.closest ? el.closest(SEL) : null;
  };
  // Outermost message elements inside a newly added subtree.
  const regionsIn = (el) => [...el.querySelectorAll(SEL)].filter((d) => {
    const outer = d.parentElement.closest(SEL);
    return !outer || !el.contains(outer);
  });
  new MutationObserver((muts) => {
    window.__drd_last = performance.now();
    for (const m of muts) {
      if (m.type === "attributes") { if (m.target.matches && m.target.matches(SEL)) mark(m.target); continue; }
      if (m.type === "characterData") { mark(regionOf(m.target)); continue; }
      for (const a of m.addedNodes) {
        if (a.nodeType !== 1) { mark(regionOf(a)); continue; }
        if (a.matches(SEL)) { mark(a); continue; }
        const inner = regionsIn(a);
        if (inner.length) inner.forEach(mark); else mark(regionOf(a));
      }
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["role", "aria-live", "hidden", "open", "disabled", "aria-hidden", "aria-expanded",
      "aria-checked", "aria-selected", "aria-pressed", "aria-disabled", "class"] });
})();`;
