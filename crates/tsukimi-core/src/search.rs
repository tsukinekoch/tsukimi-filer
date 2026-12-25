use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use rayon::prelude::*;
use serde::Serialize;

use crate::engine::{info, EntryInfo};

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub hits: Vec<EntryInfo>,
    /// More matches exist than `limit`.
    pub truncated: bool,
    /// A newer search replaced this one before it finished.
    pub cancelled: bool,
}

/// Files larger than this are not searched by content.
const CONTENT_MAX: u64 = 32 << 20;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    File,
    Dir,
}

/// A parsed search query. Plain words must appear in the name; words with
/// a prefix filter on other things:
///
/// - `ext:pdf`, `ext:jpg,png`
/// - `size:>10MB`, `size:<1KB`, `size:1MB..1GB`
/// - `modified:>2026-12-01`, `modified:2026-12`, `modified:today`
///   (also yesterday / week / month / year, 今日 / 昨日 / 今週 / 今月 / 今年);
///   `created:` the same
/// - `content:foo` (text files up to 32 MB, UTF-8 or Shift_JIS)
/// - `type:file`, `type:folder`
/// - `-word` excludes names containing the word
///
/// Values with spaces can be quoted: `content:"two words"`.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Query {
    pub names: Vec<String>,
    pub not_names: Vec<String>,
    pub exts: Vec<String>,
    pub size: Option<(u64, u64)>,
    pub modified: Option<(i64, i64)>,
    pub created: Option<(i64, i64)>,
    pub content: Vec<String>,
    pub kind: Option<Kind>,
}

fn tokens(q: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in q.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim().to_ascii_lowercase();
    let split = s.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(s.len());
    let (num, unit) = s.split_at(split);
    let n: f64 = num.parse().ok()?;
    let mul = match unit.trim() {
        "" | "b" => 1.0,
        "k" | "kb" => 1024.0,
        "m" | "mb" => 1024.0 * 1024.0,
        "g" | "gb" => 1024.0 * 1024.0 * 1024.0,
        "t" | "tb" => 1024.0f64.powi(4),
        _ => return None,
    };
    Some((n * mul) as u64)
}

/// Days since 1970-01-01 for a civil date (proleptic Gregorian).
const fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// The span [start, end) in UTC ms that a date word covers, in local time
/// `offset_min` minutes ahead of UTC.
fn parse_span(s: &str, now_ms: i64, offset_min: i64) -> Option<(i64, i64)> {
    let off = offset_min * 60_000;
    let local_day = (now_ms + off).div_euclid(DAY_MS);
    let day = |d: i64| d * DAY_MS - off;
    let (y, m, _) = civil_from_days(local_day);
    let weekday = (local_day + 3).rem_euclid(7); // 0 = Monday
    let span = match s.to_lowercase().as_str() {
        "today" | "今日" => (day(local_day), day(local_day + 1)),
        "yesterday" | "昨日" => (day(local_day - 1), day(local_day)),
        "week" | "今週" => (day(local_day - weekday), day(local_day - weekday + 7)),
        "month" | "今月" => {
            let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
            (day(days_from_civil(y, m, 1)), day(days_from_civil(ny, nm, 1)))
        }
        "year" | "今年" => (day(days_from_civil(y, 1, 1)), day(days_from_civil(y + 1, 1, 1))),
        other => {
            let parts: Vec<i64> = other.split(['-', '/', '.']).map(|p| p.parse().ok()).collect::<Option<_>>()?;
            match parts.as_slice() {
                [y] => (day(days_from_civil(*y, 1, 1)), day(days_from_civil(y + 1, 1, 1))),
                [y, m] if (1..=12).contains(m) => {
                    let (ny, nm) = if *m == 12 { (y + 1, 1) } else { (*y, m + 1) };
                    (day(days_from_civil(*y, *m, 1)), day(days_from_civil(ny, nm, 1)))
                }
                [y, m, d] if (1..=12).contains(m) && (1..=31).contains(d) => {
                    let start = days_from_civil(*y, *m, *d);
                    (day(start), day(start + 1))
                }
                _ => return None,
            }
        }
    };
    Some(span)
}

/// `>x`, `>=x`, `<x`, `<=x`, `a..b` or `x` over spans/values.
fn parse_range<T: Copy>(v: &str, one: impl Fn(&str) -> Option<(T, T)>, min: T, max: T) -> Option<(T, T)> {
    if let Some((a, b)) = v.split_once("..") {
        let lo = if a.is_empty() { min } else { one(a)?.0 };
        let hi = if b.is_empty() { max } else { one(b)?.1 };
        return Some((lo, hi));
    }
    Some(if let Some(x) = v.strip_prefix(">=") {
        (one(x)?.0, max)
    } else if let Some(x) = v.strip_prefix("<=") {
        (min, one(x)?.1)
    } else if let Some(x) = v.strip_prefix('>') {
        (one(x)?.1, max)
    } else if let Some(x) = v.strip_prefix('<') {
        (min, one(x)?.0)
    } else {
        one(v.strip_prefix('=').unwrap_or(v))?
    })
}

