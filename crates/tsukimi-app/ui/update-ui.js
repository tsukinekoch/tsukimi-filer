// Updates from GitHub Releases: a quiet notice in the status bar when a
// newer version is out, and a small "version and updates" dialog. Nothing
// is installed until the person presses the button.

import { $, el, invoke, toast } from "./common.js";
import { uiIcon } from "./icons.js";

const CHECK_EVERY = 12 * 60 * 60 * 1000;
let dismissed = null; // version hidden with the ✕ until the next start

export function initUpdates() {
  const run = () => invoke("update_check", { force: false }).then(showNotice).catch(() => {});
  setTimeout(run, 4000);
  setInterval(run, CHECK_EVERY);
}

function showNotice(c) {
  const box = $("update-note");
  if (!c?.newer || c.latest === dismissed) { box.hidden = true; return; }
  box.replaceChildren(
    el("button", { class: "go", onclick: () => act(c) }, c.can_install ? `v${c.latest} に更新して再起動` : `v${c.latest} が出た`),
    el("button", { class: "x", title: "閉じる", "aria-label": "閉じる", onclick: () => { dismissed = c.latest; box.hidden = true; } }, uiIcon("close")));
  box.hidden = false;
}

async function act(c) {
  if (!c.can_install) return openPage(c.page);
  await install();
}

function openPage(url) {
  invoke("open_release_page", { url }).catch((e) => toast("ページを開けなかった: " + e));
}

let installing = false;
async function install() {
  if (installing) return;
  const n = await invoke("running_jobs").catch(() => 0);
  if (n) { toast(`コピーなどが ${n} 個動いている。終わってから更新できる`); return; }
  installing = true;
  toast("新しい版をダウンロード中…");
  try {
    await invoke("update_install"); // Tsukimi quits; the installer starts it again
  } catch (e) {
    installing = false;
    toast("更新できなかった: " + e);
  }
}

export async function openAboutDialog() {
  const d = el("dialog", { class: "list-dialog sys about" });
  const body = el("div", { class: "ld-body about-body" });
  const now = el("div", { class: "sys-detail" });
  const latest = el("div", { class: "sys-detail" });
  const action = el("div");
  const draw = (c) => {
    now.textContent = c?.current ? `v${c.current}` : "開発版";
    latest.textContent = c?.latest ? `v${c.latest}` : "—";
    if (c?.newer) {
      action.replaceChildren(el("button", { class: "primary", onclick: () => act(c) }, c.can_install ? "更新して再起動" : "リリースのページを開く"));
    } else {
      action.replaceChildren(el("button", { onclick: check }, "更新を確かめる"));
    }
  };
  const check = async () => {
    action.firstChild && (action.firstChild.disabled = true);
    latest.textContent = "確かめ中…";
    try { const c = await invoke("update_check", { force: true }); draw(c); showNotice(c); if (!c.newer && c.current) toast("今の版が最新"); }
    catch (e) { latest.textContent = "確かめられなかった"; toast("確かめられなかった: " + e); draw(null); }
  };
  body.append(
    el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, "今の版"), now)),
    el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, "最新の版"), latest), action));
  d.append(
    el("div", { class: "ld-head" }, el("h2", {}, "バージョンと更新"), el("div", { class: "ld-tools" }),
      el("button", { class: "ld-close", title: "閉じる (Esc)", onclick: () => d.close() }, uiIcon("close"))),
    body);
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
  draw(await invoke("update_check", { force: false }).catch(() => null));
}
