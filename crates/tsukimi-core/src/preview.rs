//! Text previews for the side panel.
//!
//! Only the start of a file is read, so a huge log or a file on a slow
//! network drive costs one small read. Files in Japanese offices are often
//! Shift_JIS, so that is tried when the bytes are not UTF-8.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use encoding_rs::{SHIFT_JIS, UTF_16BE, UTF_16LE};

use crate::error::IoContext;
use crate::Result;

/// How much of a file the preview reads.
pub const PREVIEW_BYTES: usize = 16 * 1024;

/// Read the start of `path` and decode it as text. `None` means the file
/// does not look like text (binary data, or an encoding we do not know).
pub fn read_text_preview(path: &Path) -> Result<Option<String>> {
    let mut buf = Vec::with_capacity(PREVIEW_BYTES);
    File::open(path)
        .at(path)?
        .take(PREVIEW_BYTES as u64)
        .read_to_end(&mut buf)
        .at(path)?;
    Ok(text_preview(&buf, buf.len() == PREVIEW_BYTES))
}

/// Decode a sample of a file. `cut` says the sample may end in the middle
/// of a character because the file goes on.
pub fn text_preview(bytes: &[u8], cut: bool) -> Option<String> {
    if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        return utf8(rest, cut);
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFF\xFE") {
        return Some(UTF_16LE.decode_without_bom_handling(rest).0.into_owned());
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFE\xFF") {
        return Some(UTF_16BE.decode_without_bom_handling(rest).0.into_owned());
    }
    if bytes.contains(&0) {
        return None; // binary
    }
    if let Some(s) = utf8(bytes, cut) {
        return Some(s);
    }
    // A cut sample can end in the first byte of a two-byte character.
    let body = if cut { trim_sjis_tail(bytes) } else { bytes };
    let (text, had_errors) = SHIFT_JIS.decode_without_bom_handling(body);
    (!had_errors).then(|| text.into_owned())
}

fn utf8(bytes: &[u8], cut: bool) -> Option<String> {
    match std::str::from_utf8(bytes) {
        Ok(s) => Some(s.to_owned()),
        // Only a character cut at the very end is allowed.
        Err(e) if cut && e.error_len().is_none() => {
            Some(String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned())
        }
        Err(_) => None,
    }
}

/// Drop a dangling Shift_JIS lead byte at the end of a cut sample.
fn trim_sjis_tail(bytes: &[u8]) -> &[u8] {
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        let lead = matches!(b, 0x81..=0x9F | 0xE0..=0xFC);
        if lead && i + 1 == bytes.len() {
            return &bytes[..i];
        }
        i += if lead { 2 } else { 1 };
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_with_and_without_bom() {
        assert_eq!(
            text_preview("月見".as_bytes(), false).as_deref(),
            Some("月見")
        );
        assert_eq!(
            text_preview(b"\xEF\xBB\xBFabc", false).as_deref(),
            Some("abc")
        );
    }

    #[test]
    fn utf8_cut_in_the_middle_of_a_character() {
        let bytes = "あい".as_bytes();
        let cut = &bytes[..4]; // "あ" and one byte of "い"
        assert_eq!(text_preview(cut, true).as_deref(), Some("あ"));
    }

    #[test]
    fn shift_jis() {
        let (sjis, _, _) = SHIFT_JIS.encode("危険予知 KY活動");
        assert_eq!(
            text_preview(&sjis, false).as_deref(),
            Some("危険予知 KY活動")
        );
    }

    #[test]
    fn shift_jis_cut_after_a_lead_byte() {
        let (sjis, _, _) = SHIFT_JIS.encode("月見");
        let cut = &sjis[..3]; // "月" and the lead byte of "見"
        assert_eq!(text_preview(cut, true).as_deref(), Some("月"));
    }

    #[test]
    fn utf16_with_bom() {
        let mut bytes = vec![0xFF, 0xFE];
        for u in "月".encode_utf16() {
            bytes.extend(u.to_le_bytes());
        }
        assert_eq!(text_preview(&bytes, false).as_deref(), Some("月"));
    }

    #[test]
    fn binary_is_not_text() {
        assert_eq!(text_preview(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR", false), None);
    }
}