impl Query {
    pub fn parse(q: &str, now_ms: i64, offset_min: i64) -> Query {
        let mut out = Query::default();
        for tok in tokens(q) {
            let Some((key, val)) = tok.split_once(':').filter(|(k, v)| !k.is_empty() && !v.is_empty()) else {
                match tok.strip_prefix('-').filter(|t| !t.is_empty()) {
                    Some(t) => out.not_names.push(t.to_lowercase()),
                    None => out.names.push(tok.to_lowercase()),
                }
                continue;
            };
            let ok = match key.to_lowercase().as_str() {
                "ext" | "拡張子" => {
                    out.exts.extend(val.split(',').map(|e| e.trim_start_matches('.').to_lowercase()).filter(|e| !e.is_empty()));
                    true
                }
                "size" | "サイズ" => {
                    // A bare size means "about this size": treat as at least.
                    let one = |s: &str| parse_size(s).map(|n| (n, n));
                    let r = if val.contains("..") || val.starts_with(['<', '>', '=']) {
                        parse_range(val, one, 0, u64::MAX)
                    } else {
                        parse_size(val).map(|n| (n, u64::MAX))
                    };
                    r.map(|r| out.size = Some(r)).is_some()
                }
                "modified" | "date" | "更新" | "更新日" => {
                    let r = parse_range(val, |s| parse_span(s, now_ms, offset_min), i64::MIN, i64::MAX);
                    r.map(|r| out.modified = Some(r)).is_some()
                }
                "created" | "作成" | "作成日" => {
                    let r = parse_range(val, |s| parse_span(s, now_ms, offset_min), i64::MIN, i64::MAX);
                    r.map(|r| out.created = Some(r)).is_some()
                }
                "content" | "中身" | "内容" => {
                    out.content.push(val.to_lowercase());
                    true
                }
                "type" | "kind" | "種類" => match val.to_lowercase().as_str() {
                    "file" | "ファイル" => {
                        out.kind = Some(Kind::File);
                        true
                    }
                    "folder" | "dir" | "フォルダ" => {
                        out.kind = Some(Kind::Dir);
                        true
                    }
                    _ => false,
                },
                _ => false,
            };
            // Unknown keys (or bad values) are just part of a name, e.g.
            // a file called "memo:2".
            if !ok {
                out.names.push(tok.to_lowercase());
            }
        }
        out
    }

    fn is_empty(&self) -> bool {
        *self == Query::default()
    }

    fn matches_meta(&self, name: &str, meta: Option<&fs::Metadata>) -> bool {
        if !self.names.iter().all(|t| name.contains(t.as_str())) || self.not_names.iter().any(|t| name.contains(t.as_str())) {
            return false;
        }
        let is_dir = meta.is_some_and(|m| m.is_dir());
        match self.kind {
            Some(Kind::Dir) if !is_dir => return false,
            Some(Kind::File) if is_dir => return false,
            _ => {}
        }
        if !self.exts.is_empty() {
            let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
            if is_dir || !self.exts.iter().any(|e| e == ext) {
                return false;
            }
        }
        if let Some((lo, hi)) = self.size {
            match meta {
                Some(m) if m.is_file() && (lo..=hi).contains(&m.len()) => {}
                _ => return false,
            }
        }
        let ms = |t: std::io::Result<std::time::SystemTime>| {
            t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64)
        };
        if let Some((lo, hi)) = self.modified {
            match meta.and_then(|m| ms(m.modified())) {
                Some(t) if t >= lo && t < hi => {}
                _ => return false,
            }
        }
        if let Some((lo, hi)) = self.created {
            match meta.and_then(|m| ms(m.created())) {
                Some(t) if t >= lo && t < hi => {}
                _ => return false,
            }
        }
        // Content filters need a readable file of reasonable size.
        // Cloud-only files are skipped: reading them would download them.
        self.content.is_empty()
            || (!is_dir && meta.is_some_and(|m| m.len() <= CONTENT_MAX && crate::engine::cloud_state(m) != Some("online")))
    }

    fn matches_content(&self, path: &Path, cancel: &AtomicBool) -> bool {
        if self.content.is_empty() {
            return true;
        }
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        let Ok(mut f) = fs::File::open(path) else { return false };
        let mut buf = Vec::new();
        if f.by_ref().take(CONTENT_MAX).read_to_end(&mut buf).is_err() {
            return false;
        }
        let text = crate::engine::decode_text(&buf, false);
        if text.binary {
            return false;
        }
        let hay = text.text.to_lowercase();
        self.content.iter().all(|c| hay.contains(c.as_str()))
    }
}

