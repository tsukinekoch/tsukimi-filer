// File-shaped icons drawn in SVG, so they look the same on every Windows
// install (emoji fonts differ and some render as plain squares).

const GROUPS = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "tif", "tiff", "heic", "psd"],
  video: ["mp4", "mkv", "mov", "avi", "webm", "wmv", "m4v"],
  audio: ["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"],
  archive: ["zip", "7z", "rar", "gz", "tar", "xz", "bz2", "zst", "lzh", "cab"],
  code: ["js", "ts", "jsx", "tsx", "rs", "py", "java", "cs", "cpp", "c", "h", "go", "rb", "php", "html", "css", "json", "toml", "yaml", "yml", "xml", "sh", "ps1", "bat", "sql", "lua", "sk"],
  doc: ["txt", "md", "pdf", "doc", "docx", "rtf", "odt", "log", "ini", "csv"],
  sheet: ["xls", "xlsx", "ods"],
  slide: ["ppt", "pptx", "odp"],
  exec: ["exe", "msi", "lnk", "appx", "msix", "dll"],
  cad: ["dwg", "dxf", "step", "stp", "stl", "obj", "fbx", "blend"],
};
const BY_EXT = new Map();
for (const [group, exts] of Object.entries(GROUPS)) for (const e of exts) BY_EXT.set(e, group);

export const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico"]);

export function extOf(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}
export const groupOf = (ext) => BY_EXT.get(ext) ?? "other";

const NS = "http://www.w3.org/2000/svg";
function svg(markup) {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", "0 0 32 32");
  s.setAttribute("class", "icon");
  s.innerHTML = markup;
  return s;
}

export function folderIcon({ link = false } = {}) {
  return svg(`<path class="folder-back" d="M3 8.5A2.5 2.5 0 0 1 5.5 6h6.2l2.6 2.6H26.5A2.5 2.5 0 0 1 29 11.1V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24z"/>
    <path class="folder-front" d="M3 12.5A2 2 0 0 1 5 10.5h22a2 2 0 0 1 2 2V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24z"/>
    ${link ? `<rect class="link-bg" x="17" y="15" width="11" height="10" rx="2"/><path class="link" d="M20 22l5-5m0 0h-4m4 0v4"/>` : ""}`);
}

// ---------- shortcuts (.lnk / .url) ----------
// Where each shortcut points, read from the shortcut file (see link_info).
// undefined: not asked yet, null: could not be read.
const links = new Map();
export const isLink = (e) => e?.kind === "file" && /\.(lnk|url)$/i.test(e.name ?? e.path ?? "");
export const linkInfo = (path) => links.get(path);
export function setLinkInfo(path, info) { links.set(path, info); }

export function fileIcon(ext, { link = false } = {}) {
  const group = groupOf(ext);
  const label = ext.slice(0, 4).toUpperCase();
  const s = svg(`<path class="page" d="M7.5 2.5h11.8L26 9.2v19.3a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 6 28.5v-24.5a1.5 1.5 0 0 1 1.5-1.5z"/>
    <path class="fold" d="M19.3 2.5V7.7a1.5 1.5 0 0 0 1.5 1.5H26"/>
    ${label ? `<rect class="badge g-${group}" x="3" y="17" rx="2" width="${Math.max(13, label.length * 5 + 5)}" height="9"/>
    <text class="badge-text" x="${3 + Math.max(13, label.length * 5 + 5) / 2}" y="23.6" text-anchor="middle">${label}</text>` : ""}
    ${link ? `<path class="link" d="M22 22l5-5m0 0h-4m4 0v4"/>` : ""}`);
  return s;
}

export function iconFor(entry) {
  if (entry.kind === "dir") return folderIcon();
  if (isLink(entry)) {
    // The icon of what it points to, with the shortcut arrow.
    const info = entry.path ? links.get(entry.path) : undefined;
    if (info?.dir) return folderIcon({ link: true });
    if (info?.target) return fileIcon(extOf(info.target.split(/[\\/]/).pop()), { link: true });
    return fileIcon(extOf(entry.name ?? ""), { link: true });
  }
  return fileIcon(entry.kind === "symlink" ? "" : extOf(entry.name), { link: entry.kind === "symlink" });
}

