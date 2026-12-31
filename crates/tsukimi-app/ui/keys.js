// Keyboard shortcuts: one table of commands with their default keys, the
// person's changes on top (settings.keys), and the checks for a new key.
// Pure functions only, so ui-tests/keys.test.mjs can run them without a
// window.

/** typing: also works while the address or search box has focus. */
export const COMMANDS = [
  { id: "newTab", group: "タブとウィンドウ", label: "新しいタブ", keys: ["Ctrl+T"], typing: true },
  { id: "closeTab", group: "タブとウィンドウ", label: "タブを閉じる", keys: ["Ctrl+W"], typing: true },
  { id: "nextTab", group: "タブとウィンドウ", label: "次のタブ", keys: ["Ctrl+Tab"], typing: true },
  { id: "prevTab", group: "タブとウィンドウ", label: "前のタブ", keys: ["Ctrl+Shift+Tab"], typing: true },
  { id: "newWindow", group: "タブとウィンドウ", label: "新しいウィンドウ", keys: ["Ctrl+N"] },

  { id: "back", group: "移動", label: "戻る", keys: ["Alt+←"] },
  { id: "forward", group: "移動", label: "進む", keys: ["Alt+→"] },
  { id: "up", group: "移動", label: "上の階層", keys: ["Alt+↑", "Backspace"] },
  { id: "address", group: "移動", label: "アドレス欄", keys: ["Ctrl+L"], typing: true },
  { id: "search", group: "移動", label: "検索", keys: ["Ctrl+F"], typing: true },
  { id: "refresh", group: "移動", label: "再読み込み", keys: ["F5"], typing: true },

  { id: "copy", group: "ファイル", label: "コピー", keys: ["Ctrl+C"] },
  { id: "cut", group: "ファイル", label: "切り取り", keys: ["Ctrl+X"] },
  { id: "paste", group: "ファイル", label: "貼り付け", keys: ["Ctrl+V"] },
  { id: "rename", group: "ファイル", label: "名前の変更", keys: ["F2"] },
  { id: "trash", group: "ファイル", label: "ゴミ箱へ", keys: ["Delete"] },
  { id: "deleteForever", group: "ファイル", label: "完全に削除", keys: ["Shift+Delete"] },
  { id: "newFolder", group: "ファイル", label: "新しいフォルダ", keys: ["Ctrl+Shift+N"] },
  { id: "newFile", group: "ファイル", label: "新しいファイル", keys: ["Ctrl+Alt+N"] },
  { id: "selectAll", group: "ファイル", label: "すべて選択", keys: ["Ctrl+A"] },
  { id: "terminal", group: "ファイル", label: "ターミナルを開く", keys: ["Ctrl+Alt+T"] },
  { id: "properties", group: "ファイル", label: "プロパティ", keys: ["Alt+Enter"] },
  { id: "undo", group: "ファイル", label: "元に戻す", keys: ["Ctrl+Z"] },
  { id: "redo", group: "ファイル", label: "やり直す", keys: ["Ctrl+Y", "Ctrl+Shift+Z"] },

  { id: "sidebar", group: "表示", label: "サイドバーの開閉", keys: ["Ctrl+B"], typing: true },
  { id: "details", group: "表示", label: "詳細", keys: ["Ctrl+Shift+1"], typing: true },
  { id: "tiles", group: "表示", label: "ボックス", keys: ["Ctrl+Shift+2"], typing: true },
  { id: "large", group: "表示", label: "大きいボックス", keys: ["Ctrl+Shift+3"], typing: true },
  { id: "zoomIn", group: "表示", label: "大きく", keys: ["Ctrl+=", "Ctrl++", "Ctrl+;"] },
  { id: "zoomOut", group: "表示", label: "小さく", keys: ["Ctrl+-"] },
  { id: "zoomReset", group: "表示", label: "大きさを戻す", keys: ["Ctrl+0"] },
  { id: "preview", group: "表示", label: "プレビュー", keys: ["Alt+P"] },
  { id: "hidden", group: "表示", label: "隠しファイルを表示", keys: ["Ctrl+H"] },
  { id: "shortcuts", group: "表示", label: "ショートカット一覧", keys: ["F1"], typing: true },
];

/** Keys that cannot be changed, shown at the end of the list. */
export const FIXED = [
  ["↑ ↓ ← →", "カーソルを動かす（Shift で選択を広げる）"],
  ["Home / End / PageUp / PageDown", "先頭・末尾・1 画面ずつ"],
  ["Enter", "開く"],
  ["文字キー", "その名前へジャンプ"],
  ["Ctrl+1〜8 / Ctrl+9", "そのタブ / 最後のタブ"],
  ["Esc", "検索や絞り込みをやめる"],
  ["Ctrl+ホイール", "大きさを変える"],
];