struct Ctx<'a> {
    query: Query,
    limit: usize,
    found: AtomicUsize,
    hits: Mutex<Vec<EntryInfo>>,
    cancel: &'a AtomicBool,
    hidden: &'a [PathBuf],
}

/// Search under `root` (see [`Query`] for the syntax). Links are listed
/// but not followed. `offset_min` is the local time zone's offset from UTC
/// in minutes, for date words such as "today".
pub(crate) fn search(root: &Path, query: &str, limit: usize, offset_min: i64, hidden: &[PathBuf], cancel: &AtomicBool) -> SearchResult {
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let ctx = Ctx {
        query: Query::parse(query, now, offset_min),
        limit,
        found: AtomicUsize::new(0),
        hits: Mutex::new(Vec::new()),
        cancel,
        hidden,
    };
    if !ctx.query.is_empty() {
        walk(root, &ctx);
    }
    let found = ctx.found.load(Ordering::Relaxed);
    let mut hits = ctx.hits.into_inner().unwrap_or_default();
    hits.truncate(limit);
    SearchResult {
        hits,
        truncated: found > limit,
        cancelled: cancel.load(Ordering::Relaxed),
    }
}

fn walk(dir: &Path, ctx: &Ctx) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let entries: Vec<_> = rd.flatten().collect();
    entries.into_par_iter().for_each(|entry| {
        if !ctx.hidden.is_empty() && ctx.hidden.iter().any(|h| entry.path().starts_with(h)) {
            return;
        }
        if ctx.cancel.load(Ordering::Relaxed) || ctx.found.load(Ordering::Relaxed) > ctx.limit {
            return;
        }
        let meta = entry.metadata().ok();
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if ctx.query.matches_meta(&name, meta.as_ref()) && ctx.query.matches_content(&entry.path(), ctx.cancel) {
            let n = ctx.found.fetch_add(1, Ordering::Relaxed);
            if n < ctx.limit {
                if let Ok(mut h) = ctx.hits.lock() {
                    h.push(info(entry.path(), meta.clone()));
                }
            }
        }
        if matches!(&meta, Some(m) if m.is_dir() && !m.is_symlink()) {
            walk(&entry.path(), ctx);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2026-12-24 12:00 JST = 03:00 UTC.
    const NOW: i64 = days_from_civil(2026, 12, 24) * DAY_MS + 3 * 3_600_000;
    const JST: i64 = 9 * 60;

    #[test]
    fn civil_round_trip() {
        for d in [-1000, 0, 19_000, 20_811, 60_000] {
            let (y, m, dd) = civil_from_days(d);
            assert_eq!(days_from_civil(y, m, dd), d);
        }
        assert_eq!(civil_from_days(days_from_civil(2026, 12, 24)), (2026, 12, 24));
    }

    #[test]
    fn parses_filters() {
        let q = Query::parse("report ext:pdf,.DOCX size:>10MB -draft content:\"hello world\" type:file", NOW, JST);
        assert_eq!(q.names, ["report"]);
        assert_eq!(q.not_names, ["draft"]);
        assert_eq!(q.exts, ["pdf", "docx"]);
        assert_eq!(q.size, Some((10 << 20, u64::MAX)));
        assert_eq!(q.content, ["hello world"]);
        assert_eq!(q.kind, Some(Kind::File));
    }

    #[test]
    fn dates_are_local_days() {
        let q = Query::parse("modified:today", NOW, JST);
        let (lo, hi) = q.modified.unwrap();
        // Local midnight of 12/24 in JST is 12/23 15:00 UTC.
        assert_eq!(lo, days_from_civil(2026, 12, 24) * DAY_MS - JST * 60_000);
        assert_eq!(hi - lo, DAY_MS);
        let q = Query::parse("modified:>2026-12-01", NOW, JST);
        assert_eq!(q.modified.unwrap().0, days_from_civil(2026, 12, 2) * DAY_MS - JST * 60_000);
        let q = Query::parse("created:2026-12..2027", NOW, 0);
        assert_eq!(q.created.unwrap(), (days_from_civil(2026, 12, 1) * DAY_MS, days_from_civil(2028, 1, 1) * DAY_MS));
    }

    #[test]
    fn unknown_keys_stay_in_the_name() {
        let q = Query::parse("memo:2 size:huge", NOW, 0);
        assert_eq!(q.names, ["memo:2", "size:huge"]);
        assert!(q.size.is_none());
    }
}
