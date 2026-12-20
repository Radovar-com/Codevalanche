//! Owner, 8 Nov 2026: "Your AIs" and the whole app felt slow while agents
//! ran, and nothing in main.log said which answers were slow. Every answer
//! whose headers took `SLOW_ANSWER_FLOOR` or longer now writes one
//! `proxy_answer_slow` line, so the next slow moment names its route.
//! A slow page with no such line is then known to be slow in the window
//! itself, not in the shell.
use http::Method;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Removes a route's own marks from its answer: whether it held the answer on
/// purpose, and its step times (`answer_steps`). Both are for the slow line only.
pub(super) fn take_route_marks(headers: &mut http::HeaderMap) -> (bool, Option<String>) {
    let held = headers.remove(codevalanche_projects::http::HELD_HEADER).is_some();
    let steps = headers.remove(codevalanche_projects::answer_steps::STEPS_HEADER)
        .and_then(|value| value.to_str().ok().map(str::to_owned));
    (held, steps)
}

/// An answer whose headers took at least this long is written to main.log.
pub(crate) const SLOW_ANSWER_FLOOR: Duration = Duration::from_millis(1_000);

/// The path as main.log may carry it: plain lowercase words stay, anything
/// else (an id, a file name, a hash) becomes `*`, so diagnostics bundles never
/// carry a workspace, conversation or run id. A static file keeps only its
/// extension.
pub(crate) fn slow_answer_path_label(kind: &str, path: &str) -> String {
    if kind == "static" {
        let extension = path.rsplit('/').next().and_then(|name| name.rsplit_once('.')).map(|(_, ext)| ext).unwrap_or("");
        let extension = if !extension.is_empty() && extension.len() <= 8 && extension.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) { extension } else { "*" };
        return format!("static:.{extension}");
    }
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .take(8)
        .map(|segment| {
            if segment.len() <= 32 && segment.bytes().all(|b| b.is_ascii_lowercase() || b == b'-' || b == b'_') { segment } else { "*" }
        })
        .collect();
    format!("/{}", segments.join("/"))
}

/// `held`: the route held the answer on purpose (n10 H3.3, a long poll such
/// as a browser agent's 25 s command read); it is never slow.
///
/// `steps`: how long each step of the answer took, when its route timed them
/// (`codevalanche_projects::answer_steps`, 28 Nov 2026: a project deletion
/// held the app 54 s and the line said only the total).
pub(super) fn log_slow_answer(kind: &str, method: &Method, path: &str, status: u16, elapsed: Duration, held: bool, steps: Option<String>) {
    let Some(mut line) = slow_answer_line(kind, method, path, status, elapsed, held) else {
        return;
    };
    with_steps(&mut line, steps);
    let Some(also_slow) = SLOW_LINES.due(&format!("{} {}", method.as_str(), line["path"].as_str().unwrap_or("")), Instant::now()) else {
        return;
    };
    // Slow answers on this path that were not written since its last line.
    line["alsoSlowSinceLastLine"] = serde_json::json!(also_slow);
    crate::logging::info("proxy_answer_slow", Some(line));
}

/// Adds the route's own step times (`name:ms,…`, fixed words only) to a slow line.
pub(crate) fn with_steps(line: &mut serde_json::Value, steps: Option<String>) {
    if let Some(steps) = steps.filter(|s| s.len() <= 512) {
        line["steps"] = serde_json::json!(steps);
    }
}

/// The `proxy_answer_slow` line of an answer, `None` when it is not slow.
pub(crate) fn slow_answer_line(kind: &str, method: &Method, path: &str, status: u16, elapsed: Duration, held: bool) -> Option<serde_json::Value> {
    if held || elapsed < SLOW_ANSWER_FLOOR {
        return None;
    }
    Some(serde_json::json!({
        "kind": kind,
        "method": method.as_str(),
        "path": slow_answer_path_label(kind, path),
        "status": status,
        "elapsedMs": elapsed.as_millis() as u64,
    }))
}

/// Owner, 9 Nov 2026 (1.1.38 at 2.8 GB, from 1.0 GB within two minutes of
/// boot, with no line naming why): an answer during which this process's
/// private memory grew by `MEMORY_GROWTH_FLOOR` or more writes one
/// `proxy_answer_memory` line, so the next build names the route that holds
/// it. Answers overlap, so a line is a lead, not a proof.
pub(crate) const MEMORY_GROWTH_FLOOR: u64 = 64 * 1024 * 1024;

/// This process's private bytes (committed memory no other process shares).
#[cfg(windows)]
pub(crate) fn private_bytes() -> Option<u64> {
    #[repr(C)]
    #[derive(Default)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        private_usage: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
    }
    let mut counters = Counters { cb: std::mem::size_of::<Counters>() as u32, ..Default::default() };
    // SAFETY: the pseudo handle needs no closing; `counters` is a
    // PROCESS_MEMORY_COUNTERS_EX of the size `cb` names.
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
    (ok != 0).then_some(counters.private_usage as u64)
}

