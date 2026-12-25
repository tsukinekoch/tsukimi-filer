// Typing a name right in the list (rename, new folder, new file).
// The box lies over the item's name instead of inside the row, so the list
// can redraw under it (auto-refresh, scrolling) without losing the text,
// the caret or a half-typed IME word.

const BAD_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Why `name` cannot be used, or null. `siblings` are the other names in the
 * folder; `original` is the item's current name (a change of case only is fine).
 */
export function nameProblem(name, siblings, original = null, windows = true) {
  if (!name) return "名前が空";
  if (name === "." || name === "..") return "この名前は使えない";
  if (windows) {
    const bad = name.match(BAD_CHARS);
    if (bad) return `「${bad[0] < " " ? "制御文字" : bad[0]}」は使えない`;
    if (/[. ]$/.test(name)) return "最後に「.」や空白は使えない";
    if (RESERVED.test(name)) return "Windows が使う名前なので使えない";
  } else if (name.includes("/") || name.includes("\u0000")) return "「/」は使えない";
  const same = (a, b) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (original != null && same(name, original)) return null;
  if (siblings.some((s) => same(s, name))) return "同じ名前がもうある";
  return null;
}

/** "新しいフォルダ", then "新しいフォルダ (2)", ... (the extension stays last). */
export function freshName(wanted, siblings, windows = true) {
  const taken = new Set(siblings.map((s) => (windows ? s.toLowerCase() : s)));
  const key = (s) => (windows ? s.toLowerCase() : s);
  if (!taken.has(key(wanted))) return wanted;
  const dot = wanted.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ""];
  for (let n = 2; ; n++) { const c = `${stem} (${n})${ext}`; if (!taken.has(key(c))) return c; }
}

let current = null;

/** Whether a name is being typed (keys then belong to the box). */
export const editingName = () => current != null;

/** Ends the box without changing anything. */
export function cancelNameEdit() { current?.close(); }

/**
 * Opens the box. `find()` gives the element whose place and width the box
 * takes, or null while that item is out of view; `gone()` says the item is
 * no longer in the list. `commit(name)` resolves to true when done, or to a
 * reason (text) to keep the box open.
 */
export function editName({ host, find, gone, value, selectStem = true, check, commit, onBad }) {
  current?.close();
  const input = document.createElement("input");
  input.className = "name-edit";
  input.value = value;
  input.spellcheck = false;
  input.setAttribute("aria-label", "名前");
  host.append(input);
  let busy = false;
  const me = {
    close() { input.remove(); if (current === me) current = null; host.querySelector(".name-hidden")?.classList.remove("name-hidden"); },
    place() {
      if (gone()) return me.close();
      host.querySelector(".name-hidden")?.classList.remove("name-hidden");
      const target = find();
      if (!target) { input.style.visibility = "hidden"; return; }
      target.classList.add("name-hidden");
      const h = host.getBoundingClientRect(), r = target.getBoundingClientRect();
      // In icon views the box stays inside the item's square; in a row it
      // starts at the name and is at least wide enough to type in.
      const tile = target.closest(".tile")?.getBoundingClientRect();
      const left = tile ? tile.left + 4 : r.left - 4;
      const width = tile ? tile.width - 8 : Math.max(r.width + 8, 120);
      Object.assign(input.style, {
        visibility: "", left: left - h.left + host.scrollLeft + "px", top: r.top - h.top + host.scrollTop + "px",
        width: width + "px", height: (tile ? Math.min(r.height, 22) : r.height) + "px",
      });
    },
  };
  current = me;
  const bad = (why) => { input.classList.add("bad"); input.title = why; onBad?.(why); };
  const tryCommit = async () => {
    if (busy) return;
    const v = input.value.trim();
    if (v === value) return me.close();
    const why = check(v);
    if (why) return bad(why);
    busy = true;
    const r = await commit(v);
    busy = false;
    if (r === true) me.close(); else bad(r || "変えられなかった");
  };
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Enter") { ev.preventDefault(); tryCommit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); me.close(); host.focus(); }
  });
  input.addEventListener("input", () => { input.classList.remove("bad"); input.title = ""; });
  for (const type of ["pointerdown", "mousedown", "click", "dblclick", "contextmenu"]) input.addEventListener(type, (ev) => ev.stopPropagation());
  // Clicking away keeps a good name; a name that cannot be used stays in
  // the box (marked) so nothing typed is lost.
  input.addEventListener("blur", () => { if (current === me && input.isConnected) tryCommit(); });
  me.place();
  input.focus();
  const dot = value.lastIndexOf(".");
  if (selectStem && dot > 0) input.setSelectionRange(0, dot); else input.select();
  return me;
}

/** Puts the box back over its item after the list redraws. */
export function placeNameEdit() { current?.place(); }
