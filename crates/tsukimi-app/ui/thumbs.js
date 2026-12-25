// Thumbnails without flicker: a tile shows its file's icon until the
// picture has really arrived, then the picture (on the checkered ground
// for transparency) takes its place. Pictures already fetched are kept,
// so a tile scrolled back into view shows them at once; files known to
// have none are not asked again until they change.

import { convertFileSrc } from "./common.js";

const KEEP = 300; // pictures kept (blob URLs), the oldest go first
const got = new Map(); // key -> blob URL
const none = new Set(); // keys with no picture
const waiting = new Map(); // key -> Promise<string|null>

const keyOf = (src, stamp) => `${src}|${stamp ?? ""}`;

function fetchPicture(src, key) {
  if (waiting.has(key)) return waiting.get(key);
  const p = fetch(src)
    .then(async (r) => {
      // 404: there is none. Anything else (busy, scrolled away) may work next time.
      if (r.status === 404) { none.add(key); return null; }
      if (!r.ok) return null;
      const b = await r.blob();
      if (!b.size) { none.add(key); return null; }
      const url = URL.createObjectURL(b);
      got.set(key, url);
      if (got.size > KEEP) {
        const [k, old] = got.entries().next().value;
        got.delete(k);
        URL.revokeObjectURL(old);
      }
      return url;
    })
    // Not fetchable here (another origin without CORS): let the image load it.
    .catch(() => { got.set(key, src); return src; })
    .finally(() => waiting.delete(key));
  waiting.set(key, p);
  return p;
}

/**
 * Fill `holder` with the picture at `src` once it can be shown; until then
 * (and when there is none) it keeps `icon()`. `stamp` (the file's modified
 * time) makes a changed file ask again. `onPicture(img)` dresses the holder.
 */
export function thumbInto(holder, src, stamp, icon, onPicture) {
  const key = keyOf(src, stamp);
  const show = (url) => {
    const img = new Image();
    img.alt = ""; img.draggable = false; img.decoding = "async"; img.src = url;
    const put = () => { holder.replaceChildren(img); onPicture?.(img); };
    if (img.complete) put(); else img.decode().then(put, () => { got.delete(key); none.add(key); });
  };
  const ready = got.get(key);
  if (ready) { show(ready); return holder; }
  holder.replaceChildren(icon());
  if (none.has(key)) return holder;
  fetchPicture(src, key).then((url) => { if (url && holder.isConnected) show(url); });
  return holder;
}

/** The thumbnail protocol's address for a file, `size` CSS pixels wide. */
export const shellThumb = (path, size) => convertFileSrc(path, "thumb") + "?s=" + Math.round(size * devicePixelRatio);