#[cfg(not(windows))]
pub(crate) fn private_bytes() -> Option<u64> {
    None
}

static MEMORY_LINES: SlowLines = SlowLines { last: Mutex::new(None) };

/// The `proxy_answer_memory` details when this answer grew the process by
/// the floor or more, `None` otherwise.
pub(crate) fn answer_memory_details(kind: &str, method: &Method, path: &str, before: Option<u64>, after: Option<u64>) -> Option<serde_json::Value> {
    let (before, after) = (before?, after?);
    let grew = after.checked_sub(before).filter(|grew| *grew >= MEMORY_GROWTH_FLOOR)?;
    const MB: u64 = 1024 * 1024;
    Some(serde_json::json!({
        "kind": kind,
        "method": method.as_str(),
        "path": slow_answer_path_label(kind, path),
        "beforeMb": before / MB,
        "afterMb": after / MB,
        "grewMb": grew / MB,
    }))
}

pub(super) fn log_answer_memory(kind: &str, method: &Method, path: &str, before: Option<u64>) {
    let Some(details) = answer_memory_details(kind, method, path, before, private_bytes()) else {
        return;
    };
    let key = format!("{} {}", method.as_str(), details["path"].as_str().unwrap_or(""));
    if let Some(also) = MEMORY_LINES.due(&key, Instant::now()) {
        let mut details = details;
        details["alsoSinceLastLine"] = also.into();
        crate::logging::info("proxy_answer_memory", Some(details));
    }
}

/// Seconds after boot at which `process_memory` lines are written: the
/// private memory a person sees in Task Manager, over the first half hour.
pub(crate) const BOOT_MEMORY_SAMPLES_S: [u64; 7] = [10, 30, 60, 120, 300, 600, 1800];

/// Starts one thread that writes the boot memory samples, then ends.
pub(crate) fn start_boot_memory_samples() {
    let started = Instant::now();
    let _ = std::thread::Builder::new().name("boot-memory-samples".into()).spawn(move || {
        for at in BOOT_MEMORY_SAMPLES_S {
            std::thread::sleep(Duration::from_secs(at).saturating_sub(started.elapsed()));
            let Some(private) = private_bytes() else { return };
            crate::logging::info(
                "process_memory",
                Some(serde_json::json!({ "afterBootS": at, "privateMb": private / (1024 * 1024) })),
            );
        }
    });
}

/// One line per method and path in this interval: a route that is slow on
/// every poll names itself once a minute, with a count, not once a request.
pub(crate) const SLOW_LINE_INTERVAL: Duration = Duration::from_secs(60);
/// Paths remembered at once; past it the table starts over (labels are
/// starred, so there are few distinct ones).
const SLOW_LINE_PATHS: usize = 256;

static SLOW_LINES: SlowLines = SlowLines { last: Mutex::new(None) };

pub(crate) struct SlowLines {
    last: Mutex<Option<HashMap<String, (Instant, u64)>>>,
}

impl SlowLines {
    #[cfg(test)]
    pub(crate) fn new() -> Self {
        Self { last: Mutex::new(None) }
    }

