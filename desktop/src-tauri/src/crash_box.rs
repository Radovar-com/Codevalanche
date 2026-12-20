//! Local crash reports contain fixed categories, numbers and a bounded summary of known
//! events. Never copy log lines, panic payloads, arbitrary marker fields or profile paths.
//! The last session marker survives a hard exit. Its timer and final write share one lock.
//! The server error journal owns the session. All diagnostic IO is best effort.
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[path = "crash_diagnosis.rs"]
mod diagnosis;

const MARKER: &str = "session.json";
const BOX_DIR: &str = "crash-box";
/// Inspect at most this much per log and generation. No free text crosses into a report.
const TAIL_BYTES: u64 = 4096;
const MAX_MARKER_BYTES: u64 = 4096;
/// Boxes kept; the oldest go first.
const KEEP: usize = 10;
const LOGS: [&str; 3] = ["main.log", "run-trace.log", "server-errors.log"];

/// How often the marker is rewritten while the app runs.
const BEAT_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Session {
    logs: PathBuf,
    started: Value,
    closed: Arc<Mutex<bool>>,
}

fn session() -> Option<&'static Session> {
    super::crash_session()
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64)
}

/// Why the session before this one needs a box, from its marker. `None`: there was no session,
/// or it closed.
pub(crate) fn verdict(previous: Option<&Value>) -> Option<&'static str> {
    let marker = previous?;
    if !marker["startedAtMs"].is_u64()
        || marker.get("schema").is_some_and(|v| v != "codevalanche-session@1")
        || !marker["endedAtMs"].is_null()
    {
        return None;
    }
    Some("unclean_exit")
}

/// The last `max` bytes of a file, from the first whole line. A file that cannot be read is an
/// empty tail.
pub(crate) fn tail(path: &Path, max: u64) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let length = file.metadata().map_or(0, |metadata| metadata.len());
    let from = length.saturating_sub(max);
    if file.seek(SeekFrom::Start(from)).is_err() {
        return String::new();
    }
    let mut bytes = Vec::new();
    if file.take(max).read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    // Cut mid-file: the first line is a fragment, drop it.
    match (from > 0, text.find('\n')) {
        (true, Some(at)) => text[at + 1..].to_owned(),
        (true, None) => String::new(),
        _ => text.into_owned(),
    }
}

fn marker_summary(marker: &Value) -> Value {
    let mut clean = json!({});
    for key in ["startedAtMs", "lastBeatAtMs", "pid", "privateMb", "endedAtMs"] {
        if let Some(value) = marker[key].as_u64() {
            clean[key] = json!(value);
        }
    }
    if let Some(version) = marker["version"].as_str().filter(|v| {
        v.len() <= 32 && v.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'+'))
    }) {
        clean["version"] = json!(version);
    }
    clean
}

fn log_summary(path: &Path) -> String {
    let text = tail(path, TAIL_BYTES);
    if text.is_empty() {
        return String::new();
    }
    // A previous log can predate today's redaction rules. Values, paths and
    // identifiers are never interpolated, even in a legacy rotated file.
    let mut summary = format!("lines={}", text.lines().count());
    for name in ["studio.interactive", "process_memory", "main_thread_stall_begun",
        "studio page not responding", "studio document silent", "sidecar restart limit reached"] {
        if text.contains(name) {
            summary.push(' ');
            summary.push_str(name);
        }
    }
    summary
}

pub(crate) fn build_box(reason: &str, detail: Value, marker: Option<&Value>, logs: &Path, at_ms: u64) -> Value {
    let mut tails = serde_json::Map::new();
    for name in LOGS.into_iter().filter(|_| matches!(reason, "unclean_exit" | "panic" | "process_exit" | "page_process_failed")) {
        let live = log_summary(&logs.join(name));
        let rotated = logs.join(format!("{name}.1"));
        if reason == "unclean_exit" && rotated.exists() {
            tails.insert(format!("{name}.1"), json!(log_summary(&rotated)));
        }
        tails.insert(name.to_owned(), json!(live));
    }
    json!({
        "schema": "codevalanche-crash-box@1",
        "writtenAtMs": at_ms,
        "diagnosis": diagnosis::explain(reason, &detail, marker, logs, at_ms),
        "reason": reason,
        "detail": detail,
        "session": marker.map(marker_summary).unwrap_or(Value::Null),
        "logs": tails,
    })
}

