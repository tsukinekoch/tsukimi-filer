// Windows integration: more windows, staying in the tray, starting with
// Windows, and opening folders / Win+E in Tsukimi.

import { el, invoke, toast, settings, saveSettings } from "./common.js";
import { confirmDialog } from "./history-ui.js";

const IS_WINDOWS = navigator.userAgent.includes("Windows");

export function newWindow(path) {
  invoke("new_window", { path: path ?? null }).catch((e) => toast("ウィンドウを開けなかった: " + e));
}

/** Push settings the Rust side keeps in memory (after loading settings). */
export function syncSystemSettings() {
  invoke("set_resident", { on: settings.system?.resident !== false }).catch(() => {});
}

function row(label, detail, control) {
  return el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, label), detail ? el("div", { class: "sys-detail" }, detail) : null), control);
}

function toggle(on, onchange) {
  const input = el("input", { type: "checkbox" });
  input.checked = on;
  input.onchange = () => onchange(input.checked, input);
  return el("label", { class: "switch" }, input, el("span"));
}

/** The Windows section of the settings. */
export async function renderSystem(pane) {
  let st;
  try { st = await invoke("system_status"); } catch (e) { pane.replaceChildren(el("p", { class: "ld-empty" }, "状態を読めなかった: " + e)); return; }
  const setSystem = (k, v) => { settings.system = { ...(settings.system ?? {}), [k]: v }; saveSettings(); };
  pane.replaceChildren(
    IS_WINDOWS ? defaultAppRow(st.default_app) : null,
    row("ウィンドウを閉じても常駐する", null,
      toggle(st.resident, (on) => { setSystem("resident", on); invoke("set_resident", { on }); })),
    row("Windows の起動時に常駐を始める", null,
      toggle(st.autostart, async (on, input) => {
        try { await invoke("set_autostart", { on }); }
        catch (e) { input.checked = !on; toast("変えられなかった: " + e); }
      })),
    row("外から開いたフォルダはタブで開く", null,
      toggle(settings.system?.openInTab !== false, (on) => setSystem("openInTab", on))),
    IS_WINDOWS ? row("起動時に、Tsukimi で開くか確認する", null,
      toggle(settings.system?.askDefaultApp !== false, (on) => setSystem("askDefaultApp", on))) : null,
    IS_WINDOWS ? row("描画に GPU を使う", "Tsukimi を終了して開き直すと変わる",
      toggle(settings.system?.gpu !== false, (on) => setSystem("gpu", on))) : null);
}

function defaultAppRow(status) {
  const box = el("div", { class: "sys-row" });
  const draw = (s) => {
    const detail = !s.enabled && s.other ? `今は ${s.other} が設定されている` : null;
    const btn = el("button", { class: s.enabled ? "" : "primary", onclick: async () => {
      if (!s.enabled && !(await confirmDialog("フォルダを開くアプリを Tsukimi にする？", "Tsukimi を消す前には「エクスプローラーに戻す」で戻してください。", "Tsukimi にする"))) return;
      btn.disabled = true;
      try {
        const next = await invoke("set_default_app", { on: !s.enabled });
        toast(next.enabled ? "フォルダと Win+E を Tsukimi で開くようにした" : "エクスプローラーに戻した");
        draw(next);
      } catch (e) { toast("変えられなかった: " + e); btn.disabled = false; }
    } }, s.enabled ? "エクスプローラーに戻す" : "Tsukimi にする");
    box.replaceChildren(el("div", {}, el("div", { class: "sys-label" }, "フォルダと Win+E を Tsukimi で開く" + (s.enabled ? "（設定中）" : "")), detail ? el("div", { class: "sys-detail" }, detail) : null), btn);
  };
  draw(status);
  return box;
}

/**
 * At start, while folders still open in Explorer: ask once whether
 * Tsukimi should open them. Only on Windows, in the first window of a run,
 * not after an update restarts Tsukimi, and never again once declined
 * with the box ticked.
 */
export async function maybeAskDefaultApp() {
  if (!IS_WINDOWS) return;
  if (settings.system?.skipAskOnce) {
    settings.system = { ...settings.system, skipAskOnce: false };
    saveSettings();
    return;
  }
  if (settings.system?.askDefaultApp === false) return;
  if (!(await invoke("claim_startup_prompt").catch(() => false))) return;
  let st;
  try { st = await invoke("system_status"); } catch { return; }
  if (st.default_app?.enabled) return;
  if (document.querySelector("dialog[open]")) return;

  const never = el("input", { type: "checkbox" });
  const d = el("dialog", { class: "confirm ask-default" },
    el("form", { method: "dialog" },
      el("h2", {}, "フォルダと Win+E を Tsukimi で開く？"),
      el("p", {}, "設定の「Windows との連携」からいつでも設定可能。"),
      st.installed ? null : el("p", {}, "ポータブル版のフォルダを移動・削除する前には、設定で「エクスプローラーに戻す」を押してください。"),
      el("label", { class: "check" }, never, "次回からこの確認を出さない"),
      el("menu", {}, el("button", { value: "later" }, "あとで"), el("button", { value: "yes", class: "primary" }, "Tsukimi で開く"))));
  document.body.append(d);
  d.onclose = async () => {
    if (never.checked) { settings.system = { ...(settings.system ?? {}), askDefaultApp: false }; saveSettings(); }
    if (d.returnValue === "yes") {
      try { await invoke("set_default_app", { on: true }); toast("フォルダと Win+E を Tsukimi で開くようにした"); }
      catch (e) { toast("変えられなかった: " + e); }
    }
    d.remove();
  };
  d.showModal();
  d.querySelector('button[value="later"]').focus();
}
