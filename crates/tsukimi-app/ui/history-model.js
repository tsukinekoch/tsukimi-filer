// Turning journal entries into lines for the history panel. Pure, tested
// in ui-tests/history.test.mjs.

const base = (p) => String(p).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(p);
const dirOf = (p) => { const s = String(p).replace(/[\\/]+$/, ""); const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/")); return i > 0 ? s.slice(0, i) : null; };

/**
 * What one change did: { kind, names, count, where }. `where` is the
 * folder to open to see the result.
 */
export function describe(op) {
  switch (op.type) {
    case "mkdir": return { kind: "mkdir", names: [base(op.path)], count: 1, where: dirOf(op.path) };
    case "move": {
      const renamed = dirOf(op.from) === dirOf(op.to);
      return { kind: renamed ? "rename" : "move", names: [base(op.to)], count: 1, where: dirOf(op.to), from: renamed ? base(op.from) : null };
    }
    case "copy": return { kind: "copy", names: [base(op.to)], count: 1, where: dirOf(op.to) };
    case "trash": return { kind: "trash", names: [base(op.path)], count: 1, where: dirOf(op.path) };
    case "rename_batch": return { kind: "rename", names: op.pairs.map((p) => base(p.to)), count: op.pairs.length, where: dirOf(op.pairs[0]?.to ?? ""), from: op.pairs.length === 1 ? base(op.pairs[0].from) : null };
    case "batch": {
      // A paste replaces some files (trash steps) on the way: name it by what it brought.
      const main = op.steps.filter((s) => s.type !== "trash");
      const steps = main.length ? main : op.steps;
      const kinds = new Set(steps.map((s) => s.type));
      if (kinds.size === 1 && kinds.has("mkdir")) {
        // A folder made from a template: the first step is the folder itself.
        return { kind: "mkdir", names: [base(steps[0].path)], count: 1, where: dirOf(steps[0].path), inner: steps.length - 1 };
      }
      const parts = steps.map(describe);
      const kind = kinds.size === 1 ? parts[0].kind : "mixed";
      return { kind, names: parts.flatMap((p) => p.names), count: parts.length, where: parts[0]?.where ?? null, replaced: op.steps.length - main.length };
    }
    default: return { kind: "other", names: [], count: 0, where: null };
  }
}

/** Newest first, with entries that were taken back marked, and the undo records themselves left out. */
export function timeline(entries) {
  const undone = new Set(entries.filter((e) => e.op.type === "undo").map((e) => e.op.target));
  return entries
    .filter((e) => e.op.type !== "undo")
    .map((e) => ({ id: e.id, at: e.at_unix_ms, agent: e.actor.type === "agent" ? e.actor.name : null, d: describe(e.op), undone: undone.has(e.id) }))
    .reverse();
}

export function relTime(ms, now) {
  const s = Math.round((now - ms) / 1000);
  if (s < 45) return "たった今";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}分前`;
  const d = new Date(ms), n = new Date(now);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === n.toDateString()) return hm;
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨日 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** "平面図.dwg" / "平面図.dwg ほか 3 個". */
export function namesText(d) {
  if (!d.names.length) return "";
  return d.count > 1 ? `${d.names[0]} ほか ${d.count - 1} 個` : d.names[0];
}
