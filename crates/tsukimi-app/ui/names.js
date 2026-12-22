// Pure helpers for paste and drop, testable without a window
// (see ui-tests/names.test.mjs).

/**
 * A name not in `taken` (a Map or Set of lower-case names), which it then
 * joins. With a suffix: "name - コピー.ext", "name - コピー (2).ext", …
 * Without: "name (2).ext", "name (3).ext", … (the plain name is taken).
 */
export function freeName(name, taken, suffix = "") {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = suffix ? 1 : 2; ; n++) {
    const candidate = stem + suffix + (n > 1 ? ` (${n})` : "") + ext;
    const key = candidate.toLowerCase();
    if (!taken.has(key)) {
      if (taken.set) taken.set(key, true); else taken.add(key);
      return candidate;
    }
  }
}

/** The drive ("C:") or share ("\\server\share") a path is on. */
export function rootOf(p) {
  const unc = /^\\\\[^\\]+\\[^\\]+/.exec(p);
  if (unc) return unc[0].toLowerCase();
  const drive = /^[A-Za-z]:/.exec(p);
  return drive ? drive[0].toUpperCase() : "/";
}

/** True when `dir` is `p` itself or somewhere inside it. */
export function isInside(dir, p) {
  if (dir === p) return true;
  const sep = p.includes("\\") ? "\\" : "/";
  const base = p.endsWith(sep) ? p : p + sep;
  return dir.toLowerCase().startsWith(base.toLowerCase());
}
