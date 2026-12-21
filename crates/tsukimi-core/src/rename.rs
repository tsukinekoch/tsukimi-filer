use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{Error, IoContext, Result};
use crate::journal::new_id;

/// Reject names Windows cannot store, so a rule that works on one machine
/// does not half-fail on another.
pub fn validate_name(name: &str) -> Result<()> {
    let bad = name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        || is_reserved(name);
    if bad {
        Err(Error::InvalidPath(PathBuf::from(name)))
    } else {
        Ok(())
    }
}

fn is_reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0')
}

/// Windows file names are case-insensitive, so compare them that way
/// everywhere: a rule must not be allowed to produce `a.txt` and `A.txt`.
pub(crate) fn fold(p: &Path) -> String {
    p.to_string_lossy().to_lowercase()
}

/// Check a batch before touching anything. `pairs` are (existing path,
/// new path in the same folder).
pub(crate) fn check_batch(pairs: &[(PathBuf, PathBuf)]) -> Result<()> {
    let sources: HashSet<String> = pairs.iter().map(|(f, _)| fold(f)).collect();
    let mut targets = HashSet::new();
    for (_, to) in pairs {
        if !targets.insert(fold(to)) {
            return Err(Error::AlreadyExists(to.clone()));
        }
        if to.symlink_metadata().is_ok() && !sources.contains(&fold(to)) {
            return Err(Error::AlreadyExists(to.clone()));
        }
    }
    Ok(())
}

/// Rename in two phases (everything to a temporary name, then to the final
/// name) so swaps like a→b, b→a and case-only changes work. If any step
/// fails, everything already moved is put back.
pub(crate) fn apply_batch(pairs: &[(PathBuf, PathBuf)]) -> Result<()> {
    let tag = new_id();
    let tmp: Vec<PathBuf> = pairs
        .iter()
        .enumerate()
        .map(|(i, (from, _))| from.with_file_name(format!(".tsukimi-rename-{tag}-{i}")))
        .collect();

    for (i, (from, _)) in pairs.iter().enumerate() {
        if let Err(e) = fs::rename(from, &tmp[i]).at(from) {
            for j in (0..i).rev() {
                let _ = fs::rename(&tmp[j], &pairs[j].0);
            }
            return Err(e);
        }
    }
    for (i, (_, to)) in pairs.iter().enumerate() {
        if let Err(e) = fs::rename(&tmp[i], to).at(to) {
            for j in (0..i).rev() {
                let _ = fs::rename(&pairs[j].1, &tmp[j]);
            }
            for (j, (from, _)) in pairs.iter().enumerate() {
                let _ = fs::rename(&tmp[j], from);
            }
            return Err(e);
        }
    }
    Ok(())
}