const ARROWS = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓" };

/**
 * The key combination of a keydown event as text, e.g. "Ctrl+Shift+N".
 * Letters and digits come from the physical key, so Shift and keyboard
 * layouts do not change the name. Returns "" for a lone modifier.
 */
export function comboOf(ev) {
  let k;
  let shift = ev.shiftKey;
  const code = ev.code ?? "";
  if (/^Key[A-Z]$/.test(code)) k = code.slice(3);
  else if (/^Digit\d$/.test(code)) k = code.slice(5);
  else if (/^Numpad\d$/.test(code)) k = code.slice(6);
  else if (ARROWS[ev.key]) k = ARROWS[ev.key];
  else if (ev.key === " ") k = "Space";
  else if (ev.key?.length === 1) {
    // Symbols are named by the character, which already says whether
    // Shift was held: "+" is Shift+= on US keyboards and Shift+; on
    // Japanese ones, and both read "Ctrl++".
    k = ev.key;
    shift = false;
  } else k = ev.key;
  if (!k || ["Control", "Shift", "Alt", "Meta", "AltGraph", "Process", "Unidentified", "Dead"].includes(k)) return "";
  return [ev.ctrlKey || ev.metaKey ? "Ctrl" : "", ev.altKey ? "Alt" : "", shift ? "Shift" : "", k].filter(Boolean).join("+");
}

/** Keys after the person's changes: { id: ["Ctrl+T", ...] }. */
export function bindings(custom = {}) {
  const out = {};
  for (const c of COMMANDS) out[c.id] = Array.isArray(custom?.[c.id]) ? custom[c.id].filter((k) => typeof k === "string") : c.keys;
  return out;
}

/** Combo -> command id. */
export function keymap(custom) {
  const b = bindings(custom);
  const m = new Map();
  for (const c of COMMANDS) for (const k of b[c.id]) if (!m.has(k)) m.set(k, c.id);
  return m;
}

/**
 * Why a combo cannot be used, or null. Windows keeps some for itself, and
 * the fixed keys above (moving, opening, type-to-jump) must keep working.
 */
export function refusal(combo) {
  if (!combo) return "キーを押してください";
  const parts = combo.split("+");
  const k = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  const reserved = ["Alt+F4", "Alt+Tab", "Alt+Shift+Tab", "Ctrl+Alt+Delete", "Ctrl+Shift+Escape", "Alt+Space", "Ctrl+Escape"];
  if (reserved.includes(combo)) return "Windows が使うキー";
  if (/^(Ctrl\+)?[1-9]$/.test(combo) && mods.includes("Ctrl")) return "タブの切り替えに使っている";
  if (!mods.length || (mods.length === 1 && mods[0] === "Shift")) {
    if (k.length === 1 || k === "Space") return "名前へのジャンプに使っている";
    if (["↑", "↓", "←", "→", "Home", "End", "PageUp", "PageDown", "Enter", "Escape", "Tab"].includes(k)) return "カーソルの移動に使っている";
  }
  if (k === "Tab" && !mods.includes("Ctrl")) return "フォーカスの移動に使っている";
  return null;
}

/** The command that already has `combo`, other than `except`. */
export function owner(combo, custom, except) {
  const b = bindings(custom);
  return COMMANDS.find((c) => c.id !== except && b[c.id].includes(combo)) ?? null;
}

/**
 * Give `combo` to `id`, taking it away from any other command. Returns the
 * new custom map (only commands that differ from their defaults).
 */
export function assign(custom, id, combo) {
  const b = bindings(custom);
  for (const c of COMMANDS) if (c.id !== id) b[c.id] = b[c.id].filter((k) => k !== combo);
  b[id] = [combo];
  return diff(b);
}

export function reset(custom, id) {
  const b = bindings(custom);
  const def = COMMANDS.find((c) => c.id === id)?.keys ?? [];
  // A default key may have been given to another command since.
  for (const c of COMMANDS) if (c.id !== id) b[c.id] = b[c.id].filter((k) => !def.includes(k));
  b[id] = def;
  return diff(b);
}

function diff(b) {
  const out = {};
  for (const c of COMMANDS) if (b[c.id].join("\n") !== c.keys.join("\n")) out[c.id] = b[c.id];
  return out;
}

/** "Ctrl+T" for tooltips and menus; "" when the command has no key. */
export function keyText(custom, id) {
  return bindings(custom)[id]?.[0] ?? "";
}