    /// `Some(skipped)` when a line is due for `key` now, with how many slow
    /// answers on it were skipped since its last line; `None` when one was
    /// written less than `SLOW_LINE_INTERVAL` ago (that answer is counted).
    pub(crate) fn due(&self, key: &str, now: Instant) -> Option<u64> {
        let mut guard = self.last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let table = guard.get_or_insert_with(HashMap::new);
        if let Some((at, skipped)) = table.get_mut(key) {
            if now.saturating_duration_since(*at) < SLOW_LINE_INTERVAL {
                *skipped += 1;
                return None;
            }
            let count = *skipped;
            *at = now;
            *skipped = 0;
            return Some(count);
        }
        if table.len() >= SLOW_LINE_PATHS {
            table.clear();
        }
        table.insert(key.to_owned(), (now, 0));
        Some(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_file_names_never_reach_the_log() {
        assert_eq!(
            slow_answer_path_label("native", "/api/codevalanche-desktop/agent/runs/run_2f4e89bb28deb687/events/stream"),
            "/api/codevalanche-desktop/agent/runs/*/events/stream"
        );
        assert_eq!(slow_answer_path_label("native", "/api/codevalanche/auth/session"), "/api/codevalanche/auth/session");
        assert_eq!(slow_answer_path_label("static", "/_next/static/chunks/8121-3f0a9c.js"), "static:.js");
        assert_eq!(slow_answer_path_label("static", "/studio"), "static:.*");
    }

    #[test]
    fn a_path_that_is_slow_on_every_poll_writes_once_a_minute_with_a_count() {
        let lines = SlowLines::new();
        let start = Instant::now();
        assert_eq!(lines.due("GET /api/x", start), Some(0));
        assert_eq!(lines.due("GET /api/x", start + Duration::from_secs(5)), None);
        assert_eq!(lines.due("GET /api/x", start + Duration::from_secs(30)), None);
        assert_eq!(lines.due("GET /api/y", start + Duration::from_secs(30)), Some(0), "another path has its own line");
        assert_eq!(lines.due("GET /api/x", start + SLOW_LINE_INTERVAL), Some(2), "the skipped answers are counted");
        assert_eq!(lines.due("GET /api/x", start + SLOW_LINE_INTERVAL + Duration::from_secs(1)), None);
    }

    #[test]
    fn an_answer_that_grows_the_process_by_the_floor_is_named_without_its_ids() {
        const MB: u64 = 1024 * 1024;
        let path = "/api/codevalanche-desktop/agent/runs/run_2f4e89bb28deb687";
        let grown = answer_memory_details("native", &Method::GET, path, Some(1000 * MB), Some(1064 * MB)).unwrap();
        assert_eq!(grown["path"], "/api/codevalanche-desktop/agent/runs/*");
        assert_eq!((grown["beforeMb"].as_u64(), grown["afterMb"].as_u64(), grown["grewMb"].as_u64()), (Some(1000), Some(1064), Some(64)));
        assert!(answer_memory_details("native", &Method::GET, path, Some(1000 * MB), Some(1063 * MB)).is_none());
        assert!(answer_memory_details("native", &Method::GET, path, Some(1000 * MB), Some(900 * MB)).is_none(), "shrinking is not growth");
        assert!(answer_memory_details("native", &Method::GET, path, None, Some(2000 * MB)).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn private_bytes_follow_a_large_allocation() {
        let before = private_bytes().unwrap();
        let held = vec![1u8; 128 * 1024 * 1024];
        let after = private_bytes().unwrap();
        assert!(after >= before + 100 * 1024 * 1024, "{before} -> {after}");
        drop(held);
    }

    #[test]
    fn only_an_answer_at_or_above_the_floor_is_slow() {
        assert_eq!(SLOW_ANSWER_FLOOR, Duration::from_millis(1_000));
        // Below the floor nothing is written; the call must simply return.
        log_slow_answer("native", &Method::GET, "/api/x", 200, Duration::from_millis(999), false, None);
    }

    /// 28 Nov 2026: the slow line of a project deletion names each step's time.
    #[test]
    fn a_slow_line_carries_the_steps_its_route_timed() {
        let mut line = slow_answer_line("native", &Method::DELETE, "/api/codevalanche/workspaces/cws_1", 200, Duration::from_secs(54), false).unwrap();
        with_steps(&mut line, Some("registry_lock:0,quiesce_project:51000,remove_files:3000".into()));
        assert_eq!(line["steps"], "registry_lock:0,quiesce_project:51000,remove_files:3000");
        let mut plain = slow_answer_line("native", &Method::GET, "/api/x", 200, Duration::from_secs(2), false).unwrap();
        with_steps(&mut plain, None);
        assert!(plain.get("steps").is_none());
        with_steps(&mut plain, Some("x".repeat(513)));
        assert!(plain.get("steps").is_none(), "an oversized value is never written");
    }

    #[test]
    fn a_routes_marks_are_taken_off_its_answer() {
        let mut headers = http::HeaderMap::new();
        headers.insert(codevalanche_projects::http::HELD_HEADER, http::HeaderValue::from_static("1"));
        headers.insert(codevalanche_projects::answer_steps::STEPS_HEADER, http::HeaderValue::from_static("registry_lock:3"));
        headers.insert("content-type", http::HeaderValue::from_static("application/json"));
        assert_eq!(take_route_marks(&mut headers), (true, Some("registry_lock:3".to_owned())));
        assert_eq!(headers.len(), 1, "only the answer's own headers leave the shell");
        assert_eq!(take_route_marks(&mut headers), (false, None));
    }

    /// n10 H3.3 (H3, test 06): an answer its route held on purpose (a browser
    /// agent's 25 s command read) writes no slow line; the same answer not
    /// held does.
    #[test]
    fn n10_h3_06_long_poll_not_logged_as_slow() {
        let path = "/api/workspaces/ws_1/conversations/c_1/browser-agent";
        let held = slow_answer_line("native", &Method::GET, path, 200, Duration::from_secs(25), true);
        assert!(held.is_none(), "{held:?}");
        let slow = slow_answer_line("native", &Method::GET, path, 200, Duration::from_secs(25), false).expect("a slow answer");
        assert_eq!(slow["elapsedMs"], 25_000);
        assert!(slow_answer_line("native", &Method::GET, path, 200, Duration::from_millis(999), false).is_none());
    }
}
