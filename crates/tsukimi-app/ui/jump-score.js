// Ranking for Ctrl+P (jump to a folder visited before). Pure functions,
// tested in ui-tests/jump.test.mjs.
//
// A folder ranks by how often and how recently it was opened ("frecency"),
// and by how well its name matches what was typed: every typed word must
// appear somewhere in the path; a match in the folder's own name counts
// more, and the start of the name most.

const DAY = 86400000;

export function recency(ageMs) {
  if (ageMs < DAY / 6) return 6;
  if (ageMs < DAY) return 4;
  if (ageMs < 7 * DAY) return 2;
  if (ageMs < 30 * DAY) return 1;
  return 0.4;
}

export const frecency = (v, now) => (v.n || 0.5) * recency(now - (v.at ?? 0));

const nameOf = (p) => {
  const s = p.replace(/[\\/]+$/, "");
  return s.slice(Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/")) + 1) || s;
};

/** Score a path for a query, or -1 when it does not match. */
export function matchScore(path, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const full = path.toLowerCase();
  const name = nameOf(path).toLowerCase();
  let score = 0;
  for (const w of words) {
    if (!full.includes(w)) return -1;
    if (name.startsWith(w)) score += 3;
    else if (name.includes(w)) score += 2;
    else score += 0.5;
  }
  if (name === words.join(" ")) score += 3;
  return score;
}

/**
 * The best `limit` folders for `query`. `visits` maps a key to
 * { p: path, n: visits, at: last visit ms }.
 */
export function rank(visits, query, now, limit = 12) {
  const out = [];
  for (const v of Object.values(visits)) {
    const m = matchScore(v.p, query);
    if (m < 0) continue;
    out.push({ path: v.p, score: (1 + m) * (1 + Math.log2(1 + frecency(v, now))) });
  }
  out.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  return out.slice(0, limit);
}

/** Where the typed words sit in the folder name, for highlighting: [start, end] pairs, merged. */
export function highlights(name, query) {
  const lower = name.toLowerCase();
  const spans = [];
  for (const w of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const i = lower.indexOf(w);
    if (i >= 0) spans.push([i, i + w.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const s of spans) {
    const last = merged.at(-1);
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([...s]);
  }
  return merged;
}

/** Keep the visit list from growing forever: drop the weakest beyond `max`. */
export function trimVisits(visits, now, max) {
  const keys = Object.keys(visits);
  if (keys.length <= max) return visits;
  keys.sort((a, b) => frecency(visits[b], now) - frecency(visits[a], now));
  const out = {};
  for (const k of keys.slice(0, max)) out[k] = visits[k];
  return out;
}
