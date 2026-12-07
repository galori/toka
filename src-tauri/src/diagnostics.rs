//! A small always-on log for "the app did not answer my key press" reports.
//!
//! It records only timing and focus facts: command durations, UI-thread
//! stalls, and key names that arrived late or went unused outside text fields.
//! It sits beside the search log, so Reset removes it with the rest.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 1_000_000;
const MAX_DETAIL: usize = 300;
/// A command slower than this is worth a line, wherever it ran.
const SLOW_COMMAND: Duration = Duration::from_millis(100);
/// A UI thread that answers later than this is a stall a viewer can feel.
const STALL: Duration = Duration::from_millis(200);
const PROBE_EVERY: Duration = Duration::from_millis(250);

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static WRITE_LOCK: Mutex<()> = Mutex::new(());

pub fn log_path() -> PathBuf {
    toka_search::search_log::SearchLogger::system_path().with_file_name("toka-diagnostics.log")
}

pub fn init() {
    let _ = LOG_PATH.set(log_path());
}

fn format_line(seconds: f64, pid: u32, kind: &str, detail: &str) -> String {
    let detail: String = detail
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(MAX_DETAIL)
        .collect();
    let kind: String = kind
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(40)
        .collect();
    format!("{seconds:.3} pid={pid} {kind} {detail}\n")
}

fn append(path: &std::path::Path, line: &str) {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::metadata(path).is_ok_and(|meta| meta.len() > MAX_BYTES) {
        let _ = fs::rename(path, path.with_extension("log.1"));
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Never fails and never blocks on anything but the file append.
pub fn log(kind: &str, detail: &str) {
    let Some(path) = LOG_PATH.get() else { return };
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64();
    append(
        path,
        &format_line(seconds, std::process::id(), kind, detail),
    );
}

/// Runs `work` and logs it when it was slow.
pub fn timed<T>(name: &str, work: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let result = work();
    let elapsed = started.elapsed();
    if elapsed >= SLOW_COMMAND {
        log(
            "slow-command",
            &format!("{name} took {} ms", elapsed.as_millis()),
        );
    }
    result
}

/// Logs on drop, for commands with many early returns.
pub struct Timing {
    name: &'static str,
    started: Instant,
}

impl Timing {
    pub fn start(name: &'static str) -> Self {
        Self {
            name,
            started: Instant::now(),
        }
    }
}

impl Drop for Timing {
    fn drop(&mut self) {
        let elapsed = self.started.elapsed();
        if elapsed >= SLOW_COMMAND {
            log(
                "slow-command",
                &format!("{} took {} ms", self.name, elapsed.as_millis()),
            );
        }
    }
}

/// Posts a no-op to the UI thread every quarter second and logs how late it
/// ran. A stall here is a moment when no key press could have been handled.
pub fn watch_ui_thread(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(PROBE_EVERY);
        let (sender, receiver) = std::sync::mpsc::channel();
        let posted = Instant::now();
        if app
            .run_on_main_thread(move || {
                let _ = sender.send(posted.elapsed());
            })
            .is_err()
        {
            return;
        }
        match receiver.recv_timeout(Duration::from_secs(60)) {
            Ok(late) if late >= STALL => {
                log(
                    "ui-stall",
                    &format!("UI thread answered {} ms late", late.as_millis()),
                );
            }
            Ok(_) => {}
            Err(_) => log("ui-stall", "UI thread did not answer for 60 s"),
        }
    });
}

/// Events the page reports about itself: late keys, unused keys, focus
/// changes, and its own event-loop lag.
#[tauri::command(async)]
pub fn log_diagnostics(entries: Vec<(String, String)>) {
    for (kind, detail) in entries.into_iter().take(200) {
        log(&format!("web.{kind}"), &detail);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_removes_the_folder_that_holds_the_diagnostics_log() {
        let folder = log_path().parent().unwrap().to_path_buf();
        assert!(toka_search::search_log::reset_paths()
            .iter()
            .any(|target| target.recursive && target.path == folder));
    }

    #[test]
    fn lines_are_single_line_and_bounded() {
        let line = format_line(1.5, 7, "web.key\nx", &"a\nb".repeat(500));
        assert_eq!(line.matches('\n').count(), 1);
        assert!(line.len() < 400);
        assert!(line.starts_with("1.500 pid=7 web.keyx "));
    }

    #[test]
    fn the_log_rotates_past_its_size_cap() {
        let directory = std::env::temp_dir().join(format!("toka-diag-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        let path = directory.join("toka-diagnostics.log");
        fs::create_dir_all(&directory).unwrap();
        fs::write(&path, vec![b'x'; (MAX_BYTES + 1) as usize]).unwrap();
        append(&path, "fresh\n");
        assert_eq!(fs::read_to_string(&path).unwrap(), "fresh\n");
        assert!(directory.join("toka-diagnostics.log.1").exists());
        let _ = fs::remove_dir_all(&directory);
    }
}
