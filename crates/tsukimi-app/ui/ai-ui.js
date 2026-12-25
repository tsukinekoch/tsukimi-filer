// Settings > AI 連携: which AI apps use Tsukimi, what they may touch, and a
// short hands-on tour. Every AI talks to the same MCP server and CLI; only
// the way of connecting differs.

import { el, invoke, settings, saveSettings, toast } from "./common.js";
import { uiIcon } from "./icons.js";

// lock: whether its own file and shell tools can be switched off so that
// changes go through Tsukimi (and so into the history).
const CLIENTS = [
  { id: "claude-code", name: "Claude Code", lock: "yes" },
  { id: "claude-desktop", name: "Claude デスクトップ", lock: "no" },
  { id: "codex", name: "Codex CLI", lock: "part" },
  { id: "gemini", name: "Gemini CLI", lock: "yes" },
  { id: "cursor", name: "Cursor", lock: "no" },
  { id: "copilot", name: "GitHub Copilot CLI", lock: "no" },
];
const LOCK_TEXT = { yes: "Tsukimi 経由だけにできる", part: "コマンド実行だけ止められる", no: "Tsukimi 経由だけにはできない" };

/** Places no AI touches, whatever it asks. */
const GUARDED = ["Windows", "Program Files", "ProgramData", "AppData", "Tsukimi のデータ", "AI の設定フォルダ"];

function ai() {
  settings.ai ??= {};
  const a = settings.ai;
  a.scope ??= "all"; a.hidden ??= []; a.roots ??= []; a.only ??= {};
  return a;
}

const failed = {}; // id -> reason, for this session

async function pickInto(list, title, redraw) {
  try {
    const p = await invoke("pick_folder", { title });
    if (p && !list.includes(p)) { list.push(p); saveSettings(); redraw(); }
  } catch (e) { toast(String(e)); }
}

const pathList = (list, add, redraw) => el("div", { class: "ai-list" },
  ...list.map((p) => el("div", { class: "ai-path" }, uiIcon("open"), el("span", { title: p }, p),
    el("button", { class: "ld-close", title: "外す", onclick: () => { list.splice(list.indexOf(p), 1); saveSettings(); redraw(); } }, uiIcon("close")))),
  el("button", { class: "add-row", onclick: add }, uiIcon("plus"), "フォルダを追加"));

export async function renderAi(pane, { openTour }) {
  const a = ai();
  const redraw = () => renderAi(pane, { openTour });
  let found = [];
  try { found = await invoke("ai_clients"); } catch { /* not on this build */ }
  const info = (id) => found.find((x) => x.id === id) ?? { found: false, connected: false };
  if (!a.workDir) { try { a.workDir = await invoke("ai_work_dir"); } catch { a.workDir = ""; } }

  const scope = el("div", { class: "seg" }, ...[["all", "PC 全体"], ["picked", "選んだフォルダだけ"]].map(([k, label]) =>
    el("button", { class: a.scope === k ? "on" : "", onclick: () => { a.scope = k; saveSettings(); redraw(); } }, label)));
  const roots = a.scope === "picked"
    ? [el("div", { class: "ai-k ai-k2" }, "AI が触れるフォルダ"), pathList(a.roots, () => pickInto(a.roots, "AI が触れるフォルダ", redraw), redraw)]
    : [];
  const hidden = pathList(a.hidden, () => pickInto(a.hidden, "AI に見せないフォルダ", redraw), redraw);

  // State is the icon at the start of the row (its word on hover); the
  // columns are fixed so rows line up whatever the name.
  const STATE = {
    linked: ["linked", "つないでいる"], ready: ["ready", "見つかった（まだつないでいない）"],
    leftover: ["leftover", "設定だけ見つかった（本体は見つからない。消したあとかもしれない）"],
    absent: ["absent", "この PC に見つからない（つなぐと設定ファイルを作る）"], failed: ["failed", "つなげなかった"],
  };
  const connect = async (c, on) => {
    try {
      if (!on && a.only[c.id]) { await invoke("ai_only", { id: c.id, folder: a.workDir, on: false }); delete a.only[c.id]; saveSettings(); }
      await invoke("ai_connect", { id: c.id, on });
      delete failed[c.id];
      toast(on ? `${c.name} につないだ。${c.name} を開き直すと使える` : `${c.name} から外した`);
    } catch (e) { failed[c.id] = String(e); toast(String(e)); }
    redraw();
  };
  const lockIt = async (c, on, box) => {
    try {
      await invoke("ai_only", { id: c.id, folder: a.workDir, on });
      if (on) a.only[c.id] = a.workDir; else delete a.only[c.id];
      saveSettings();
    } catch (e) { box.checked = !on; toast(String(e)); }
  };
  const row = (c) => {
    const s = info(c.id);
    const st = failed[c.id] ? "failed" : s.connected ? "linked" : !s.found ? "absent" : s.app ? "ready" : "leftover";
    const tip = failed[c.id] ? `${STATE.failed[1]}: ${failed[c.id]}` : STATE[st][1];
    const lock = c.lock === "no"
      ? el("span", { class: "ai-only off" }, LOCK_TEXT.no)
      : el("label", { class: "ai-only", title: s.connected ? LOCK_TEXT[c.lock] : "つないでから選べる" }, (() => {
        const i = el("input", { type: "checkbox", disabled: !s.connected || !a.workDir });
        i.checked = !!a.only[c.id];
        i.onchange = () => lockIt(c, i.checked, i);
        return i;
      })(), c.lock === "part" ? "コマンド実行を止める" : "Tsukimi 経由だけにする");
    return el("div", { class: "ai-row " + st },
      el("span", { class: "ai-state " + st, title: tip, role: "img", "aria-label": tip }, uiIcon(STATE[st][0])),
      el("span", { class: "ai-name" }, c.name),
      lock,
      el("button", { class: st === "linked" || !s.found ? "" : "primary", onclick: () => connect(c, st !== "linked") }, st === "linked" ? "外す" : "つなぐ"));
  };
  const here = CLIENTS.filter((c) => info(c.id).found);
  const away = CLIENTS.filter((c) => !info(c.id).found);
  const more = el("details", { class: "ai-more" }, el("summary", {}, `この PC に見つからない AI（${away.length}）`), ...away.map(row));
  const rows = [...here.map(row), away.length ? more : null].filter(Boolean);
  const work = el("div", { class: "ai-work" },
    el("span", { class: "ai-k" }, "作業フォルダ"),
    el("span", { class: "ai-work-path", title: a.workDir }, a.workDir),
    el("button", { onclick: async () => {
      if (Object.keys(a.only).length) { toast("「Tsukimi 経由だけ」を外してから変えられる"); return; }
      try { const p = await invoke("pick_folder", { title: "AI の作業フォルダ" }); if (p) { a.workDir = p; saveSettings(); redraw(); } } catch (e) { toast(String(e)); }
    } }, "変更"));

  pane.replaceChildren(
    el("section", { class: "ai-sec" },
      el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, "AI が触れる範囲")), scope),
      ...roots,
      el("div", { class: "ai-guard" }, el("span", { class: "ai-k" }, "いつも守る"), GUARDED.join("・")),
      el("div", { class: "ai-k ai-k2" }, "見せないフォルダ（一覧・検索・読み取りからも外す）"), hidden),
    el("section", { class: "ai-sec" }, el("h4", {}, "AI アプリ"), ...rows, work),
    el("section", { class: "ai-sec ai-foot" },
      el("button", { class: "primary", onclick: () => openTour() }, uiIcon("agent"), "試してみる"),
      el("button", { onclick: () => copyConfig() }, "ほかの AI 用の設定をコピー"),
      el("button", { onclick: () => copyCli() }, "コマンドでの使い方をコピー")));
}

