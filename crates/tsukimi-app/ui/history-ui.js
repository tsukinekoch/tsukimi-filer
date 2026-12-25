// History (undo / redo of any past change) and the contents of Tsukimi's
// trash, each in a dialog of its own.

import { $, el, invoke, toast, fmtSize, settings, saveSettings } from "./common.js";
import { isDenied, retryElevated } from "./elevate.js";
import { uiIcon } from "./icons.js";

const base = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? String(p);
const dirOf = (p) => { const s = String(p); const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/")); return i > 0 ? s.slice(0, i) : s; };
const when = (ms) => new Date(ms).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const many = (items, f) => (items.length === 1 ? `「${f(items[0])}」` : `${items.length} 個`);

/** One line in words for a journal op. */
export function describe(op) {
  switch (op.type) {
    case "mkdir": return `フォルダ「${base(op.path)}」を作成`;
    case "move": return dirOf(op.from) === dirOf(op.to) ? `「${base(op.from)}」→「${base(op.to)}」に名前を変更` : `「${base(op.from)}」を「${base(dirOf(op.to))}」へ移動`;
    case "copy": return `「${base(op.from)}」を「${base(dirOf(op.to))}」へコピー`;
    case "trash": return `「${base(op.path)}」をゴミ箱へ`;
    case "rename_batch": return `${op.pairs.length} 個の名前を一括変更`;
    case "transfer": return `${many(op.items, (x) => base(x.from))}を「${base(dirOf(op.items[0]?.to ?? ""))}」へ${op.mode === "copy" ? "コピー" : "移動"}`;
    case "create": return op.how === "extract" ? `「${base(op.path)}」に展開` : op.how === "compress" ? `「${base(op.path)}」に圧縮` : `「${base(op.path)}」を作成`;
    case "restore": return `「${base(op.path)}」をゴミ箱から戻した`;
    case "delete": return `${many(op.paths, base)}を完全に削除`;
    case "recycle": return `${many(op.paths, base)}を Windows のごみ箱へ`;
    case "undo": return "元に戻す";
    case "redo": return "やり直し：" + describe(op.op);
    default: return op.type;
  }
}

const isAgent = (a) => a?.type === "agent" || !!a?.agent;
const agentName = (a) => a?.name ?? a?.agent?.name ?? "AI";
const whoText = (a) => (isAgent(a) ? `AI（${agentName(a)}）` : "自分");

function dialog(id, title, cls = "") {
  let d = $(id);
  if (!d) {
    d = el("dialog", { id, class: "list-dialog" + (cls ? " " + cls : "") });
    document.body.append(d);
  }
  const body = el("div", { class: "ld-body" });
  const tools = el("div", { class: "ld-tools" });
  d.replaceChildren(
    el("div", { class: "ld-head" }, el("h2", {}, title), tools,
      el("button", { class: "ld-close", title: "閉じる (Esc)", onclick: () => d.close() }, uiIcon("close"))),
    body);
  return { d, body, tools };
}

// ---------- history ----------

/** The op that was actually done: a redo stands for the op it made again. */
const baseOp = (op) => (op.type === "redo" ? baseOp(op.op) : op);

const isRename = (op) => op.type === "move" && dirOf(op.from) === dirOf(op.to);

function opIcon(op) {
  switch (op.type) {
    case "trash": return "trash";
    case "delete": case "recycle": return "erase";
    case "restore": return "restore";
    case "copy": return "copy";
    case "transfer": return op.mode === "copy" ? "copy" : "move";
    case "move": return isRename(op) ? "rename" : "move";
    case "rename_batch": return "rename";
    default: return "newitem";
  }
}

/** What pressing the row's button does, in words, while the change stands. */
function undoVerb(op) {
  switch (op.type) {
    case "trash": return "ゴミ箱から戻す";
    case "move": return isRename(op) ? "元の名前に戻す" : "元の場所へ戻す";
    case "rename_batch": return "元の名前に戻す";
    case "copy": return "コピーした物をゴミ箱へ";
    case "transfer": return op.mode === "copy" ? "コピーした物をゴミ箱へ" : "元の場所へ戻す";
    case "mkdir": return "作ったフォルダを消す";
    case "create": return "作った物をゴミ箱へ";
    case "restore": return "もう一度ゴミ箱へ";
    default: return null;
  }
}

/** Each item the op touched: where it was and where it went. */
function itemsOf(op) {
  const TRASH = "Tsukimi のゴミ箱";
  switch (op.type) {
    case "mkdir": case "create": return [{ name: base(op.path), to: op.path }];
    case "move": case "copy": return [{ name: base(op.from), from: op.from, to: op.to }];
    case "trash": return [{ name: base(op.path), from: op.path, to: TRASH }];
    case "restore": return [{ name: base(op.path), from: TRASH, to: op.path }];
    case "rename_batch": return op.pairs.map((x) => ({ name: base(x.from), from: x.from, to: x.to }));
    case "transfer": return op.items.map((x) => ({ name: base(x.from), from: x.from, to: x.to }));
    case "delete": case "recycle": return op.paths.map((x) => ({ name: base(x), from: x }));
    default: return [];
  }
}

/**
 * One row per change: a change, its undos and its redos are one story.
 * `list` is newest first and includes the undo entries.
 */
export function chainsOf(list) {
  const byId = new Map(list.map((x) => [x.id, x]));
  const rootOf = (e) => {
    let cur = e;
    for (let i = 0; cur && i < 200; i++) {
      if (cur.op.type === "undo") cur = byId.get(cur.op.target);
      else if (cur.op.type === "redo") { const u = byId.get(cur.op.undo); const t = u && byId.get(u.op.target); if (!t) break; cur = t; }
      else break;
    }
    return cur ?? e;
  };
  const redone = new Set(list.filter((x) => x.op.type === "redo").map((x) => x.op.undo));
  const chains = new Map();
  for (const e of [...list].reverse()) {
    const root = rootOf(e);
    let c = chains.get(root.id);
    if (!c) chains.set(root.id, (c = { id: root.id, root, events: [] }));
    c.events.push(e);
  }
  const out = [];
  for (const c of chains.values()) {
    const acts = c.events.filter((x) => x.op.type !== "undo");
    if (!acts.length) continue; // only an undo whose change scrolled out of the list
    c.last = acts[acts.length - 1];
    c.op = baseOp(c.last.op);
    c.undone = !!c.last.undone;
    c.redoFrom = c.undone ? [...c.events].reverse().find((x) => x.op.type === "undo" && !redone.has(x.id)) ?? null : null;
    c.at = c.events[c.events.length - 1].at_unix_ms;
    c.actor = c.root.actor;
    out.push(c);
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * The description with each 「name」 shrinking on its own, cut in the middle
 * of the name so the extension stays visible; the words around it stay whole.
 */
function whatEl(text) {
  const out = el("span", { class: "h-what", title: text });
  const parts = text.split(/(「[^」]*」)/);
  for (const p of parts) {
    if (!p) continue;
    if (!p.startsWith("「")) { out.append(el("span", { class: "h-w" }, p)); continue; }
    const name = p.slice(1, -1);
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    out.append(el("span", { class: "h-w" }, "「"), el("span", { class: "h-n" }, el("span", { class: "h-stem" }, stem), ext ? el("span", { class: "h-ext" }, ext) : null), el("span", { class: "h-w" }, "」"));
  }
  return out;
}

const dayKey = (ms) => new Date(ms).toDateString();
function dayLabel(ms) {
  const d = new Date(ms), now = new Date();
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return "今日";
  if (d.toDateString() === y.toDateString()) return "昨日";
  return d.toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" });
}
// Paths are cut on the left (right-to-left box); marks keep the slashes in place.
const ltr = (p) => "\u200E" + p + "\u200E";
const hhmm = (ms) => new Date(ms).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

/**
 * Why the button would fail right now, checked before it is pressed.
 * Returns null when it should work.
 */
async function blocker(c) {
  const op = c.op;
  if (op.type === "delete") return "完全に削除したので戻せない";
  if (op.type === "recycle") return "Windows のごみ箱から戻せる";
  // [path, must it be there?, what to say when it is not as needed]
  const checks = [];
  const moves = op.type === "move" || op.type === "rename_batch" || (op.type === "transfer" && op.mode === "move");
  const inTrash = (p) => !p || p.startsWith("Tsukimi");
  for (const it of itemsOf(op)) {
    // Where it is now, and where pressing the button would put it.
    const [now, next] = c.undone ? [it.from, it.to] : [it.to, it.from];
    if (!c.undone && (op.type === "trash")) { checks.push([it.from, false, `元の場所に同じ名前「${it.name}」がある`]); continue; }
    if (!inTrash(now)) checks.push([now, true, `「${base(now)}」がもう無い`]);
    if (moves && !inTrash(next)) checks.push([next, false, `${c.undone ? "行き先" : "元の場所"}に同じ名前「${base(next)}」がある`]);
  }
  if (!checks.length) return null;
  let ex;
  try { ex = await invoke("paths_exist", { paths: checks.map((x) => x[0]) }); } catch { return null; }
  const bad = checks.findIndex((x, i) => ex[i] !== x[1]);
  return bad < 0 ? null : checks[bad][2];
}

const KINDS = [["move", "移動"], ["copy", "コピー"], ["rename", "名前の変更"], ["trash", "ゴミ箱"], ["create", "作成"], ["archive", "圧縮・展開"], ["delete", "削除"]];
const ARCHIVE_EXTS = ["zip", "7z", "rar", "tar", "gz", "tgz"];
// Entries from before "how" was recorded: a new archive file was a compress.
const isArchiveOp = (op) => op.type === "create" && (!!op.how || ARCHIVE_EXTS.includes(String(op.path).split(".").pop().toLowerCase()));
function kindOf(op) {
  switch (op.type) {
    case "move": return isRename(op) ? "rename" : "move";
    case "rename_batch": return "rename";
    case "copy": return "copy";
    case "transfer": return op.mode === "copy" ? "copy" : "move";
    case "trash": case "restore": return "trash";
    case "delete": case "recycle": return "delete";
    default: return isArchiveOp(op) ? "archive" : "create";
  }
}
const PERIODS = [["today", "今日"], ["yesterday", "昨日"], ["7", "7日以内"], ["30", "30日以内"]];
function periodRange(p) {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const day = 86400000;
  switch (p.kind) {
    case "today": return [start.getTime(), Infinity];
    case "yesterday": return [start.getTime() - day, start.getTime()];
    case "7": return [start.getTime() - 6 * day, Infinity];
    case "30": return [start.getTime() - 29 * day, Infinity];
    default: return [p.from ? new Date(p.from + "T00:00").getTime() : 0, p.to ? new Date(p.to + "T00:00").getTime() + day : Infinity];
  }
}
const whoKey = (a) => (isAgent(a) ? "ai:" + agentName(a) : "me");
const norm = (p) => String(p).replaceAll("\\", "/").toLowerCase();

/** Filters, all applied together. Nothing is set when the screen opens. */
function emptyFilter() { return { q: "", period: null, kinds: new Set(), who: new Set(), state: null, folder: null }; }

function matches(c, f) {
  if (f.kinds.size && !f.kinds.has(kindOf(c.op))) return false;
  if (f.who.size && !f.who.has(whoKey(c.actor))) return false;
  if (f.state && (f.state === "undone") !== c.undone) return false;
  if (f.period) { const [a, b] = periodRange(f.period); if (!c.events.some((e) => e.at_unix_ms >= a && e.at_unix_ms < b)) return false; }
  if (f.q || f.folder) {
    const paths = itemsOf(c.op).flatMap((x) => [x.from, x.to]).filter((p) => p && !p.startsWith("Tsukimi")).map(norm);
    if (f.folder) { const dir = norm(f.folder).replace(/\/$/, "") + "/"; if (!paths.some((p) => p.startsWith(dir) || p + "/" === dir)) return false; }
    if (f.q) { const q = f.q.toLowerCase(); if (!paths.some((p) => p.includes(q)) && !describe(c.op).toLowerCase().includes(q)) return false; }
  }
  return true;
}

export async function openHistory({ onChange, navigate, folder = null, pick = null }) {
  const { d, body, tools } = dialog("history", "履歴", "history");
  let list = [], picked = pick, chains = [], shownMax = 300;
  const f = emptyFilter();
  f.folder = folder;
  const run = async (c) => {
    try {
      if (c.undone) { await invoke("redo_entry", { id: c.redoFrom.id }); toast("もう一度行った"); }
      else { await invoke("undo_entry", { id: c.last.id }); toast("元に戻した"); }
    } catch (e) { toast((c.undone ? "やり直せなかった: " : "戻せなかった: ") + e); }
    onChange(); refresh(); trashChanged();
  };
  const actionOf = (c) => {
    if (c.undone) return c.redoFrom ? "もう一度行う" : null;
    return undoVerb(c.op);
  };
  const open = (p) => { if (!p || p.startsWith("Tsukimi")) return; d.close(); navigate(dirOf(p)); };

  const detail = (c) => {
    const pane = el("div", { class: "hd" });
    const items = itemsOf(c.op);
    const size = el("span", {}, "…");
    const action = actionOf(c);
    const btn = action ? el("button", { class: "primary", disabled: true, onclick: () => run(c) }, action) : null;
    const why = el("div", { class: "hd-why" });
    pane.append(...[
      el("div", { class: "hd-title" }, uiIcon(opIcon(c.op)), el("span", {}, describe(c.op))),
      el("div", { class: "hd-state" + (c.undone ? " undone" : "") }, c.undone ? "戻し済み" : "実行済み"),
      el("dl", { class: "hd-facts" },
        el("dt", {}, "日時"), el("dd", {}, when(c.root.at_unix_ms)),
        el("dt", {}, "操作"), el("dd", {}, whoText(c.actor)),
        el("dt", {}, "個数"), el("dd", {}, `${items.length} 個`),
        el("dt", {}, "大きさ"), el("dd", {}, size)),
      el("div", { class: "hd-items" }, ...items.slice(0, 200).map((it) => el("div", { class: "hd-item" },
        el("div", { class: "hd-name" }, it.name),
        it.from ? el("div", { class: "hd-path" }, el("span", { class: "hd-k" }, "元"), el("span", { class: "hd-p", title: it.from }, ltr(it.from)),
          it.from.startsWith("Tsukimi") ? null : el("button", { class: "hd-open", title: "この場所を開く", onclick: () => open(it.from) }, uiIcon("open"))) : null,
        it.to ? el("div", { class: "hd-path" }, el("span", { class: "hd-k" }, "先"), el("span", { class: "hd-p", title: it.to }, ltr(it.to)),
          it.to.startsWith("Tsukimi") ? null : el("button", { class: "hd-open", title: "この場所を開く", onclick: () => open(it.to) }, uiIcon("open"))) : null)),
        items.length > 200 ? el("div", { class: "hd-more" }, `ほか ${items.length - 200} 個`) : null),
      c.events.length > 1 ? el("div", { class: "hd-log" }, ...c.events.map((e) => el("div", {},
        el("span", { class: "hd-t" }, when(e.at_unix_ms)),
        e.op.type === "undo" ? "戻した" : e.op.type === "redo" ? "もう一度行った" : "行った",
        isAgent(e.actor) ? `（${whoText(e.actor)}）` : ""))) : null,
      el("div", { class: "hd-act" }, why, btn)].filter(Boolean));
    // Size of what is there now, and whether the button can work.
    const now = items.map((it) => (c.undone ? it.from : it.to)).filter((p) => p && !p.startsWith("Tsukimi"));
    Promise.all(now.slice(0, 50).map((p) => invoke("folder_size", { path: p }).catch(() => null))).then((r) => {
      const got = r.filter(Boolean);
      size.textContent = got.length ? fmtSize(got.reduce((n, x) => n + x.bytes, 0)) + (now.length > 50 ? " 以上" : "") : "—";
    });
    blocker(c).then((reason) => {
      why.replaceChildren(...(reason ? [uiIcon("erase"), el("span", {}, reason)] : []));
      if (btn) btn.disabled = !!reason;
    });
    return pane;
  };

  const render = () => {
    const shownAll = chains.filter((c) => matches(c, f));
    const shown = shownAll.slice(0, shownMax);
    if (picked && !shown.some((c) => c.id === picked)) picked = null;
    const rows = [];
    let day = null;
    for (const c of shown) {
      if (dayKey(c.at) !== day) { day = dayKey(c.at); rows.push(el("div", { class: "h-day" }, dayLabel(c.at))); }
      const action = actionOf(c);
      const row = el("div", { class: "h-row" + (c.undone ? " undone" : "") + (picked === c.id ? " picked" : ""), onclick: () => { picked = c.id; render(); } },
        el("span", { class: "h-icon" }, uiIcon(opIcon(c.op))),
        whatEl(describe(c.op)),
        el("span", { class: "h-who", title: whoText(c.actor) }, isAgent(c.actor)
          ? el("span", { class: "h-ai" }, uiIcon("agent"), el("span", { class: "h-ai-name" }, agentName(c.actor)))
          : el("span", { class: "h-me" }, "自分")),
        el("span", { class: "h-state" }, c.undone ? "戻し済み" : ""),
        el("span", { class: "h-time" }, hhmm(c.at)),
        action ? el("button", { class: "h-btn", onclick: async (ev) => {
          ev.stopPropagation();
          // Say why before trying, rather than failing half way.
          const reason = await blocker(c);
          if (reason) { picked = c.id; render(); toast(reason); return; }
          run(c);
        } }, action) : el("span", { class: "h-btn-space" }));
      rows.push(row);
    }
    if (shownAll.length > shown.length) rows.push(el("button", { class: "h-more", onclick: () => { shownMax += 300; render(); } }, `さらに表示（残り ${shownAll.length - shown.length} 件）`));
    const filtered = activeChips().length > 0;
    const empty = filtered
      ? el("div", { class: "ld-empty" }, el("p", {}, "条件に合う操作がない"), el("button", { onclick: () => { Object.assign(f, emptyFilter()); render(); } }, "条件をすべて外す"))
      : el("p", { class: "ld-empty" }, "まだ何もしていない");
    const listEl = el("div", { class: "h-list" }, ...(rows.length ? rows : [empty]));
    const c = shown.find((x) => x.id === picked);
    const chips = activeChips();
    body.replaceChildren(...[
      chips.length ? el("div", { class: "h-chips" }, ...chips.map(([label, off]) => el("span", { class: "h-chip" }, label,
        el("button", { title: "外す", onclick: () => { off(); render(); } }, uiIcon("close")))),
        chips.length > 1 ? el("button", { class: "h-clear", onclick: () => { Object.assign(f, emptyFilter()); render(); } }, "すべて外す") : null) : null,
      el("div", { class: "h-split" + (c ? " with-detail" : "") }, listEl, c ? detail(c) : null)].filter(Boolean));
    if (!tools.firstChild) {
      const q = el("input", { class: "h-q", type: "search", placeholder: "ファイル名・場所で探す", spellcheck: "false" });
      q.oninput = () => { f.q = q.value.trim(); render(); };
      tools.replaceChildren(q, el("button", { class: "h-filter-btn", onclick: (ev) => filterPanel(ev.currentTarget) }, uiIcon("filter"), "絞り込み"));
    }
    tools.querySelector(".h-q").value = f.q;
    tools.querySelector(".h-filter-btn").classList.toggle("on", chips.some((x) => x[2] !== "q"));
  };
  /** The conditions in force, as [label, remove, kind]. */
  const activeChips = () => {
    const out = [];
    if (f.q) out.push([`「${f.q}」`, () => { f.q = ""; }, "q"]);
    if (f.folder) out.push([`場所: ${base(f.folder)}`, () => { f.folder = null; }]);
    if (f.period) {
      const p = PERIODS.find(([k]) => k === f.period.kind);
      out.push([p ? p[1] : `${f.period.from ?? ""}〜${f.period.to ?? ""}`, () => { f.period = null; }]);
    }
    for (const k of f.kinds) out.push([KINDS.find((x) => x[0] === k)[1], () => f.kinds.delete(k)]);
    for (const w of f.who) out.push([w === "me" ? "自分" : `AI（${w.slice(3)}）`, () => f.who.delete(w)]);
    if (f.state) out.push([f.state === "undone" ? "戻し済み" : "実行済み", () => { f.state = null; }]);
    return out;
  };
  /** A small panel under the button: period, kind, who, state. */
  const filterPanel = (anchor) => {
    d.querySelector(".h-panel")?.remove();
    const agents = [...new Set(chains.filter((c) => isAgent(c.actor)).map((c) => agentName(c.actor)))].sort();
    const check = (label, on, set) => {
      const i = el("input", { type: "checkbox" }); i.checked = on;
      i.onchange = () => { set(i.checked); render(); };
      return el("label", { class: "h-opt" }, i, label);
    };
    const radio = (name, label, on, set) => {
      const i = el("input", { type: "radio", name }); i.checked = on;
      i.onchange = () => { set(); render(); };
      return el("label", { class: "h-opt" }, i, label);
    };
    const from = el("input", { type: "date", value: f.period?.kind === "range" ? f.period.from ?? "" : "" });
    const to = el("input", { type: "date", value: f.period?.kind === "range" ? f.period.to ?? "" : "" });
    const range = () => { f.period = from.value || to.value ? { kind: "range", from: from.value || null, to: to.value || null } : null; render(); };
    from.onchange = range; to.onchange = range;
    const toggle = (set, k) => (on) => (on ? set.add(k) : set.delete(k));
    const panel = el("div", { class: "h-panel" },
      el("div", { class: "h-sec" }, el("h3", {}, "期間"),
        radio("hp", "すべて", !f.period, () => { f.period = null; }),
        ...PERIODS.map(([k, label]) => radio("hp", label, f.period?.kind === k, () => { f.period = { kind: k }; })),
        el("div", { class: "h-range" }, from, "〜", to)),
      el("div", { class: "h-sec" }, el("h3", {}, "種類"), ...KINDS.map(([k, label]) => check(label, f.kinds.has(k), toggle(f.kinds, k)))),
      el("div", { class: "h-sec" }, el("h3", {}, "操作した人"),
        check("自分", f.who.has("me"), toggle(f.who, "me")),
        ...agents.map((a) => check(`AI（${a}）`, f.who.has("ai:" + a), toggle(f.who, "ai:" + a)))),
      el("div", { class: "h-sec" }, el("h3", {}, "状態"),
        radio("hs", "すべて", !f.state, () => { f.state = null; }),
        radio("hs", "実行済み", f.state === "done", () => { f.state = "done"; }),
        radio("hs", "戻し済み", f.state === "undone", () => { f.state = "undone"; })));
    const r0 = anchor.getBoundingClientRect(), rd = d.getBoundingClientRect();
    panel.style.top = r0.bottom - rd.top + 6 + "px";
    panel.style.right = rd.right - r0.right + "px";
    d.append(panel);
    const away = (ev) => { if (!ev.target.closest(".h-panel, .h-filter-btn")) { panel.remove(); d.removeEventListener("pointerdown", away); } };
    d.addEventListener("pointerdown", away);
  };
  const refresh = async () => {
    // The whole journal, so filters reach old changes too.
    try { list = await invoke("history", { limit: 1000000 }); }
    catch (e) { body.replaceChildren(el("p", {}, "読めなかった: " + e)); return; }
    chains = chainsOf(list);
    render();
  };
  d.showModal();
  await refresh();
}

export async function undoLast() {
  try { await invoke("undo_last"); toast("元に戻した"); trashChanged(); }
  catch (err) { toast("戻せなかった: " + err); }
}

export async function redoLast() {
  try { await invoke("redo_last"); toast("やり直した"); trashChanged(); }
  catch (err) { toast(String(err).includes("nothing to redo") ? "やり直せるものがない" : "やり直せなかった: " + err); }
}

// ---------- trash ----------
export async function openTrash({ onChange }) {
  const { d, body, tools } = dialog("trash-view", "Tsukimi のゴミ箱");
  const picked = new Set();
  let items = [];
  const refresh = async () => {
    try { items = await invoke("trash_list"); }
    catch (e) { body.replaceChildren(el("p", {}, "読めなかった: " + e)); return; }
    for (const id of [...picked]) if (!items.some((x) => x.id === id)) picked.delete(id);
    render();
  };
  const render = () => {
    const total = items.reduce((n, x) => n + (x.size ?? 0), 0);
    body.replaceChildren(items.length ? el("table", {}, ...items.map((x) => el("tr", {
      class: picked.has(x.id) ? "picked" : "",
      onclick: (ev) => {
        if (!ev.ctrlKey && !ev.shiftKey) picked.clear();
        picked.has(x.id) ? picked.delete(x.id) : picked.add(x.id);
        render();
      },
      ondblclick: () => restore([x.id]),
    },
      el("td", { class: "ld-what" }, x.name + (x.is_dir ? "（フォルダ）" : "")),
      el("td", { class: "ld-where", title: x.original }, dirOf(x.original)),
      el("td", { class: "ld-time" }, when(x.trashed_unix_ms)),
      el("td", { class: "ld-size" }, x.size == null ? "" : fmtSize(x.size)))))
      : el("p", { class: "ld-empty" }, "ゴミ箱は空"));
    tools.replaceChildren(
      el("span", { class: "ld-note" }, `${items.length} 個${total ? "（ファイル分 " + fmtSize(total) + "）" : ""}`),
      el("button", { disabled: !picked.size, onclick: () => restore([...picked]) }, "元の場所に戻す"),
      el("button", { disabled: !picked.size, onclick: () => purge([...picked]) }, "完全に削除"),
      el("button", { disabled: !items.length, class: "danger", onclick: () => purge(null) }, "ゴミ箱を空にする"));
  };
  const restore = async (ids) => {
    try { await invoke("trash_restore", { ids }); toast(`${ids.length} 個を元の場所に戻した`); }
    catch (e) { toast("戻せなかった: " + e); }
    onChange(); refresh(); trashChanged();
  };
  const purge = async (ids) => {
    const n = ids ? ids.length : items.length;
    if (!(await confirmDialog(`${n} 個を完全に削除する？`, "元に戻せません。"))) return;
    try { await invoke("trash_purge", { ids }); toast(`${n} 個を完全に削除した`); }
    catch (e) { toast("削除できなかった: " + e); }
    refresh();
  };
  d.showModal();
  await refresh();
}

/** Yes/no question. Resolves true for yes. */
export function confirmDialog(title, detail, yes = "削除", danger = yes === "削除") {
  return new Promise((resolve) => {
    const d = el("dialog", { class: "confirm" },
      el("form", { method: "dialog" },
        el("h2", {}, title), detail ? el("p", {}, detail) : null,
        el("menu", {}, el("button", { value: "no" }, "キャンセル"), el("button", { value: "yes", class: danger ? "primary danger" : "primary" }, yes))));
    document.body.append(d);
    d.onclose = () => { resolve(d.returnValue === "yes"); d.remove(); };
    d.showModal();
    d.querySelector('button[value="no"]').focus();
  });
}

// ---------- deleting ----------
/** Delete key: Tsukimi's trash (undoable) or the Windows Recycle Bin, per setting. */
export async function deleteItems(paths, { permanent = false } = {}) {
  if (!paths.length) return false;
  const label = paths.length === 1 ? `「${base(paths[0])}」` : `${paths.length} 個`;
  if (permanent) {
    if (!(await confirmDialog(`${label}を完全に削除する？`, "ゴミ箱に入らず、元に戻せません。"))) return false;
    try { await invoke("delete_permanently", { paths }); toast(`${label}を完全に削除した`); }
    catch (e) { if (!(isDenied(e) && (await retryElevated({ op: "delete", paths }, "削除")))) toast("削除できなかった: " + e); }
    return true;
  }
  if (settings.delete?.target === "recycle" && navigator.userAgent.includes("Windows")) {
    try { await invoke("recycle", { paths }); toast(`${label}を Windows のごみ箱へ移した`); }
    catch (e) { if (!(isDenied(e) && (await retryElevated({ op: "delete", paths }, "削除")))) toast("Windows のごみ箱へ移せなかった: " + e); }
    return true;
  }
  try {
    const entries = await invoke("trash", { paths });
    trashChanged();
    // Undo takes back this delete only, even after other changes.
    toast(`${label}をゴミ箱へ移した`, { label: "元に戻す", run: async () => {
      try {
        for (const en of [...entries].reverse()) await invoke("undo_entry", { id: en.id });
        toast(`${label}を元に戻した`);
      } catch (e) { toast("元に戻せなかった: " + e); }
      trashChanged();
    } });
  } catch (e) { if (!(isDenied(e) && (await retryElevated({ op: "delete", paths }, "削除")))) toast("ゴミ箱へ移せなかった: " + e); }
  return true;
}

/** The trash's count in the sidebar is updated only when something changes it. */
export function trashChanged() { dispatchEvent(new Event("tsukimi-trash")); }

export function setDeleteTarget(target) {
  settings.delete = { ...(settings.delete ?? {}), target };
  saveSettings();
}
