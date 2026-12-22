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

/** Inside a zip archive (not the archive itself). Read only there. */
export const inZip = (p) => /\.zip[\\/]/i.test(p);
/** A folder shown from inside a zip (or the zip itself): nothing can be put there. */
export const readOnlyDir = (p) => inZip(p) || /\.zip$/i.test(p);
export const isZip = (e) => e.kind === "file" && /\.zip$/i.test(e.name);

/** Windows' usual limit: paths this long or longer cannot be opened in Explorer, Office and many other apps. */
export const MAX_PATH = 260;
export const tooLong = (p) => p.includes("\\") && !p.startsWith("\\\\?\\") && p.length >= MAX_PATH;

/**
 * The steps of a path for the address bar, each with the full path it
 * stands for: "C:\a\b" -> C:\, a, b; "\\srv\share\a" -> \\srv\share, a;
 * "/a/b" -> /, a, b.
 */
export function segments(path) {
  const unc = /^\\\\[^\\]+\\[^\\]+\\?/.exec(path);
  const drive = /^[A-Za-z]:\\?/.exec(path);
  let rootLen, root, sep;
  if (unc) { root = unc[0].replace(/\\$/, ""); rootLen = unc[0].length; sep = "\\"; }
  else if (drive) { root = drive[0][0].toUpperCase() + ":\\"; rootLen = drive[0].length; sep = "\\"; }
  else if (path.startsWith("/")) { root = "/"; rootLen = 1; sep = "/"; }
  else return [{ name: path, path }];
  const out = [{ name: unc ? root : root.replace(/\\$/, ""), path: root }];
  let acc = root;
  for (const part of path.slice(rootLen).split(sep).filter(Boolean)) {
    acc = acc.endsWith(sep) ? acc + part : acc + sep + part;
    out.push({ name: part, path: acc });
  }
  return out;
}
