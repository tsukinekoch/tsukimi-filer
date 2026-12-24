// The filter chips under the search box, turned into the engine's
// SearchFilter, and the same test for the folder on screen. Pure, tested
// in ui-tests/search-filter.test.mjs.

export const WHEN = [["today", "今日"], ["week", "今週"], ["month", "今月"]];
export const KINDS = [
  ["cad", "図面", ["dwg", "dxf", "jww", "jwc", "sfc", "p21", "dwf", "dgn"]],
  ["image", "画像", ["png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "tif", "tiff", "svg"]],
  ["doc", "書類", ["pdf", "doc", "docx", "txt", "md", "rtf", "odt"]],
  ["sheet", "表", ["xls", "xlsx", "xlsm", "csv", "ods"]],
  ["video", "動画", ["mp4", "mov", "m4v", "webm", "mkv", "avi", "wmv"]],
];
export const SIZES = [["10m", "10MB以上", 10 * 2 ** 20], ["100m", "100MB以上", 100 * 2 ** 20]];

export const emptyChips = () => ({ when: null, kinds: [], size: null, content: false });

export const chipsActive = (c) => !!c && (!!c.when || c.kinds.length > 0 || !!c.size || c.content);

/** Start of "today" (local midnight), "this week" (7 days) or "this month" (30 days). */
export function since(when, now) {
  if (when === "today") { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
  if (when === "week") return now - 7 * 86400000;
  if (when === "month") return now - 30 * 86400000;
  return null;
}

export function toFilter(c, now) {
  return {
    exts: KINDS.filter(([id]) => c.kinds.includes(id)).flatMap(([, , exts]) => exts),
    modified_after_ms: since(c.when, now),
    min_size: SIZES.find(([id]) => id === c.size)?.[2] ?? null,
    content: !!c.content,
  };
}

/** The same conditions for entries already listed (the folder on screen). Contents are not read here. */
export function passes(e, c, now) {
  const f = toFilter(c, now);
  if ((f.exts.length || f.min_size != null) && e.kind !== "file") return false;
  if (f.exts.length) {
    const dot = e.name.lastIndexOf(".");
    if (dot <= 0 || !f.exts.includes(e.name.slice(dot + 1).toLowerCase())) return false;
  }
  if (f.min_size != null && (e.size ?? 0) < f.min_size) return false;
  if (f.modified_after_ms != null && (e.modified_unix_ms ?? 0) < f.modified_after_ms) return false;
  return true;
}

/** A short name for a saved search: the typed words, then the chips. */
export function describe(query, c) {
  const bits = [];
  if (query.trim()) bits.push(query.trim());
  if (c.when) bits.push(WHEN.find(([id]) => id === c.when)[1]);
  for (const [id, label] of KINDS) if (c.kinds.includes(id)) bits.push(label);
  if (c.size) bits.push(SIZES.find(([id]) => id === c.size)[1]);
  if (c.content) bits.push("中身");
  return bits.join("・") || "検索";
}
