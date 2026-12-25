// File type names, preview kinds and grouping, from the extension.

import { extOf } from "./icons.js";

const NAMES = {
  txt: "テキスト", md: "Markdown", log: "ログ", csv: "CSV", tsv: "TSV", json: "JSON", xml: "XML", yaml: "YAML", yml: "YAML", toml: "TOML", ini: "設定ファイル",
  html: "HTML", htm: "HTML", css: "CSS", js: "JavaScript", mjs: "JavaScript", ts: "TypeScript", tsx: "TypeScript", jsx: "JavaScript",
  rs: "Rust", py: "Python", c: "C", h: "C ヘッダー", cpp: "C++", hpp: "C++ ヘッダー", cs: "C#", java: "Java", kt: "Kotlin", go: "Go", rb: "Ruby", php: "PHP", lua: "Lua", sh: "シェルスクリプト", bat: "バッチ", cmd: "バッチ", ps1: "PowerShell", sql: "SQL",
  jpg: "JPEG 画像", jpeg: "JPEG 画像", png: "PNG 画像", gif: "GIF 画像", webp: "WebP 画像", bmp: "BMP 画像", svg: "SVG 画像", ico: "アイコン", avif: "AVIF 画像", heic: "HEIC 画像", tif: "TIFF 画像", tiff: "TIFF 画像", psd: "Photoshop", clip: "CLIP STUDIO",
  mp4: "MP4 動画", mkv: "MKV 動画", mov: "QuickTime 動画", avi: "AVI 動画", webm: "WebM 動画", wmv: "WMV 動画", m4v: "MP4 動画", flv: "FLV 動画",
  mp3: "MP3 音声", wav: "WAV 音声", flac: "FLAC 音声", m4a: "AAC 音声", aac: "AAC 音声", ogg: "Ogg 音声", opus: "Opus 音声", mid: "MIDI",
  pdf: "PDF", doc: "Word", docx: "Word", xls: "Excel", xlsx: "Excel", ppt: "PowerPoint", pptx: "PowerPoint", odt: "文書", ods: "表計算", epub: "EPUB",
  zip: "ZIP 圧縮", "7z": "7-Zip 圧縮", rar: "RAR 圧縮", gz: "GZIP 圧縮", tar: "TAR", xz: "XZ 圧縮",
  exe: "アプリケーション", msi: "インストーラー", dll: "DLL", lnk: "ショートカット", url: "インターネット ショートカット", iso: "ディスク イメージ",
  ttf: "フォント", otf: "フォント", woff: "フォント", woff2: "フォント",
};

export function typeName(e) {
  if (e.kind === "dir") return "フォルダ";
  const x = extOf(e.name);
  if (!x) return "ファイル";
  return NAMES[x] ?? `${x.toUpperCase()} ファイル`;
}

const VIDEO = new Set(["mp4", "webm", "m4v", "mov", "ogv"]);
const AUDIO = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus"]);
const IMAGE = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "ico", "avif"]);
const TEXT = new Set(["txt", "md", "log", "csv", "tsv", "json", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "html", "htm", "css", "js", "mjs", "ts", "tsx", "jsx",
  "rs", "py", "c", "h", "cpp", "hpp", "cs", "java", "kt", "go", "rb", "php", "lua", "sh", "bat", "cmd", "ps1", "sql", "gitignore", "env", "srt", "vtt", "lock"]);

/** How the preview pane shows a file: image, video, audio, pdf, text or other. */
export function previewKind(e) {
  if (e.kind === "dir") return "dir";
  const x = extOf(e.name);
  if (IMAGE.has(x)) return "image";
  if (VIDEO.has(x)) return "video";
  if (AUDIO.has(x)) return "audio";
  if (x === "pdf") return "pdf";
  if (TEXT.has(x) || !x) return "text";
  return "other";
}

// ---------- grouping ----------
export const GROUPS = [
  ["name", "名前"], ["modified", "更新日時"], ["type", "種類"], ["size", "サイズ"], ["created", "作成日時"], ["none", "（なし）"],
];

function dayStart(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); }

function dateGroup(ms) {
  if (!ms) return [9, "日付なし"];
  const today = dayStart(Date.now());
  const day = 86400000;
  if (ms >= today) return [0, "今日"];
  if (ms >= today - day) return [1, "昨日"];
  const now = new Date();
  const weekStart = today - ((now.getDay() + 6) % 7) * day; // Monday
  if (ms >= weekStart) return [2, "今週"];
  if (ms >= today - 7 * day - ((now.getDay() + 6) % 7) * day) return [3, "先週"];
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  if (ms >= monthStart) return [4, "今月"];
  const yearStart = new Date(now.getFullYear(), 0, 1).getTime();
  if (ms >= yearStart) return [5, "今年"];
  const y = new Date(ms).getFullYear();
  return [6 + (now.getFullYear() - y) / 10000, `${y} 年`];
}

function sizeGroup(e, sizeOf) {
  if (e.kind === "dir") return [-1, "フォルダ"];
  const s = sizeOf(e);
  if (s <= 0) return [0, "空"];
  if (s < 1 << 20) return [1, "小（1 MB 未満）"];
  if (s < 100 << 20) return [2, "中（100 MB 未満）"];
  if (s < 1 << 30) return [3, "大（1 GB 未満）"];
  return [4, "とても大きい（1 GB 以上）"];
}

/** [rank, label] of the group `e` falls in. Lower rank comes first. */
// Explorer-like name groups: 0–9, A–H, I–P, Q–Z, the kana rows, then the rest.
const KANA_ROWS = ["あ", "か", "さ", "た", "な", "は", "ま", "や", "ら", "わ"];
function nameGroup(name) {
  const c = (name.normalize("NFKC")[0] ?? "").toUpperCase();
  if (c >= "0" && c <= "9") return [0, "0–9"];
  if (c >= "A" && c <= "H") return [1, "A–H"];
  if (c >= "I" && c <= "P") return [2, "I–P"];
  if (c >= "Q" && c <= "Z") return [3, "Q–Z"];
  let k = c.charCodeAt(0);
  if (k >= 0x30a1 && k <= 0x30f6) k -= 0x60; // katakana to hiragana
  if (k >= 0x3041 && k <= 0x3096) {
    const h = String.fromCharCode(k);
    let row = 0;
    for (let i = KANA_ROWS.length - 1; i >= 0; i--) if (h.localeCompare(KANA_ROWS[i], "ja") >= 0) { row = i; break; }
    return [4 + row, KANA_ROWS[row] + "行"];
  }
  if (/\p{Script=Han}/u.test(c)) return [20, "漢字"];
  return [30, "その他"];
}

export function groupOf(key, e, sizeOf) {
  switch (key) {
    case "name": return nameGroup(e.name);
    case "type": return e.kind === "dir" ? [0, "フォルダ"] : [1, typeName(e)];
    case "modified": return dateGroup(e.modified_unix_ms);
    case "created": return dateGroup(e.created_unix_ms);
    case "size": return sizeGroup(e, sizeOf);
    default: return [0, null];
  }
}
