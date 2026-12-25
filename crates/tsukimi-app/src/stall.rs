//! A record of moments when Tsukimi itself stopped running, to tell a
//! stall of Tsukimi apart from a stall of the whole PC when the screen
//! freezes. A thread wakes four times a second; when a wake comes more
//! than a second late, the time and the delay go to `stall.log` in the
//! data folder (kept small). Cheap: one sleep per wake.

use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TICK: Duration = Duration::from_millis(250);
const LATE: Duration = Duration::from_millis(1000);
const MAX_BYTES: u64 = 64 * 1024;

pub fn watch(log: PathBuf) {
    std::thread::spawn(move || loop {
        let t = Instant::now();
        std::thread::sleep(TICK);
        let took = t.elapsed();
        if took > TICK + LATE {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            if std::fs::metadata(&log).map(|m| m.len() > MAX_BYTES).unwrap_or(false) {
                let _ = std::fs::rename(&log, log.with_extension("old.log"));
            }
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
                let _ = writeln!(f, "{now}\tlate_ms={}", (took - TICK).as_millis());
            }
        }
    });
}
