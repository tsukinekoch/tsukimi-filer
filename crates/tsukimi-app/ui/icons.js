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
/** Videos the window can play itself (H.264/VP9/AV1 inside these). Others keep their icon. */
export const VIDEO_EXTS = new Set(["mp4", "webm", "m4v", "mov", "mkv"]);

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

export function folderIcon() {
  return svg(`<path class="folder-back" d="M3 8.5A2.5 2.5 0 0 1 5.5 6h6.2l2.6 2.6H26.5A2.5 2.5 0 0 1 29 11.1V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24z"/>
    <path class="folder-front" d="M3 12.5A2 2 0 0 1 5 10.5h22a2 2 0 0 1 2 2V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24z"/>`);
}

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
  return fileIcon(entry.kind === "symlink" ? "" : extOf(entry.name), { link: entry.kind === "symlink" });
}