function copyConfig() {
  const cfg = { mcpServers: { tsukimi: { command: "tsukimi-mcp.exe", args: ["--agent", "my-ai"] } } };
  navigator.clipboard.writeText(JSON.stringify(cfg, null, 2)).then(() => toast("設定をコピーした"));
}
function copyCli() {
  navigator.clipboard.writeText("tsukimi --agent my-ai ls <フォルダ>\ntsukimi --agent my-ai mv <元> <先>\ntsukimi --agent my-ai undo").then(() => toast("使い方をコピーした"));
}

// ---------- tour ----------
// One real round: make a practice folder, have the AI sort it, see it in
// the history with the AI's name, take it back.
const STEPS = [
  { title: "練習用フォルダを作る", body: "作業フォルダの中に、小さなファイルが 6 個入ったフォルダを作る", make: true },
  { title: "AI に頼む", body: "つないだ AI を作業フォルダで開き、この文を送る", copy: true },
  { title: "履歴で見る", body: "AI がやったことが、AI の名前つきで並んでいる", action: "履歴を開く" },
  { title: "戻してみる", body: "履歴の行の「元に戻す」で、AI の操作を 1 つずつ戻せる。全部戻すと練習用フォルダは元どおり", action: "履歴を開く" },
];

export function openTour({ step = 0, openHistory } = {}) {
  document.getElementById("ai-tour")?.close();
  const a = ai();
  let practice = "";
  const prompt = () => `Tsukimi の道具を使って、「${practice}」の中のファイルを種類ごとのフォルダに分けて。`;
  const d = el("dialog", { id: "ai-tour", class: "confirm tour" });
  const draw = (i) => {
    const s = STEPS[i];
    const next = el("button", { type: "button", class: "primary", disabled: s.make && !practice, onclick: () => (i + 1 < STEPS.length ? draw(i + 1) : d.close()) }, i + 1 < STEPS.length ? "次へ" : "終わる");
    const make = s.make ? el("button", { type: "button", class: "tour-action", disabled: !!practice, onclick: async () => {
      try { practice = await invoke("ai_practice", { folder: a.workDir }); draw(i); } catch (e) { toast(String(e)); }
    } }, practice ? "作った" : "作る") : null;
    d.replaceChildren(el("form", { method: "dialog" },
      el("div", { class: "tour-steps" }, ...STEPS.map((x, j) => el("span", { class: "tour-dot" + (j < i ? " done" : j === i ? " on" : "") }, String(j + 1)))),
      el("h2", {}, s.title),
      el("p", {}, s.body),
      s.make && practice ? el("div", { class: "tour-copy" }, el("span", {}, practice)) : null,
      make,
      s.copy ? el("div", { class: "tour-copy" }, el("span", {}, prompt()), el("button", { type: "button", onclick: () => navigator.clipboard.writeText(prompt()).then(() => toast("コピーした")) }, "コピー")) : null,
      s.action ? el("button", { type: "button", class: "tour-action", onclick: () => openHistory?.() }, s.action) : null,
      el("menu", {}, el("button", { value: "skip" }, "やめる"), next)));
  };
  draw(step);
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
}