// Line icons for buttons: the same 24px grid and 2.4 stroke as the toolbar.
const UI = {
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="M6 9.5l6 6 6-6"/>',
  right: '<path d="M9.5 6l6 6-6 6"/>',
  left: '<path d="M14.5 6l-6 6 6 6"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5"/><path d="M12 8v4.5l3 2"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 6.8-1.2"/>',
  board: '<rect x="3.5" y="4.5" width="8" height="7" rx="1.2"/><rect x="13.5" y="4.5" width="7" height="10" rx="1.2"/><rect x="3.5" y="14" width="8" height="5.5" rx="1.2"/>',
  linked: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12.5l2.8 2.8L16.5 9.5"/>',
  ready: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v9M7.5 12h9"/>',
  leftover: '<circle cx="12" cy="12" r="8.5" stroke-dasharray="3 3"/><path d="M12 8.5v7M8.5 12h7"/>',
  absent: '<circle cx="12" cy="12" r="8.5" stroke-dasharray="3 3"/>',
  failed: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.5M12 16.2v.3"/>',
  filter: '<path d="M4 5.5h16l-6 7.5v5l-4 1.5v-6.5z"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>',
  move: '<path d="M4 12h13M13 7l5 5-5 5"/><path d="M20.5 5v14"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
  rename: '<path d="M4 18.5h5M14.5 5.5l4 4L9 19H5v-4z"/>',
  newitem: '<path d="M13 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-9z"/><path d="M12 11v6M9 14h6"/>',
  erase: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 8.5l7 7M15.5 8.5l-7 7"/>',
  restore: '<path d="M4.5 7h15M6.5 7l1 13h9l1-13"/><path d="M12 17v-6M9.5 13.5L12 11l2.5 2.5"/>',
  agent: '<rect x="4.5" y="7.5" width="15" height="11" rx="3"/><path d="M12 7.5V4.5"/><circle cx="9.5" cy="13" r="1"/><circle cx="14.5" cy="13" r="1"/>',
  open: '<path d="M13.5 4.5h6v6M19.5 4.5l-8 8"/><path d="M17.5 13.5v4a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h4"/>',
  tabs: '<path d="M3.5 19.5V7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v9.5z"/>',
};
export function uiIcon(name, cls = "ti") {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("class", cls);
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "2.4");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.innerHTML = UI[name];
  return s;
}

// Drives and places in the file-icon style: a light body with the muted
// outline, and one coloured detail.
const PLACE = {
  fixed: '<rect class="page" x="4" y="10" width="24" height="12" rx="2.5"/><circle class="accent-dot" cx="22.5" cy="16" r="1.6"/><path class="fold" d="M8 16h8"/>',
  removable: '<path class="page" d="M11 4h10v7h2a1 1 0 0 1 1 1v13a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3V12a1 1 0 0 1 1-1h2z"/><path class="fold" d="M14 7v2M18 7v2"/><circle class="accent-dot" cx="16" cy="20" r="1.6"/>',
  cdrom: '<circle class="page" cx="16" cy="16" r="11"/><circle class="fold" cx="16" cy="16" r="3"/><path class="accent-line" d="M16 8a8 8 0 0 1 8 8"/>',
  network: '<rect class="page" x="5" y="5" width="22" height="14" rx="2"/><path class="fold" d="M16 19v4M9 26h14"/><circle class="accent-dot" cx="16" cy="12" r="1.8"/>',
  recent: '<circle class="page" cx="16" cy="16" r="11"/><path class="accent-line" d="M16 10v6l4 2.5"/>',
  trash: '<path class="page" d="M8 10h16l-1.4 15.2a2 2 0 0 1-2 1.8h-9.2a2 2 0 0 1-2-1.8z"/><path class="fold" d="M5 10h22M13 10V7h6v3M14 15v7M18 15v7"/>',
};
export function placeIcon(kind) {
  return svg(PLACE[kind] ?? PLACE.fixed);
}
