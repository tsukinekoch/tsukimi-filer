// Ctrl + wheel zoom for the file views. Pure functions, so they can be
// tested without a window (see ui-tests/zoom.test.mjs).
//
// Each view mode keeps its own zoom: making the boxes bigger does not make
// the details rows bigger.

export const BASE = {
  details: { row: 26 },
  tiles: { w: 112, h: 120 },
  large: { w: 200, h: 214 },
};

export const LIMITS = {
  details: [0.7, 2.5],
  tiles: [0.75, 3],
  large: [0.6, 2.5],
};

// One wheel notch (deltaY 100) changes the size by about 10%. A touchpad
// pinch arrives as many small ctrl+wheel events and zooms smoothly.
const PER_PIXEL = 0.001;
const LINE_PX = 40;
const PAGE_PX = 800;

export function clampZoom(mode, z) {
  const [lo, hi] = LIMITS[mode] ?? [1, 1];
  if (!Number.isFinite(z)) return 1;
  return Math.min(hi, Math.max(lo, z));
}

/** Zoom factor for one wheel event. Wheel up (negative deltaY) enlarges. */
export function wheelFactor(deltaY, deltaMode = 0) {
  const px = deltaY * (deltaMode === 1 ? LINE_PX : deltaMode === 2 ? PAGE_PX : 1);
  return Math.exp(-px * PER_PIXEL);
}

/** Spacing slider (0..1) where the views look as they always did. */
export const DEFAULT_SPACING = 0.3;

/**
 * Row height of the details view, and the cell (`w`, `h`) and the box drawn
 * inside it (`tw`, `th`) of the box views. `spacing` (0..1) only adds room
 * between items; text and icons keep their size.
 */
export function metrics(mode, z, spacing = DEFAULT_SPACING) {
  const s = Number.isFinite(spacing) ? Math.min(1, Math.max(0, spacing)) : DEFAULT_SPACING;
  if (mode === "details") {
    const row = Math.round(BASE.details.row * z + (s - DEFAULT_SPACING) * 30);
    return { row: Math.max(Math.round(18 * z), row) };
  }
  const b = BASE[mode];
  const gap = Math.max(-4, Math.round((s - DEFAULT_SPACING) * 60));
  const tw = Math.round(b.w * z) - 6, th = Math.round(b.h * z) - 6;
  return { w: tw + 6 + gap, h: th + 6 + gap, tw, th };
}

/**
 * Text grows with the items, but less at the extremes so labels stay
 * readable in tiny boxes and do not get silly in huge ones.
 */
export function textScale(mode, z) {
  return mode === "details" ? z : Math.min(1.6, Math.max(0.85, z));
}

/**
 * Where to scroll after a zoom so that the item under the pointer stays
 * under the pointer. `before` and `after` are { itemH, perRow, pad }; `y`
 * is the pointer's offset from the top of the list.
 */
export function anchoredScrollTop(scrollTop, y, before, after) {
  const pos = (scrollTop + y - before.pad) / before.itemH;
  const row = Math.max(0, Math.floor(pos));
  const frac = pos - row;
  const index = row * before.perRow;
  const newRow = Math.floor(index / after.perRow) + frac;
  return Math.max(0, newRow * after.itemH + after.pad - y);
}
