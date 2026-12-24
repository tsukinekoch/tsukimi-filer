// The shortcut list, where a key can be changed by pressing the new one.

import { el, settings, saveSettings } from "./common.js";
import { COMMANDS, FIXED, bindings, keymap, refusal, owner, assign, reset, comboOf, keyText } from "./keys.js";
import { confirmDialog } from "./history-ui.js";
import { uiIcon } from "./icons.js";

let cached = null, cachedFor = null;
export function currentKeymap() {
  const k = JSON.stringify(settings.keys ?? {});
  if (k !== cachedFor) { cached = keymap(settings.keys); cachedFor = k; }
  return cached;
}

/** "戻る (Alt+←)", or just the label when the command has no key. */
export function withKey(label, id) {
  const k = keyText(settings.keys, id);
  return k ? `${label} (${k})` : label;
}

/** Tooltips of toolbar buttons follow the keys. */
export function applyKeyHints() {
  for (const e of document.querySelectorAll("[data-cmd]")) e.title = withKey(e.dataset.label, e.dataset.cmd);
}

function save(next) {
  settings.keys = next;
  saveSettings();
  applyKeyHints();
}

export function openShortcuts() {
  const d = el("dialog", { class: "list-dialog keys" });
  const body = el("div", { class: "ld-body" });
  const tools = el("div", { class: "ld-tools" });
  let capturing = null; // { id, cell }

  const render = () => {
    const b = bindings(settings.keys);
    const custom = settings.keys ?? {};
    const rows = [];
    let group = null;
    for (const c of COMMANDS) {
      if (c.group !== group) { group = c.group; rows.push(el("tr", { class: "keys-group" }, el("td", { colspan: 3 }, group))); }
      const changed = c.id in custom;
      const keyBtn = el("button", { class: "key-chip" + (changed ? " changed" : ""), onclick: () => startCapture(c, keyBtn) },
        b[c.id].length ? b[c.id].join("／") : "なし");
      rows.push(el("tr", {},
        el("td", { class: "keys-label" }, c.label),
        el("td", { class: "keys-key" }, keyBtn),
        el("td", { class: "keys-reset" }, changed ? el("button", { onclick: () => { save(reset(settings.keys, c.id)); render(); } }, "初期値") : null)));
    }
    rows.push(el("tr", { class: "keys-group" }, el("td", { colspan: 3 }, "変えられないキー")));
    for (const [k, what] of FIXED) rows.push(el("tr", { class: "fixed" }, el("td", { class: "keys-label" }, what), el("td", { class: "keys-key" }, el("span", { class: "key-chip fixed" }, k)), el("td")));
    body.replaceChildren(el("table", {}, ...rows));
    tools.replaceChildren(el("span", { class: "ld-note", id: "keys-note" }),
      el("button", { disabled: !Object.keys(custom).length, onclick: async () => {
        if (!(await confirmDialog("すべてのキーを初期値に戻す？", null, "戻す"))) return;
        save({}); render();
      } }, "すべて初期値に戻す"));
  };

  const note = (text) => { const n = d.querySelector("#keys-note"); if (n) n.textContent = text; };

  const startCapture = (c, cell) => {
    if (capturing) capturing.cell.classList.remove("capturing");
    capturing = { id: c.id, cell };
    cell.classList.add("capturing");
    cell.textContent = "キーを押す…";
    note("Esc でやめる");
  };

  const onKey = async (ev) => {
    if (!capturing) return;
    ev.preventDefault(); ev.stopPropagation();
    if (ev.key === "Escape") { capturing = null; note(""); render(); return; }
    const combo = comboOf(ev);
    if (!combo) return; // a modifier alone: wait for the rest
    const why = refusal(combo);
    if (why) { note(`${combo} は使えない（${why}）`); return; }
    const { id } = capturing;
    capturing = null;
    const other = owner(combo, settings.keys, id);
    if (other && !(await confirmDialog(`${combo} は「${other.label}」に使っている`, `「${other.label}」から外して、こちらに使う？`, "使う"))) { note(""); render(); return; }
    save(assign(settings.keys, id, combo));
    note(other ? `「${other.label}」のキーはなしになった` : "");
    render();
  };
  d.addEventListener("keydown", onKey, true);
  d.addEventListener("cancel", (ev) => { if (capturing) ev.preventDefault(); });

  d.append(
    el("div", { class: "ld-head" }, el("h2", {}, "ショートカット"), tools,
      el("button", { class: "ld-close", title: "閉じる (Esc)", onclick: () => d.close() }, uiIcon("close"))),
    body);
  d.onclose = () => d.remove();
  document.body.append(d);
  render();
  d.showModal();
}
