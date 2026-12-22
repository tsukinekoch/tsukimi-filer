// Windows' own thumbnails for files the web view cannot draw (videos,
// PDFs, Photoshop, CAD, Office), for the box views. Asked for a few at a
// time while scrolling; kept for the most recent 500 files.

import { invoke } from "./common.js";
import { extOf } from "./icons.js";

export const SHELL_THUMBS = /Windows/.test(navigator.userAgent);
const EXTS = new Set([
  "mp4", "webm", "m4v", "mov", "mkv", "avi", "wmv", "mpg", "mts",
  "pdf", "psd", "ai", "eps", "heic", "tif", "tiff",
  "dwg", "dxf", "jww", "sfc", "p21",
  "docx", "xlsx", "pptx", "xlsm",
]);
const KEEP = 500;
const WORKERS = 2;

const cache = new Map(); // key -> blob URL, or null when Windows has none
const queue = [];
const asking = new Set(); // keys being made right now
let running = 0;
let onReady = () => {};

export function initShellThumbs(rerender) { onReady = rerender; }

export const wantsShellThumb = (e) => SHELL_THUMBS && e.kind === "file" && EXTS.has(extOf(e.name)) && !/\.zip[\\/]/i.test(e.path);

/**
 * The thumbnail's URL if there is one, null if Windows has none, or
 * undefined while it is being made (it is asked for then).
 */
export function shellThumb(e, size) {
  const px = size > 128 ? 256 : 128; // two sizes, so zooming does not ask again each step
  const key = `${e.path}|${e.modified_unix_ms}|${px}`;
  if (cache.has(key)) {
    const v = cache.get(key);
    cache.delete(key); cache.set(key, v); // most recent last
    return v;
  }
  if (!asking.has(key) && !queue.some((q) => q.key === key)) queue.push({ key, path: e.path, px });
  pump();
  return undefined;
}

/** Forget what is waiting (the folder changed): only what is on screen is asked for again. */
export function dropWaiting() { queue.length = 0; }

function pump() {
  while (running < WORKERS && queue.length) {
    const { key, path, px } = queue.pop(); // newest first: what is on screen now
    running++;
    asking.add(key);
    invoke("thumbnail", { path, size: px })
      .then((buf) => {
        const bytes = buf instanceof ArrayBuffer ? buf : new Uint8Array(buf ?? []).buffer;
        put(key, bytes.byteLength ? URL.createObjectURL(new Blob([bytes], { type: "image/bmp" })) : null);
      })
      .catch(() => put(key, null))
      .finally(() => { running--; asking.delete(key); onReady(); pump(); });
  }
}

function put(key, url) {
  cache.set(key, url);
  while (cache.size > KEEP) {
    const [old, u] = cache.entries().next().value;
    cache.delete(old);
    if (u) URL.revokeObjectURL(u);
  }
}