/// A whole-file replace: a temporary file beside it, then a rename. Not a durability promise
/// (no fsync): a marker lost with the power is a missing box, never a wrong one.
fn replace(path: &Path, value: &Value) -> bool {
    let Ok(text) = serde_json::to_string(value) else { return false };
    codevalanche_fs_journal::atomic::write_atomic(
        path,
        text.as_bytes(),
        &codevalanche_fs_journal::atomic::AtomicWriteOptions::fast(),
        &codevalanche_fs_journal::FsLimits::default(),
    ).is_ok()
}

fn known_report(reason: &str) -> bool {
    matches!(reason, "unclean_exit" | "panic" | "page_process_failed" | "process_exit"
        | "page_stall" | "page_recovered" | "renderer_recovered" | "main_thread_stall" | "main_thread_recovered"
        | "engine_link_stall" | "engine_link_recovered")
}

fn report_order(path: &Path) -> Option<(u64, usize)> {
    let (stamp, suffix) = path.file_name()?.to_str()?.strip_suffix(".json")?.split_once('-')?;
    let (index, reason) = match suffix.split_once('-') {
        Some((index, reason)) => (index.parse::<usize>().ok()?, reason),
        None => (0, suffix),
    };
    if !known_report(reason) { return None; }
    Some((stamp.parse().ok()?, index))
}

