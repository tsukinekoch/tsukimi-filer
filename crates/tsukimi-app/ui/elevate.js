// When Windows refuses an operation for lack of rights (Program Files,
// another user's folder…), offer to do it through Windows, which asks for
// administrator permission. Such operations are not in the journal.

import { invoke, toast } from "./common.js";
import { confirmDialog } from "./history-ui.js";

const IS_WINDOWS = navigator.userAgent.includes("Windows");

/** The error says access was denied. */
export function isDenied(err) {
  return /os error 5\b|access is denied|アクセスが拒否/i.test(String(err));
}

/**
 * Ask, then run `op` ({ op: "copy"|"move"|"delete"|"rename"|"mkdir", … })
 * through Windows. Returns true if it ran.
 */
export async function retryElevated(op, what) {
  if (!IS_WINDOWS) return false;
  if (!(await confirmDialog(`${what}には管理者の権限が要る。続ける？`, "Ctrl+Z では戻せません。", "続ける"))) return false;
  try {
    const done = await invoke("elevated_op", { op });
    if (done) toast(`${what}をした`);
    return done;
  } catch (e) {
    toast("できなかった: " + e);
    return false;
  }
}
