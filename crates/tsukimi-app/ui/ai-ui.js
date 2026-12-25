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
  { id: "copilot", name: "GitHub Copilot", lock: "no" },
];
const LOCK_TEXT = { yes: "Tsukimi 経由だけにできる", part: "コマンド実行だけ止められる", no: "Tsukimi 経由だけにはできない" };

/** Places no AI touches, whatever it asks. */
const GUARDED = ["Windows", "Program Files", "ProgramData", "AppData", "Tsukimi のデータ", "AI の設定フォルダ"];

function ai() {
  settings.ai ??= { scope: "all", hidden: [], only: {} };
  return settings.ai;
}

export async function renderAi(pane, { openTour }) {
  const a = ai();
  let found = [];
  try { found = await invoke("ai_clients"); } catch { /* not on this build */ }
  const info = (id) => found.find((x) => x.id === id) ?? { found: false, connected: false };

  const scope = el("div", { class: "seg" }, ...[["all", "PC 全体"], ["picked", "選んだフォルダだけ"]].map(([k, label]) =>
    el("button", { class: a.scope === k ? "on" : "", onclick: () => { a.scope = k; saveSettings(); renderAi(pane, { openTour }); } }, label)));

  const hidden = el("div", { class: "ai-list" },
    ...a.hidden.map((p) => el("div", { class: "ai-path" }, uiIcon("erase"), el("span", { title: p }, p),
      el("button", { class: "ld-close", title: "外す", onclick: () => { a.hidden = a.hidden.filter((x) => x !== p); saveSettings(); renderAi(pane, { openTour }); } }, uiIcon("close")))),
    el("button", { class: "add-row", onclick: () => toast("フォルダの選択は次の段階で入る") }, "＋ 見せないフォルダを追加"));

  // State is the icon at the start of the row (its word on hover); the
  // columns are fixed so rows line up whatever the name.
  const STATE = {
    linked: ["linked", "つないでいる"], ready: ["ready", "見つかった（まだつないでいない）"],
    absent: ["absent", "この PC に見つからない"], failed: ["failed", "つなげなかった"],
  };
  const row = (c) => {
    const s = info(c.id);
    const st = s.error ? "failed" : s.connected ? "linked" : s.found ? "ready" : "absent";
    const only = !!a.only[c.id];
    const lock = c.lock === "no"
      ? el("span", { class: "ai-only off" }, LOCK_TEXT.no)
      : el("label", { class: "ai-only", title: LOCK_TEXT[c.lock] }, (() => { const i = el("input", { type: "checkbox", disabled: !s.found }); i.checked = only; i.onchange = () => { a.only[c.id] = i.checked; saveSettings(); }; return i; })(),
        c.lock === "part" ? "コマンド実行を止める" : "Tsukimi 経由だけにする");
    return el("div", { class: "ai-row " + st },
      el("span", { class: "ai-state " + st, title: STATE[st][1], role: "img", "aria-label": STATE[st][1] }, uiIcon(STATE[st][0])),
      el("span", { class: "ai-name" }, c.name),
      lock,
      el("button", { class: st === "linked" ? "" : "primary", disabled: !s.found, onclick: () => toast("つなぐ処理は次の段階で入る") }, st === "linked" ? "外す" : "つなぐ"));
  };
  const here = CLIENTS.filter((c) => info(c.id).found);
  const away = CLIENTS.filter((c) => !info(c.id).found);
  const more = el("details", { class: "ai-more" }, el("summary", {}, `この PC に見つからない AI（${away.length}）`), ...away.map(row));
  const rows = [...here.map(row), away.length ? more : null].filter(Boolean);

  pane.replaceChildren(
    el("section", { class: "ai-sec" },
      el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, "AI が触れる範囲")), scope),
      el("div", { class: "ai-guard" }, el("span", { class: "ai-k" }, "いつも守る"), GUARDED.join("・")),
      el("div", { class: "ai-k ai-k2" }, "見せないフォルダ（一覧・検索・読み取りからも外す）"), hidden),
    el("section", { class: "ai-sec" }, el("h4", {}, "AI アプリ"), ...rows),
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
const PROMPT = "Tsukimi の練習用フォルダ「Tsukimi 練習」の中のファイルを、種類ごとのフォルダに分けて。";
const STEPS = [
  { title: "AI に頼む", body: "この文を AI に貼り付けて送る", copy: PROMPT, wait: "AI が動くのを待っている…" },
  { title: "履歴で見る", body: "AI がやったことは、AI の名前つきで履歴に残る", action: "履歴を開く", wait: "履歴を開くのを待っている…" },
  { title: "戻してみる", body: "履歴の行のボタンで、AI の操作を 1 つずつ戻せる", wait: "戻すのを待っている…" },
];

export function openTour({ step = 0, openHistory } = {}) {
  document.getElementById("ai-tour")?.close();
  const d = el("dialog", { id: "ai-tour", class: "confirm tour" });
  const draw = (i) => {
    const s = STEPS[i];
    d.replaceChildren(el("form", { method: "dialog" },
      el("div", { class: "tour-steps" }, ...STEPS.map((x, j) => el("span", { class: "tour-dot" + (j < i ? " done" : j === i ? " on" : "") }, String(j + 1)))),
      el("h2", {}, s.title),
      el("p", {}, s.body),
      s.copy ? el("div", { class: "tour-copy" }, el("span", {}, s.copy), el("button", { type: "button", onclick: () => navigator.clipboard.writeText(s.copy).then(() => toast("コピーした")) }, "コピー")) : null,
      s.action ? el("button", { type: "button", class: "tour-action", onclick: () => openHistory?.() }, s.action) : null,
      el("div", { class: "tour-wait" }, el("span", { class: "busy" }), s.wait),
      el("menu", {}, el("button", { value: "skip" }, "やめる"),
        el("button", { type: "button", class: "primary", onclick: () => (i + 1 < STEPS.length ? draw(i + 1) : d.close()) }, i + 1 < STEPS.length ? "次へ" : "終わる"))));
  };
  draw(step);
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
}