fn write_box(logs: &Path, value: &Value, at_ms: u64) {
    let directory = logs.join(BOX_DIR);
    if fs::create_dir_all(&directory).is_err() {
        return;
    }
    let reason = value["reason"].as_str().unwrap_or("unknown");
    if !known_report(reason) { return; }
    // Reserve a distinct destination even if two processes fail on the same millisecond.
    // Keep the legacy name when it is free and the reason suffix for older readers.
    let mut saved = false;
    for index in 0..=KEEP {
        let name = if index == 0 { format!("{at_ms}-{reason}.json") }
            else { format!("{at_ms}-{index:02}-{reason}.json") };
        let path = directory.join(name);
        match codevalanche_fs_journal::atomic::create_new_handle(&path) {
            Ok(file) => drop(file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return,
        }
        saved = replace(&path, value);
        if !saved { let _ = fs::remove_file(path); }
        break;
    }
    if !saved { return; }
    let Ok(entries) = fs::read_dir(&directory) else { return };
    let mut names: Vec<_> = entries.flatten().filter_map(|entry| {
        let path = entry.path();
        Some((report_order(&path)?, path))
    }).collect();
    names.sort_unstable();
    for (_, old) in names.iter().take(names.len().saturating_sub(KEEP)) {
        let _ = fs::remove_file(old);
    }
}

/// At start, once the user-data folder exists: the box of a session that did not close, this
/// session's marker, a boot-log line when there was a box, and the beat thread (`session-beat`,
/// for the life of the process). The session goes to `server_error_journal::install`.
pub fn start(user_data: &Path) -> Option<Session> {
    let (found, session) = begin_session(user_data, env!("CARGO_PKG_VERSION"))?;
    if let Some(reason) = found {
        crate::logging::info("previous session did not close", Some(json!({ "reason": reason })));
    }
    let beating = session.clone();
    let _ = std::thread::Builder::new().name("session-beat".into()).spawn(move || loop {
        std::thread::sleep(BEAT_INTERVAL);
        beat(&beating, crate::proxy::slow_answers::private_bytes());
    });
    Some(session)
}

/// Writes the box of a session that did not close, then this session's marker. Answers the
/// reason of that box and the new session.
pub(crate) fn begin_session(user_data: &Path, version: &str) -> Option<(Option<&'static str>, Session)> {
    let logs = user_data.join("logs");
    if fs::create_dir_all(&logs).is_err() {
        return None;
    }
    let marker_path = logs.join(MARKER);
    let previous: Option<Value> = fs::File::open(&marker_path).ok().and_then(|file| {
        let mut bytes = Vec::new();
        file.take(MAX_MARKER_BYTES + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > MAX_MARKER_BYTES { return None; }
        serde_json::from_slice(&bytes).ok()
    });
    let found = verdict(previous.as_ref());
    let at_ms = now_ms();
    if let Some(reason) = found {
        write_box(&logs, &build_box(reason, Value::Null, previous.as_ref(), &logs, at_ms), at_ms);
    }
    let started = json!({
        "schema": "codevalanche-session@1",
        "startedAtMs": at_ms,
        "version": version,
        "pid": std::process::id(),
    });
    replace(&marker_path, &started);
    Some((found, Session { logs, started, closed: Arc::default() }))
}

fn marker_with(session: &Session, extra: &[(&str, Value)]) -> Value {
    let mut marker = session.started.clone();
    for (key, value) in extra {
        marker[*key] = value.clone();
    }
    marker
}

/// While the app runs (once a minute is enough): the time and the private memory, so a session
/// that dies leaves when it was last alive and how much it held.
fn beat(session: &Session, private_bytes: Option<u64>) {
    let Ok(closed) = session.closed.lock() else { return };
    if *closed { return; }
    let marker = marker_with(session, &[("lastBeatAtMs", json!(now_ms())), ("privateMb", json!(private_bytes.map(|bytes| bytes / (1024 * 1024))))]);
    replace(&session.logs.join(MARKER), &marker);
}

/// An end the app chose (a finished close, an update restart, a session end, an install at
/// quit): called from `logging::shutdown_file_logging`, the last step of every one of them.
/// After it the next start writes no box.
pub fn end_session() {
    let Some(session) = session() else { return };
    let Ok(mut closed) = session.closed.lock() else { return };
    *closed = true;
    let at_ms = now_ms();
    let marker = marker_with(session, &[("lastBeatAtMs", json!(at_ms)), ("endedAtMs", json!(at_ms))]);
    replace(&session.logs.join(MARKER), &marker);
}

/// Writes one box now, in `logs`, with this session's marker when there is one.
pub(crate) fn record_in(logs: &Path, started: Option<&Value>, reason: &str, detail: Value) {
    let at_ms = now_ms();
    write_box(logs, &build_box(reason, detail, started, logs, at_ms), at_ms);
}

fn record_now(reason: &str, detail: Value) {
    let Some(session) = session() else { return };
    record_in(&session.logs, Some(&session.started), reason, detail);
}

/// Transitions carry fixed counters. Only after an incident can a recent trace add context.
pub(crate) fn note_stall(reason: &'static str, detail: Value) {
    let Some(session) = session() else { return };
    if session.closed.lock().map_or(true, |closed| *closed) { return; }
    record_in(&session.logs, Some(&session.started), reason, detail);
}

pub(crate) fn panic_detail(_message: &str, location: Option<&str>, thread: &str) -> Value {
    let site = location.and_then(|site| {
        let mut parts = site.rsplitn(3, ':');
        let column = parts.next()?.parse::<u32>().ok()?;
        let line = parts.next()?.parse::<u32>().ok()?;
        let file = parts.next()?.rsplit(['/', '\\']).next()?;
        let file = if file.len() <= 64 && file.ends_with(".rs")
            && file.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.')) {
            file
        } else { "rust" };
        Some(format!("{file}:{line}:{column}"))
    });
    let worker = match thread {
        "main" | "tokio-runtime-worker" | "main-thread-watchdog" | "session-beat" => thread,
        _ => "worker",
    };
    json!({ "message": "rust_panic", "location": site, "thread": worker })
}

/// From the panic hook: the box is written before the process decides what a panic means.
pub fn note_panic(message: &str, location: Option<&str>, thread: &str) {
    record_now("panic", panic_detail(message, location, thread));
}

/// P28 (execution 36): a panic before the journal and its session exist (between the first log
/// line and `server_error_journal::install`) left nothing but stderr, and the next start saw the
/// previous session's clean close. It now writes its box straight into `<user data>/logs`.
pub fn note_boot_panic(user_data: &Path, message: &str, location: Option<&str>, thread: &str) {
    let mut detail = panic_detail(message, location, thread);
    detail["phase"] = json!("boot");
    record_in(&user_data.join("logs"), None, "panic", detail);
}

pub(crate) fn process_exit_detail(name: &str, code: i64) -> Value {
    json!({ "process": name, "exitCode": code })
}

/// A helper process (the engine's sidecar) that ended without being asked to.
pub fn note_process_exit(name: &str, code: i64) {
    record_now("process_exit", process_exit_detail(name, code));
}

pub(crate) fn page_process_detail(kind: &str, reason: Option<&str>, exit_code: Option<i32>, minidump_directory: Option<&str>) -> Value {
    json!({ "kind": kind, "reason": reason, "exitCode": exit_code, "minidumpDirectory": minidump_directory })
}

/// A WebView2 process of the window (the page's renderer, the GPU process) that ended.
#[cfg(any(test, target_os = "windows"))]
pub fn note_page_process_failed(
    kind: &str,
    reason: Option<&str>,
    exit_code: Option<i32>,
    dump_directory: Option<&Path>,
) {
    let relative_dump_directory = session()
        .and_then(|session| session.logs.parent())
        .and_then(|root| local_dump_directory(root, dump_directory?));
    record_now("page_process_failed", page_process_detail(kind, reason, exit_code, relative_dump_directory));
}

#[cfg(any(test, target_os = "windows"))]
fn local_dump_directory<'a>(profile: &Path, directory: &'a Path) -> Option<&'a str> {
    use std::path::Component;

    let relative = directory.strip_prefix(profile.join("webview2")).ok()?;
    if relative.as_os_str().is_empty() || !relative.components().all(|part| matches!(part, Component::Normal(_))) {
        return None;
    }
    directory.strip_prefix(profile).ok()?.to_str()
}

