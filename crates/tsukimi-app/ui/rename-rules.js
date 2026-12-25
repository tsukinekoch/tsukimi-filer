// Batch rename rules. Pure functions only (no DOM, no backend) so they can
// be unit-tested with plain Node: `node --test ui/rename-rules.test.mjs`.

export const DEFAULT_RULE = {
  template: "{name}.{ext}",
  find: "",
  replace: "",
  regex: false,
  caseSensitive: false,
  start: 1,
  step: 1,
  pad: 0, // 0 = as many digits as the largest number needs
  caseMode: "none", // none | lower | upper
  extMode: "keep", // keep | lower | upper
};

const INVALID = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function splitName(name, kind) {
  if (kind === "dir") return { stem: name, ext: "" };
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: "" };
}

const two = (n) => String(n).padStart(2, "0");
function dateParts(ms) {
  const d = new Date(ms ?? 0);
  return {
    date: `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}`,
    time: `${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`,
  };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Problem with a single name, or null. */
export function nameProblem(name) {
  if (!name) return "空の名前";
  if (name === "." || name === "..") return "使えない名前";
  if (INVALID.test(name)) return '使えない文字（\\ / : * ? " < > |）';
  if (/[. ]$/.test(name)) return "末尾が . か空白";
  if (RESERVED.test(name)) return "Windowsの予約名";
  return null;
}

/**
 * items: [{ name, kind, modified_unix_ms, parent }] in the order the person
 * sees them. Returns [{ from, to, problem }] where `problem` is null when the
 * new name is fine.
 */
export function applyRule(rule, items, existingNames = []) {
  const r = { ...DEFAULT_RULE, ...rule };
  const last = r.start + r.step * Math.max(0, items.length - 1);
  const width = r.pad > 0 ? r.pad : String(Math.max(Math.abs(r.start), Math.abs(last))).length;

  let finder = null;
  let findError = null;
  if (r.find) {
    try {
      finder = new RegExp(r.regex ? r.find : escapeRegExp(r.find), r.caseSensitive ? "g" : "gi");
    } catch (e) {
      findError = "正規表現が正しくない: " + e.message;
    }
  }

  const out = items.map((item, i) => {
    let { stem, ext } = splitName(item.name, item.kind);
    if (finder) stem = stem.replace(finder, r.replace);
    if (r.caseMode === "lower") stem = stem.toLowerCase();
    if (r.caseMode === "upper") stem = stem.toUpperCase();
    if (r.extMode === "lower") ext = ext.toLowerCase();
    if (r.extMode === "upper") ext = ext.toUpperCase();
    const n = r.start + r.step * i;
    const { date, time } = dateParts(item.modified_unix_ms);
    // {ext} has no dot ("jpg"); ".{ext}" with no extension leaves no dot.
    const bare = ext.replace(/^\./, "");
    const tmpl = bare ? r.template : r.template.replace(/\.\{ext\}/g, "");
    const to = tmpl.replace(/\{(name|ext|n|date|time|parent|orig)(?::(\d+))?\}/g, (_, key, arg) => {
      switch (key) {
        case "name": return stem;
        case "ext": return bare;
        case "n": return String(n).padStart(arg ? +arg : width, "0");
        case "date": return date;
        case "time": return time;
        case "parent": return item.parent ?? "";
        case "orig": return item.name;
      }
      return "";
    });
    return { from: item.name, to, problem: findError ?? nameProblem(to) };
  });

  // Windows names are case-insensitive: two results that differ only in
  // case collide, and so does a result that hits a file outside the batch.
  const sources = new Set(items.map((i) => i.name.toLowerCase()));
  const others = new Set(existingNames.map((n) => n.toLowerCase()).filter((n) => !sources.has(n)));
  const seen = new Map();
  for (const row of out) {
    const key = row.to.toLowerCase();
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const row of out) {
    if (row.problem) continue;
    const key = row.to.toLowerCase();
    if (seen.get(key) > 1) row.problem = "名前が重なる";
    else if (others.has(key)) row.problem = "同じ名前のファイルがもうある";
  }
  return out;
}

/** Rules saved before {ext} lost its dot: "{name}{ext}" -> "{name}.{ext}". */
export function migrateExt(template) {
  return typeof template === "string" ? template.replace(/(^|[^.])\{ext\}/g, "$1.{ext}") : template;
}
