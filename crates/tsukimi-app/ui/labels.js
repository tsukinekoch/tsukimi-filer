// Color labels on files and folders. They live in Tsukimi's settings, not
// in the file, so they follow a file only when Tsukimi moves or renames
// it; a file moved in Explorer loses its color.

import { el, settings, saveSettings } from "./common.js";

export const LABELS = [
  { id: "red", color: "#e5484d", title: "赤" },
  { id: "orange", color: "#f08c2e", title: "橙" },
  { id: "yellow", color: "#e2b714", title: "黄" },
  { id: "green", color: "#30a46c", title: "緑" },
  { id: "blue", color: "#3e8ee8", title: "青" },
  { id: "purple", color: "#8e4ec6", title: "紫" },
];
const COLOR = Object.fromEntries(LABELS.map((l) => [l.id, l.color]));

export const labelKey = (p) => (p.includes("\\") ? p.toLowerCase() : p);
export const labelOf = (path) => settings.labels?.[labelKey(path)] ?? null;
export const labelColor = (path) => COLOR[labelOf(path)] ?? null;

export function setLabel(paths, id) {
  const next = { ...(settings.labels ?? {}) };
  for (const p of paths) {
    if (id) next[labelKey(p)] = id;
    else delete next[labelKey(p)];
  }
  settings.labels = next;
  saveSettings();
}

/**
 * Move labels along with files Tsukimi moved or renamed: the item itself
 * and anything labelled inside a moved folder. Pure on `labels`.
 */
export function movedLabels(labels, pairs) {
  let out = labels;
  for (const [from, to] of pairs) {
    const f = labelKey(from);
    const sep = from.includes("\\") ? "\\" : "/";
    for (const [k, v] of Object.entries(out)) {
      if (k === f || k.startsWith(f + sep)) {
        if (out === labels) out = { ...labels };
        delete out[k];
        out[labelKey(to) + k.slice(f.length)] = v;
      }
    }
  }
  return out;
}

export function followMoves(pairs) {
  const next = movedLabels(settings.labels ?? {}, pairs);
  if (next !== settings.labels) { settings.labels = next; saveSettings(); }
}

/** The color mark drawn on an item, or null. */
export function labelMark(path) {
  const c = labelColor(path);
  return c ? el("span", { class: "label-mark", style: `--c:${c}` }) : null;
}

/** Menu row of swatches for the given paths. */
export function labelSwatches(paths, after = () => {}) {
  const current = paths.length === 1 ? labelOf(paths[0]) : null;
  return {
    swatches: [
      ...LABELS.map((l) => ({ color: l.color, title: l.title, on: current === l.id, action: () => { setLabel(paths, l.id); after(); } })),
      { color: null, title: "色を外す", on: false, action: () => { setLabel(paths, null); after(); } },
    ],
  };
}