#[cfg(test)]
#[path = "crash_diagnosis_tests.rs"]
mod diagnosis_tests;

#[cfg(test)]
#[path = "crash_box_process_tests.rs"]
mod process_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn minidump_directory_stays_relative_to_the_profile() {
        let profile = Path::new(r"C:\qa\profile");
        let inside = profile.join(r"webview2\main-studio\EBWebView\Crashpad\reports");
        assert_eq!(local_dump_directory(profile, &inside), Some(r"webview2\main-studio\EBWebView\Crashpad\reports"));
        assert_eq!(local_dump_directory(profile, Path::new(r"C:\elsewhere\reports")), None);
        assert_eq!(local_dump_directory(profile, &profile.join(r"webview2\..\elsewhere")), None);
    }

    #[test]
    fn a_session_that_did_not_close_needs_a_box_and_a_closed_or_absent_one_does_not() {
        assert_eq!(verdict(None), None, "the first start ever");
        assert_eq!(verdict(Some(&json!({"startedAtMs": 1, "endedAtMs": 2}))), None, "a clean close");
        assert_eq!(verdict(Some(&json!({"startedAtMs": 1}))), Some("unclean_exit"));
        assert_eq!(verdict(Some(&json!({"startedAtMs": 1, "lastBeatAtMs": 9, "endedAtMs": null}))), Some("unclean_exit"));
        assert_eq!(verdict(Some(&json!("not a marker"))), None, "a damaged marker is not evidence of a crash");
    }

    #[test]
    fn a_tail_is_the_last_whole_lines_and_a_missing_file_is_empty() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("main.log");
        fs::write(&path, "first line\nsecond line\nthird line\n").unwrap();
        assert_eq!(tail(&path, 1024), "first line\nsecond line\nthird line\n", "a short file whole");
        assert_eq!(tail(&path, 16), "third line\n", "cut mid-line: the fragment is dropped");
        assert_eq!(tail(&directory.path().join("absent.log"), 16), "");
    }

    #[test]
    fn the_next_start_writes_the_box_of_a_session_that_died_and_none_after_a_clean_close() {
        let directory = tempfile::tempdir().unwrap();
        let logs = directory.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        fs::write(logs.join("main.log"), "boot\nstudio.interactive\nprocess_memory privateMb=2890\n").unwrap();
        let boxes = || fs::read_dir(logs.join(BOX_DIR)).map(|entries| entries.count()).unwrap_or(0);

        // A session that only began: the marker has no end.
        replace(&logs.join(MARKER), &json!({"startedAtMs": 100, "version": "1.1.77.2", "pid": 7, "lastBeatAtMs": 160, "privateMb": 2890}));
        let previous: Value = serde_json::from_slice(&fs::read(logs.join(MARKER)).unwrap()).unwrap();
        let reason = verdict(Some(&previous)).unwrap();
        write_box(&logs, &build_box(reason, Value::Null, Some(&previous), &logs, 200), 200);
        assert_eq!(boxes(), 1);
        let written: Value = serde_json::from_slice(&fs::read(logs.join(BOX_DIR).join("200-unclean_exit.json")).unwrap()).unwrap();
        assert_eq!(written["reason"], "unclean_exit");
        assert_eq!(written["session"]["privateMb"], 2890, "how much it held when it last beat");
        assert_eq!(written["session"]["lastBeatAtMs"], 160, "when it was last alive");
        assert_eq!(written["logs"]["main.log"], "lines=3 studio.interactive process_memory");
        assert_eq!(written["logs"]["run-trace.log"], "", "a log that does not exist is an empty tail");

        // A session that closed: nothing more is written.
        replace(&logs.join(MARKER), &json!({"startedAtMs": 300, "endedAtMs": 400}));
        let closed: Value = serde_json::from_slice(&fs::read(logs.join(MARKER)).unwrap()).unwrap();
        assert_eq!(verdict(Some(&closed)), None);
        assert_eq!(boxes(), 1);
    }

    #[test]
    fn a_start_after_a_session_that_did_not_close_writes_its_box() {
        let directory = tempfile::tempdir().unwrap();
        let boxes = || fs::read_dir(directory.path().join("logs").join(BOX_DIR)).map(|entries| entries.count()).unwrap_or(0);

        let (found, first) = begin_session(directory.path(), "1.1.78.2").unwrap();
        assert_eq!(found, None, "the first start ever writes no box");
        assert_eq!(boxes(), 0);
        beat(&first, Some(3 * 1024 * 1024 * 1024));

        // The process dies here: no end_session. The next start finds the open marker.
        let (found, _second) = begin_session(directory.path(), "1.1.78.2").unwrap();
        assert_eq!(found, Some("unclean_exit"));
        assert_eq!(boxes(), 1, "one box for the session that died");
        let written = fs::read_dir(directory.path().join("logs").join(BOX_DIR)).unwrap().next().unwrap().unwrap().path();
        let written: Value = serde_json::from_slice(&fs::read(written).unwrap()).unwrap();
        assert_eq!(written["reason"], "unclean_exit");
        assert_eq!(written["session"]["privateMb"], 3072, "the box keeps what the dead session last said");
    }

    /// P28 (execution 36): every row of `config/desktop-incidents.json` is provoked through the
    /// function that records it, and leaves its cause and its artifact. A row whose trigger this
    /// table does not know fails, so the inventory cannot name an incident nothing produces.
    #[test]
    fn every_inventoried_incident_leaves_its_cause_and_artifact() {
        let inventory: Value = serde_json::from_str(include_str!("../../../config/desktop-incidents.json")).unwrap();
        let rows = inventory["incidente"].as_array().unwrap();
        assert!(rows.len() >= 10, "the inventory lost its rows");
        for row in rows {
            let id = row["id"].as_str().unwrap();
            let artifact = &row["artefact"];
            let directory = tempfile::tempdir().unwrap();
            let user_data = directory.path();
            let logs = user_data.join("logs");
            fs::create_dir_all(&logs).unwrap();
            fs::write(logs.join("main.log"), "boot\nprocess_memory the last line before the incident\n").unwrap();
            let (_, session) = begin_session(user_data, "1.1.78.2").unwrap();
            let started = session.started.clone();
            let mut line: Option<Value> = None;
            match row["declansator"].as_str().unwrap() {
                "note_panic" => record_in(&logs, Some(&started), "panic", panic_detail("boom", Some("src/a.rs:1:1"), "main")),
                "note_boot_panic" => note_boot_panic(user_data, "boom at boot", Some("src/lib.rs:9:9"), "main"),
                "note_process_exit" => record_in(&logs, Some(&started), "process_exit", process_exit_detail("sidecar", -1073741819)),
                "note_page_process_failed" => record_in(&logs, Some(&started), "page_process_failed",
                    page_process_detail(row["fel"].as_str().unwrap(), Some("crashed"), Some(-1), Some("webview2/main-studio/EBWebView/Crashpad/reports"))),
                "window_pending" => record_in(&logs, Some(&started), "main_thread_stall", json!({"lateMs": 2100})),
                "window_returned" => record_in(&logs, Some(&started), "main_thread_recovered", json!({"stalledMs": 5100})),
                "listener_stall" => record_in(&logs, Some(&started), "engine_link_stall",
                    crate::proxy::engine_link::detail("listener", Duration::from_secs(15))),
                "listener_closed" => record_in(&logs, Some(&started), "engine_link_stall",
                    crate::proxy::engine_link::detail("listener_closed", Duration::from_secs(15))),
                "publisher_stall" => record_in(&logs, Some(&started), "engine_link_stall",
                    crate::proxy::engine_link::detail("publisher", Duration::from_secs(15))),
                "link_restored" => record_in(&logs, Some(&started), "engine_link_recovered",
                    crate::proxy::engine_link::detail("publisher", Duration::from_secs(18))),
                "page_stall" => {
                    let detail = crate::window::page_watchdog::page_detail(Duration::from_secs(15), &json!({"heapMb": 37}));
                    record_in(&logs, Some(&started), "page_stall", detail);
                }
                "page_recovered" => {
                    let detail = crate::window::page_watchdog::page_detail(Duration::from_secs(18), &json!({"longTaskMaxMs": 16000}));
                    record_in(&logs, Some(&started), "page_recovered", detail);
                }
                "main_thread_stall" => {
                    line = Some(crate::main_thread_watchdog::witnessed_stall("open_project"));
                }
                "unclean_start" => {
                    beat(&session, Some(2 * 1024 * 1024 * 1024));
                    begin_session(user_data, "1.1.78.2").unwrap();
                }
                "unclean_start_rotated" => {
                    beat(&session, Some(1024 * 1024 * 1024));
                    // The next start's logging rotated the full main.log before the box was written.
                    fs::rename(logs.join("main.log"), logs.join("main.log.1")).unwrap();
                    fs::write(logs.join("main.log"), "boot\n").unwrap();
                    begin_session(user_data, "1.1.78.2").unwrap();
                }
                "clean_close" => {
                    let marker = marker_with(&session, &[("endedAtMs", json!(now_ms()))]);
                    replace(&logs.join(MARKER), &marker);
                    begin_session(user_data, "1.1.78.2").unwrap();
                }
                other => panic!("{id}: no trigger for `{other}`"),
            }
            let boxes: Vec<PathBuf> = fs::read_dir(logs.join(BOX_DIR))
                .map(|entries| entries.map(|entry| entry.unwrap().path()).collect())
                .unwrap_or_default();
            match artifact["tip"].as_str().unwrap() {
                "nimic" => assert!(boxes.is_empty(), "{id}: a clean close leaves no box: {boxes:?}"),
                "linie" => {
                    let details = line.unwrap_or_else(|| panic!("{id}: no {} line", artifact["motiv"]));
                    for field in artifact["campuri"].as_array().unwrap() {
                        assert!(!details[field.as_str().unwrap()].is_null(), "{id}: the line lacks {field}: {details}");
                    }
                }
                "cutie" => {
                    let reason = artifact["motiv"].as_str().unwrap();
                    assert_eq!(boxes.len(), 1, "{id}: one box: {boxes:?}");
                    assert!(boxes[0].to_string_lossy().ends_with(&format!("-{reason}.json")), "{id}: {boxes:?}");
                    let written: Value = serde_json::from_slice(&fs::read(&boxes[0]).unwrap()).unwrap();
                    assert_eq!(written["reason"], reason, "{id}: the cause");
                    for key in ["stage", "cause", "operation", "confidence"] {
                        assert!(written["diagnosis"][key].is_string(), "{id}: missing {key}");
                    }
                    for field in artifact["campuri"].as_array().unwrap() {
                        let field = field.as_str().unwrap();
                        let value = match field.split_once('.') {
                            Some(("session", rest)) => &written["session"][rest],
                            Some(("logs", rest)) => &written["logs"][rest],
                            _ => &written["detail"][field],
                        };
                        assert!(!value.is_null() && value != "", "{id}: the box lacks {field}: {written}");
                    }
                    if field_in(artifact, "logs.main.log.1") || field_in(artifact, "logs.main.log") {
                        let logs_text = written["logs"].to_string();
                        assert!(logs_text.contains("process_memory") && !logs_text.contains("the last line"), "{id}: event only: {logs_text}");
                    }
                }
                other => panic!("{id}: unknown artifact kind {other}"),
            }
        }
    }

    fn field_in(artifact: &Value, field: &str) -> bool {
        artifact["campuri"].as_array().is_some_and(|fields| fields.iter().any(|f| f == field))
    }

    #[test]
    fn concurrent_reports_keep_the_first_claim_and_each_payload() {
        let directory = tempfile::tempdir().unwrap();
        let logs = directory.path();
        let boxes = logs.join(BOX_DIR);
        fs::create_dir(&boxes).unwrap();
        fs::write(boxes.join("123-panic.json"), b"reserved").unwrap();
        let ready = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for id in [1, 2] {
                let ready = &ready;
                scope.spawn(move || {
                    ready.wait();
                    write_box(logs, &json!({"reason":"panic", "id":id}), 123);
                });
            }
        });
        assert_eq!(fs::read(boxes.join("123-panic.json")).unwrap(), b"reserved");
        let mut ids = ["123-01-panic.json", "123-02-panic.json"].map(|name| {
            let bytes = fs::read(boxes.join(name)).unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()["id"].as_u64().unwrap()
        });
        ids.sort();
        assert_eq!(ids, [1, 2]);
    }

    #[test]
    fn only_the_newest_boxes_are_kept() {
        let directory = tempfile::tempdir().unwrap();
        let logs = directory.path().join("logs");
        for at in 1..=(KEEP as u64 + 3) {
            // Same width, so the names sort by time.
            let at_ms = 1_000 + at;
            write_box(&logs, &build_box("panic", Value::Null, None, &logs, at_ms), at_ms);
        }
        let mut names: Vec<String> = fs::read_dir(logs.join(BOX_DIR))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEEP);
        assert_eq!(names.first().unwrap(), "1004-panic.json", "the three oldest went");
    }
}
