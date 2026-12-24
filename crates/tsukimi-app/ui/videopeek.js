// Box views: when one video stays selected for a moment, its box plays the
// video without sound, so you can tell what it is without opening it.
//
// Only one video plays at a time, and only after the selection has rested
// for PEEK_DELAY, so moving through a folder with the arrow keys never
// starts a stream of decoders. The <video> element lives here, outside the
// rows, because the rows are rebuilt on every scroll and selection change;
// the same element is put back into the new box each time.

import { convertFileSrc } from "./common.js";

export const PEEK_DELAY = 1000;
// Long videos often open on a black title card: start a little way in.
const SKIP_FRACTION = 0.1;
const SKIP_MIN_DURATION = 20;

let peek = null; // { path, video, ready, timer }
const failed = new Set(); // paths the window could not play; not retried
let onReady = () => {};

export function initVideoPeek(rerender) { onReady = rerender; }

/** Call after each render with the video entry that should play, or null. */
export function wantPeek(entry) {
  const path = entry?.path ?? null;
  if (peek?.path === path) return;
  stopPeek();
  if (!path || failed.has(path)) return;
  peek = { path, video: null, ready: false, timer: setTimeout(() => start(path), PEEK_DELAY) };
}

function start(path) {
  if (peek?.path !== path) return;
  const v = document.createElement("video");
  v.muted = true; v.loop = true; v.playsInline = true; v.preload = "auto";
  v.setAttribute("muted", "");
  v.draggable = false;
  v.className = "peek";
  v.onloadedmetadata = () => {
    if (v.duration > SKIP_MIN_DURATION) v.currentTime = v.duration * SKIP_FRACTION;
  };
  v.onloadeddata = () => {
    if (peek?.video !== v) return;
    peek.ready = true;
    v.play().catch(() => {});
    onReady();
    // Fade in once; a box rebuilt later gets the element already shown.
    requestAnimationFrame(() => requestAnimationFrame(() => v.classList.add("shown")));
  };
  v.onerror = () => { failed.add(path); if (peek?.video === v) stopPeek(); onReady(); };
  peek.video = v;
  v.src = convertFileSrc(path);
}

/** The playing <video> for this path, ready to be put into its box, or null. */
export function peekFor(path) {
  if (peek?.path !== path || !peek.ready) return null;
  // Moving the element pauses it in some engines: make sure it keeps going.
  queueMicrotask(() => peek?.video?.paused && peek.video.play().catch(() => {}));
  return peek.video;
}

export function stopPeek() {
  if (!peek) return;
  clearTimeout(peek.timer);
  const v = peek.video;
  peek = null;
  if (v) {
    v.pause();
    v.removeAttribute("src");
    v.load(); // frees the decoder and the file handle
    v.remove();
  }
}
