// Line diff of two accessibility trees (the YAML that Playwright's ariaSnapshot returns).

// Drop link targets: a person sees the link text, not where it points, and they are a large share of the tree.
export const clean = (tree) => {
  const lines = tree.split("\n").filter((l) => l.trim() && !/^\s*- \/url:/.test(l));
  const indent = (l) => l.search(/\S/);
  // A line left with a trailing ":" and no children (its only child was the /url) loses the colon.
  return lines.map((l, i) => (l.endsWith(":") && !(indent(lines[i + 1] ?? "") > indent(l)) ? l.slice(0, -1) : l));
};

// "role "name"" of a line, used to pair a removed and an added line into one change (a toggled checkbox, a filled field).
const keyOf = (line) => {
  const m = line.trim().match(/^- ([\w-]+) "((?:[^"\\]|\\.)*)"/);
  return m ? `${m[1]} "${m[2]}"` : null;
};
const show = (line) => line.trim().replace(/^- /, "");

// Returns ["+ line", "- line", "~ new (was: old)"] in page order, or null when the trees are too big to compare.
export function diffTrees(before, after) {
  let s = 0;
  while (s < before.length && s < after.length && before[s] === after[s]) s++;
  let ea = before.length, eb = after.length;
  while (ea > s && eb > s && before[ea - 1] === after[eb - 1]) { ea--; eb--; }
  const A = before.slice(s, ea), B = after.slice(s, eb);
  const n = A.length, m = B.length;
  if (n * m > 4e6) return null;

  // Longest common subsequence, walked from the front so the output follows page order.
  const w = m + 1, T = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      T[i * w + j] = A[i] === B[j] ? T[(i + 1) * w + j + 1] + 1 : Math.max(T[(i + 1) * w + j], T[i * w + j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { i++; j++; }
    else if (T[(i + 1) * w + j] >= T[i * w + j + 1]) ops.push({ op: "-", line: A[i++] });
    else ops.push({ op: "+", line: B[j++] });
  }
  while (i < n) ops.push({ op: "-", line: A[i++] });
  while (j < m) ops.push({ op: "+", line: B[j++] });

  // Pair a removed line with an added line of the same role and name.
  for (const r of ops) {
    const k = r.op === "-" && keyOf(r.line);
    if (!k) continue;
    const a = ops.find((o) => o.op === "+" && !o.was && keyOf(o.line) === k);
    if (a) { a.was = r.line; r.op = null; }
  }
  return ops.filter((o) => o.op).map((o) =>
    o.was ? `~ ${show(o.line)}  (was: ${show(o.was)})` : `${o.op} ${show(o.line)}`);
}
