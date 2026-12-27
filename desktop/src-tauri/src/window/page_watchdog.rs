//! The Studio page's heartbeat: when the page stops answering, main.log says
//! how long it stopped and numeric resource counters. Never echo the raw note.
//!
//! WHAT WAS MEASURED (installed 1.1.54, 10 Nov 2026): the ✕ did nothing and
//! the window stayed open with "Reconnecting…" on screen. main.log had only
//! "close question not answered; closing" after 3000 ms: the page was frozen,
//! and nothing said what it was doing when it froze.
//!
//! THE HEARTBEAT. While the Studio page is mounted it sends a beat every few
//! seconds through `windowControls.pageHeartbeat`, carrying a small note:
//! the route, whether the tab is visible, the long tasks since the last beat,
//! the JS heap, the DOM size and the last thing the person pressed. The shell
//! keeps only the latest note.
//!
//! A beat also carries which voice read each reply since the last one
//! (`voiceReads`); the shell logs those at once as "voice read".
//!
//! THE WATCHDOG. A shell thread looks every [`CHECK_EVERY`]. When the window
//! is on screen and no beat came for [`SILENCE_LIMIT`], it logs
//! "studio page not responding" once. The recovery records the time and counters
//! including the long task. The local reports omit routes, ids and user text.
//!
//! IT NEVER ACCUSES A PAGE THAT CANNOT BEAT: while the window is hidden or
//! minimized the webview may throttle timers, so that time is excused; a page
//! that is being replaced (reload, navigation) has no beat until the new page
//! mounts; a heartbeat that unmounts says `{ stopped: true }`; a page that
//! never beat is never watched.
//!
//! THE DOCUMENT THAT NEVER SPOKE (27 Nov 2026, 1.1.76 candidate). Once in 257
//! loads the Studio document finished loading after the guest choice and the
//! page then made no call at all: a black window for half a minute, and
//! main.log said nothing, because "a page that never beat is never watched".
//! A Studio document that finished loading now has [`FIRST_WORD_LIMIT`] to say
//! anything through this door: a beat, or `{ mounted: true }` from the Studio
//! chrome's first effect. An error report is logged but does not count: a page
//! that threw and stayed black is still silent. Past that, on screen, the shell
//! logs "studio document silent" ONCE for that document. It only says so; it
//! reloads nothing, because the cause is not known yet.
//!
//! WHAT THE PAGE COULD NOT LOAD OR DID NOT CATCH. The bridge reports the
//! window's `error` events (a script or stylesheet that failed to load
//! included) and `unhandledrejection` as `{ pageError: … }`; the shell logs
//! each as "studio page error". Neither note is a beat: a page is watched for
//! freezing only once its heartbeat has mounted.
//!
//! A SHELL OPERATION, NOT A DesktopHost CONTRACT METHOD, like the close gate:
//! `window_page_heartbeat` is published on the bridge's `windowControls`,
//! enumerated in `build.rs` and `permissions/desktop-host.toml`, and guarded
//! by `authorize_studio_caller`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::commands::shell_reply::{Flag, Health, Heartbeat, Refused};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};

use crate::commands::ShellState;
use crate::host_bridge::authorize_studio_caller;

/// The one command this module registers.
pub const PAGE_WATCHDOG_COMMANDS: &[&str] = &["window_page_heartbeat"];

/// How long a page on screen may stay silent before the log says so. The page
/// beats every 5 s, so this is three missed beats.
pub const SILENCE_LIMIT: Duration = Duration::from_secs(15);

/// How often the shell looks.
pub const CHECK_EVERY: Duration = Duration::from_secs(5);

/// How long a Studio document that finished loading may say nothing at all.
/// A healthy page makes its first call well under a second after it loads.
pub const FIRST_WORD_LIMIT: Duration = Duration::from_secs(10);

/// The largest note the shell keeps; a bigger one is replaced by its size.
pub const NOTE_LIMIT_BYTES: usize = 4096;

/// What a beat or a look found worth logging.
#[derive(Debug, Clone, PartialEq)]
pub enum WatchEvent {
    Nothing,
    /// The page on screen stopped beating; `note` is its last word.
    Silent { silent_for: Duration, note: Value },
    /// The page beats again after a reported silence; `note` is the new beat.
    Back { silent_for: Duration, note: Value },
    RendererBack { after: Duration, page: Box<WatchEvent> },
    /// A Studio document finished loading and the page never said a word.
    SilentDocument { silent_for: Duration },
}

#[derive(Debug, Default)]
struct Watch {
    renderer_lost: Option<(u64, Instant)>,
    last_fault: Option<(Instant, &'static str)>,
    webview_reported: bool,
    on_screen: bool,
    last_check: Option<Instant>,
    last_beat: Option<Instant>,
    note: Value,
    reported_since: Option<Instant>,
    /// A Studio document finished loading at this instant and the page has
    /// not said anything since.
    awaiting_first_word: Option<Instant>,
    /// The number the shell gave the current Studio document when it finished
    /// loading (`window.__codevalancheStudioDocument`). Only a ready word that
    /// names it proves an update healthy (audit 3 Dec 2026, P1, and Astra's
    /// review: the welcome screen, or the document the Guest choice reloads, is
    /// not a working Studio, and a late word from a replaced document proves
    /// nothing).
    document: Option<u64>,
    health_written: bool,
    choice_written: bool,
}

/// The shell's memory of the page's last beat.
#[derive(Debug, Default)]
pub struct StudioPageWatchdog {
    watch: Mutex<Watch>,
    looking: AtomicBool,
    /// Studio documents finished in this process (each one's number).
    documents: std::sync::atomic::AtomicU64,
}

/// Only an object crosses, and only up to [`NOTE_LIMIT_BYTES`].
pub fn bounded_note(note: Value) -> Value {
    if !note.is_object() {
        return json!({ "unreadable": true });
    }
    let size = note.to_string().len();
    if size > NOTE_LIMIT_BYTES {
        return json!({ "tooLargeBytes": size });
    }
    note
}

impl StudioPageWatchdog {
    /// Cache visibility on the existing observer thread. A synchronous
    /// WebView call here would deadlock a probe of a blocked window.
    pub(crate) fn observing(&self) -> bool {
        self.watch.try_lock().is_ok_and(|w| w.on_screen && w.last_beat.is_some() && w.awaiting_first_word.is_none())
    }

    /// WebView2 can repeat the unresponsive notification while suspended.
    /// Require visible silence and a recent observer tick. A true process exit
    /// is independent of page timers and is always handled outside shutdown.
    pub(crate) fn admit_process_event(&self, kind: &str, now: Instant, closing: bool) -> bool {
        if closing { return false; }
        if kind == "render_process_exited" {
            if let Ok(mut watch) = self.watch.try_lock() {
                watch.renderer_lost = Some((self.documents.load(Ordering::SeqCst), now));
            }
            return true;
        }
        if kind != "render_process_unresponsive" { return true; }
        let Ok(mut watch) = self.watch.try_lock() else { return false };
        if watch.webview_reported || !watch.on_screen || watch.awaiting_first_word.is_some()
            || !watch.last_check.is_some_and(|t| now.saturating_duration_since(t) < CHECK_EVERY * 2)
            || !watch.last_beat.is_some_and(|t| now.saturating_duration_since(t) >= SILENCE_LIMIT) {
            return false;
        }
        watch.webview_reported = true;
        true
    }

    fn observe_error(&self, now: Instant, safe: &Value) {
        let category = match (safe["kind"].as_str(), safe["tag"].as_str()) {
            (Some("resource"), Some("script")) => "script_load",
            (Some("resource"), Some("link")) => "stylesheet_or_link",
            (Some("error"), _) => "script_error",
            (Some("unhandledrejection"), _) => "promise_rejection",
            _ => return,
        };
        if let Ok(mut watch) = self.watch.lock() {
            if watch.last_beat.is_some() && watch.on_screen {
                watch.last_fault = Some((now, category));
            }
        }
    }

    /// The page beat.
    pub fn on_beat(&self, now: Instant, note: Value) -> WatchEvent {
        let Ok(mut watch) = self.watch.lock() else {
            return WatchEvent::Nothing;
        };
        if note.get("stopped") == Some(&Value::Bool(true)) {
            // The page's heartbeat unmounted: nothing to watch until it beats again.
            // The document itself is still the current one: its name and proof stay.
            let (document, choice, written) = (watch.document, watch.choice_written, watch.health_written);
            *watch = Watch { renderer_lost: watch.renderer_lost, ..Watch::default() };
            watch.document = document;
            watch.choice_written = choice;
            watch.health_written = written;
            return WatchEvent::Nothing;
        }
        let named = studio_ready_document(&note);
        if named.is_some() && named != watch.document {
            return WatchEvent::Nothing;
        }
        if note["visible"] == false { watch.on_screen = false; }
        let mut note = bounded_note(note);
        // Only the independently observed error event can supply this hint.
        if let Some(fields) = note.as_object_mut() { fields.remove("recentFault"); }
        let event = match (watch.reported_since, watch.last_beat) {
            (Some(_), Some(last)) => WatchEvent::Back {
                silent_for: if watch.on_screen { now } else { watch.last_check.unwrap_or(now) }
                    .saturating_duration_since(last),
                note: note.clone(),
            },
            _ => WatchEvent::Nothing,
        };
        watch.last_beat = Some(now);
        watch.note = note;
        watch.reported_since = None;
        watch.webview_reported = false;
        watch.awaiting_first_word = None;
        if let (Some((lost, at)), Some(current)) = (watch.renderer_lost, named) {
            if current > lost {
                watch.renderer_lost = None;
                return WatchEvent::RendererBack { after: now.saturating_duration_since(at), page: Box::new(event) };
            }
        }
        event
    }

    /// A Studio document finished loading: the page owes its first word, and
    /// the document gets its number (returned, for the page to name it).
    pub fn on_document_finished(&self, now: Instant) -> u64 {
        let document = self.documents.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut watch) = self.watch.lock() {
            watch.last_check = Some(now);
            watch.awaiting_first_word = Some(now);
            watch.document = Some(document);
            watch.choice_written = false;
            watch.health_written = false;
        }
        document
    }

    /// The page of the CURRENT document says it mounted: it runs, so the loaded
    /// document is not silent. It proves nothing about the update: the welcome
    /// screen and the document the Guest choice reloads mount too.
    pub fn on_mounted(&self) {
        if let Ok(mut watch) = self.watch.lock() {
            watch.awaiting_first_word = None;
        }
    }

    /// Proof and its disk write belong to the same document, even during navigation.
    fn record_document_word(
        &self,
        named: Option<u64>,
        usable: bool,
        record: impl FnOnce() -> crate::commands::authorities::update_boot_health::HealthMark,
    ) -> &'static str {
        use crate::commands::authorities::update_boot_health::HealthMark;
        let Ok(mut watch) = self.watch.lock() else { return "pending" };
        if named.is_none() || named != watch.document {
            return if named.is_some_and(|id| id <= self.documents.load(Ordering::SeqCst)) { "replaced" } else { "pending" };
        }
        watch.awaiting_first_word = None;
        let written = if usable { &mut watch.health_written } else { &mut watch.choice_written };
        if *written { return "written"; }
        match record() {
            HealthMark::Written => {
                *written = true;
                "written"
            }
            HealthMark::Unwritten => "retry",
            HealthMark::NotWatched => "not-watched",
        }
    }

    /// The shell looks. `on_screen` is false while the window is hidden or
    /// minimized: that time is excused.
    pub fn on_check(&self, now: Instant, on_screen: bool) -> WatchEvent {
        let Ok(mut watch) = self.watch.lock() else {
            return WatchEvent::Nothing;
        };
        // A sleeping computer or a delayed observer cannot attest a freeze.
        // On return require a full visible interval again, even on the first tick.
        let previous = watch.last_check.replace(now);
        let paused = previous.is_some_and(|last|
            now.saturating_duration_since(last) >= SILENCE_LIMIT);
        let on_screen = on_screen && !paused;
        // A reported stall remains one episode across minimize/resume. Move
        // its baseline forward by unobserved intervals, without a second alarm.
        if watch.reported_since.is_some() && (!watch.on_screen || !on_screen) {
            if let (Some(last), Some(checked)) = (watch.last_beat, previous) {
                watch.last_beat = now.checked_sub(checked.saturating_duration_since(last)).or(Some(now));
            }
        }
        if !on_screen { watch.last_fault = None; }
        watch.on_screen = on_screen;
        if let Some(since) = watch.awaiting_first_word {
            if !on_screen {
                // Hidden or minimized time is excused here too.
                watch.awaiting_first_word = Some(now);
            } else if now.saturating_duration_since(since) >= FIRST_WORD_LIMIT {
                watch.awaiting_first_word = None;
                return WatchEvent::SilentDocument { silent_for: now.saturating_duration_since(since) };
            }
        }
        let Some(last) = watch.last_beat else {
            return WatchEvent::Nothing;
        };
        if !on_screen {
            if watch.reported_since.is_none() {
                watch.last_beat = Some(now);
            }
            return WatchEvent::Nothing;
        }
        let silent_for = now.saturating_duration_since(last);
        if watch.reported_since.is_some() || silent_for < SILENCE_LIMIT {
            return WatchEvent::Nothing;
        }
        watch.reported_since = Some(now);
        let mut note = watch.note.clone();
        if let Some((at, category)) = watch.last_fault.take() {
            if now.saturating_duration_since(at) <= SILENCE_LIMIT * 2 {
                note["recentFault"] = json!(category);
            }
        }
        WatchEvent::Silent { silent_for, note }
    }

    /// A new document is loading: the old page's silence is not a freeze.
    pub fn on_document_replaced(&self) {
        if let Ok(mut watch) = self.watch.lock() {
            *watch = Watch { renderer_lost: watch.renderer_lost, ..Watch::default() };
        }
    }

    /// True exactly once: the caller starts the looking thread.
    fn start_looking(&self) -> bool {
        !self.looking.swap(true, Ordering::SeqCst)
    }
}

pub(crate) fn page_detail(silent_for: Duration, note: &Value) -> Value {
    let mut detail = json!({ "silentMs": silent_for.as_millis() as u64 });
    for key in ["heapMb", "domNodes", "longTasks", "longTaskMaxMs", "longTaskTotalMs"] {
        if let Some(number) = note[key].as_u64() {
            detail[key] = json!(number);
        }
    }
    if let Some(category) = note["recentFault"].as_str().filter(|v| matches!(*v,
        "script_load" | "stylesheet_or_link" | "script_error" | "promise_rejection")) {
        detail["recentFault"] = json!(category);
    }
    detail
}

fn log(event: WatchEvent) {
    match event {
        WatchEvent::Nothing => {}
        WatchEvent::RendererBack { after, page } => {
            crate::server_error_journal::crash_box::note_stall(
                "renderer_recovered", json!({"observedAfterMs": after.as_millis() as u64}),
            );
            log(*page);
        }
        WatchEvent::Silent { silent_for, note } => {
            let detail = page_detail(silent_for, &note);
            crate::logging::warn("studio page not responding", Some(detail.clone()));
            crate::server_error_journal::crash_box::note_stall("page_stall", detail);
        }
        WatchEvent::Back { silent_for, note } => {
            let detail = page_detail(silent_for, &note);
            crate::logging::info("studio page responding again", Some(detail.clone()));
            crate::server_error_journal::crash_box::note_stall("page_recovered", detail);
        }
        WatchEvent::SilentDocument { silent_for } => crate::logging::warn(
            "studio document silent",
            Some(json!({ "silentMs": silent_for.as_millis() as u64 })),
        ),
    }
}

/// What the bridge reports when the page could not load a resource or did not
/// catch an error; `None` for any other note.
pub fn page_error(note: &Value) -> Option<Value> {
    let error = note.get("pageError")?;
    let safe = match error["kind"].as_str() {
        Some("resource") => {
            let tag = match error["tag"].as_str() {
                Some("script") => "script", Some("link") => "link", Some("img") => "img",
                Some("audio") => "audio", Some("video") => "video", _ => "other",
            };
            json!({"kind":"resource", "tag":tag})
        }
        Some("error") => {
            let mut item = json!({"kind":"error"});
            for key in ["line", "column"] {
                if let Some(n) = error[key].as_u64().filter(|v| *v <= u32::MAX as u64) {
                    item[key] = json!(n);
                }
            }
            item
        }
        Some("unhandledrejection") => json!({"kind":"unhandledrejection"}),
        _ => json!({"unreadable":true}),
    };
    Some(safe)
}

/// The Studio chrome's first effect: the page runs.
pub fn says_mounted(note: &Value) -> bool {
    note.get("mounted") == Some(&Value::Bool(true))
}

/// `{ studioReady: true, document }`: Studio's composer is revealed and takes input.
pub fn says_studio_ready(note: &Value) -> bool {
    note.get("studioReady") == Some(&Value::Bool(true))
}

/// The document number a ready word names, if any.
pub fn studio_ready_document(note: &Value) -> Option<u64> {
    note.get("document").and_then(Value::as_u64)
}

/// `{ awaitingChoice: true }`: the Welcome is on screen, waiting for the person.
pub fn says_awaiting_choice(note: &Value) -> bool {
    note.get("awaitingChoice") == Some(&Value::Bool(true))
}

/// Which voice read each reply since the last beat (natural, system or
/// browser), so a voice complaint is answered from main.log, not guessed.
pub fn voice_reads(note: &Value) -> Option<&Value> {
    note.get("voiceReads").filter(|reads| reads.as_array().is_some_and(|reads| !reads.is_empty()))
}

fn log_voice_reads(note: &Value) {
    if let Some(reads) = voice_reads(note) {
        crate::logging::info("voice read", Some(json!({ "reads": reads })));
    }
}

fn studio_on_screen<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window(crate::MAIN_STUDIO_LABEL).is_some_and(|studio| {
        studio.is_visible().unwrap_or(false) && !studio.is_minimized().unwrap_or(true)
    })
}

fn look_forever<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(CHECK_EVERY);
        let Some(watchdog) = app.try_state::<StudioPageWatchdog>() else {
            return;
        };
        let close = app.try_state::<super::close_shutdown::CloseShutdown>();
        if close.as_ref().is_some_and(|state| state.is_complete()) { return; }
        let visible = studio_on_screen(&app);
        let closing = close.is_some_and(|state| state.has_started());
        log(watchdog.on_check(Instant::now(), visible && !closing));
    });
}

/// A Studio document finished loading (`on_page_load`, `Finished`): the page
/// owes its first word, and the shell starts looking if it was not already.
pub fn on_studio_document_finished<R: Runtime>(window: &WebviewWindow<R>) {
    if let Some(watchdog) = window.try_state::<StudioPageWatchdog>() {
        let document = watchdog.on_document_finished(Instant::now());
        crate::commands::authorities::update_boot_health::record_boot_stage("studio-document");
        // The page names this number in its ready word (update health).
        if let Err(error) = window.eval(format!("window.__codevalancheStudioDocument={document};")) {
            crate::logging::warn("studio document not named", Some(json!({ "error": error.to_string() })));
        }
        if watchdog.start_looking() {
            look_forever(window.app_handle().clone());
        }
    }
}

/// The Studio window started loading a new document (`on_page_load`, `Started`).
pub fn on_studio_document_replaced<R: Runtime>(window: &WebviewWindow<R>) {
    if let Some(watchdog) = window.try_state::<StudioPageWatchdog>() {
        watchdog.on_document_replaced();
        crate::commands::authorities::update_boot_health::record_boot_stage("loading-document");
    }
}

/// One beat from the Studio page.
#[tauri::command]
pub fn window_page_heartbeat(
    window: WebviewWindow,
    state: State<'_, ShellState>,
    watchdog: State<'_, StudioPageWatchdog>,
    note: Value,
) -> Value {
    if let Err(error) = authorize_studio_caller(&window, &state) {
        return Heartbeat::send(Refused::new(error));
    }
    if watchdog.start_looking() {
        look_forever(window.app_handle().clone());
    }
    if let Some(error) = page_error(&note) {
        // Not a first word: an error says the bridge runs, not that the page does. On the installed
        // 1.1.76.1 an error thrown on every load counted as one, so a document that stayed black
        // would never have been named. Both lines are wanted: the error, and the silence after it.
        watchdog.observe_error(Instant::now(), &error);
        crate::logging::warn("studio page error", Some(json!({ "error": error })));
        return json!(Heartbeat::ack());
    }
    if says_mounted(&note) {
        watchdog.on_mounted();
        return json!(Heartbeat::ack());
    }
    if says_studio_ready(&note) {
        // The update is proven only here: the current document loaded, Studio
        // itself (not the welcome screen) takes input, and this call came back
        // through the authorized local bridge (Guest and signed-in alike). The
        // page asks again on `retry` and `pending` until a final answer.
        return Heartbeat::send(Health {
            ok: Flag,
            health: studio_ready_answer(&watchdog, studio_ready_document(&note)),
        });
    }
    if says_awaiting_choice(&note) {
        // A start that waits for the person's choice is not a failed start.
        return Heartbeat::send(Health {
            ok: Flag,
            health: watchdog.record_document_word(studio_ready_document(&note), false,
                crate::commands::authorities::update_boot_health::record_boot_awaiting_choice),
        });
    }
    log_voice_reads(&note);
    let event = watchdog.on_beat(Instant::now(), note);
    if !matches!(event, WatchEvent::Nothing) {
        // The recovery comes from a synchronous bridge command. Keep IO off the UI thread.
        tauri::async_runtime::spawn_blocking(move || log(event));
    }
    json!(Heartbeat::ack())
}

/// The answer to a ready word: `written`, `not-watched` and `replaced` are final.
fn studio_ready_answer(watchdog: &StudioPageWatchdog, named: Option<u64>) -> &'static str {
    use crate::commands::authorities::update_boot_health::mark_boot_healthy;
    watchdog.record_document_word(named, true, mark_boot_healthy)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sleep_gap_does_not_accuse_a_visible_page_and_real_silence_rearms() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_beat(start, note("/studio"));
        dog.on_check(start + CHECK_EVERY, true);
        let resumed = start + Duration::from_secs(900);
        assert_eq!(dog.on_check(resumed, true), WatchEvent::Nothing);
        for n in 1..=2 {
            assert_eq!(dog.on_check(resumed + CHECK_EVERY * n, true), WatchEvent::Nothing);
        }
        let stalled = resumed + SILENCE_LIMIT;
        assert!(matches!(dog.on_check(stalled, true), WatchEvent::Silent { silent_for, .. } if silent_for == SILENCE_LIMIT));
        assert_eq!(dog.on_check(stalled + CHECK_EVERY, true), WatchEvent::Nothing);
        assert!(matches!(dog.on_beat(stalled + CHECK_EVERY, note("/studio")), WatchEvent::Back { .. }));
        assert_eq!(dog.on_beat(stalled + CHECK_EVERY, note("/studio")), WatchEvent::Nothing);
    }

    #[test]
    fn renderer_stall_and_return_leave_only_numeric_evidence_in_a_child() {
        const NAME: &str = "window::page_watchdog::tests::renderer_stall_and_return_leave_only_numeric_evidence_in_a_child";
        const KEY: &str = "P28_PAGE_TEST_CHILD";
        if let Some(dir) = std::env::var_os(KEY) {
            let root = std::path::Path::new(&dir);
            crate::server_error_journal::install(root, crate::server_error_journal::crash_box::start(root));
            let dog = StudioPageWatchdog::default();
            let start = Instant::now();
            let private = json!({"route":"private-route","lastPress":"private-button","domNodes":"private-id","heapMb":37});
            log(dog.on_beat(start, private.clone()));
            for n in 1..=4 {
                log(dog.on_check(start + CHECK_EVERY * n, true));
            }
            log(dog.on_beat(start + CHECK_EVERY * 5, private));
            crate::server_error_journal::crash_box::end_session();
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", NAME, "--nocapture"])
            .env(KEY, root.path())
            .env("APPDATA", root.path())
            .env("LOCALAPPDATA", root.path())
            .current_dir(root.path())
            .output().unwrap();
        assert!(output.status.success());
        for bytes in [&output.stdout, &output.stderr] {
            assert!(!String::from_utf8_lossy(bytes).contains("private-"), "raw page note in the log");
        }
        let mut reasons = Vec::new();
        for entry in std::fs::read_dir(root.path().join("logs/crash-box")).unwrap() {
            let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
            assert!(!text.contains("private-"));
            let report: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(report["detail"]["heapMb"], 37);
            assert!(report["detail"]["silentMs"].as_u64().unwrap() >= 15000);
            reasons.push(report["reason"].as_str().unwrap().to_string());
        }
        reasons.sort();
        assert_eq!(reasons, ["page_recovered", "page_stall"]);
    }

    #[test]
    fn webview_hang_needs_visible_silence_once_per_episode_and_exit_skips_only_shutdown() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        let hang = "render_process_unresponsive";
        let exit = "render_process_exited";
        assert!(dog.admit_process_event(exit, start, false));
        assert!(!dog.admit_process_event(exit, start, true));
        assert!(!dog.admit_process_event(hang, start, false));
        dog.on_beat(start, note("/studio"));
        dog.on_check(start + CHECK_EVERY, true);
        let wake = start + Duration::from_secs(900);
        assert!(!dog.admit_process_event(hang, wake, false));
        dog.on_check(wake, false);
        assert!(!dog.admit_process_event(hang, wake, false));
        for n in 1..=3 { dog.on_check(wake + CHECK_EVERY * n, true); }
        let stalled = wake + SILENCE_LIMIT;
        assert!(!dog.admit_process_event(hang, stalled, true));
        assert!(dog.admit_process_event(hang, stalled, false));
        assert!(!dog.admit_process_event(hang, stalled, false));
        dog.on_beat(stalled, note("/studio"));
        assert!(!dog.admit_process_event(hang, stalled, false));
        for n in 1..=3 { dog.on_check(stalled + CHECK_EVERY * n, true); }
        assert!(dog.admit_process_event(hang, stalled + SILENCE_LIMIT, false));
    }

    #[test]
    fn page_errors_drop_messages_stack_and_urls_before_diagnostics() {
        let cases = [
            (json!({"kind":"resource","tag":"script","url":"file:///private.js?key=private"}), json!({"kind":"resource","tag":"script"})),
            (json!({"kind":"error","message":"private","stack":"private","source":"private","line":88,"column":3}),
                json!({"kind":"error","line":88,"column":3})),
            (json!({"kind":"unhandledrejection","message":"private","stack":"private"}), json!({"kind":"unhandledrejection"})),
            (json!({"kind":"private","tag":"private","column":"private"}), json!({"unreadable":true})),
        ];
        for (raw, expected) in cases {
            let note = json!({"pageError":raw});
            assert_eq!(page_error(&note), Some(expected));
        }
    }

    #[test]
    fn only_a_recent_visible_error_in_this_document_may_accompany_a_stall() {
        let dog = StudioPageWatchdog::default();
        let now = Instant::now();
        let unsafe_beat = json!({"recentFault":"script_error"});
        dog.on_beat(now, unsafe_beat.clone());
        dog.on_check(now, true);
        let error = page_error(&json!({"pageError":{"kind":"resource","tag":"script","url":"private"}})).unwrap();
        dog.observe_error(now, &error);
        for n in 1..=2 { dog.on_check(now + CHECK_EVERY * n, true); }
        let WatchEvent::Silent { silent_for, note } = dog.on_check(now + SILENCE_LIMIT, true) else { panic!("no stall") };
        assert_eq!(page_detail(silent_for, &note)["recentFault"], "script_load");
        dog.on_document_replaced();
        dog.on_beat(now, unsafe_beat);
        dog.on_check(now, true);
        dog.observe_error(now, &error);
        dog.on_check(now + CHECK_EVERY, false);
        for n in 2..=3 { dog.on_check(now + CHECK_EVERY * n, true); }
        let WatchEvent::Silent { silent_for, note } = dog.on_check(now + CHECK_EVERY * 4, true) else { panic!("no stall") };
        assert!(page_detail(silent_for, &note)["recentFault"].is_null());
    }

    #[test]
    fn recovery_of_a_reported_page_stall_excludes_time_suspended() {
        let start = Instant::now();
        let dog = StudioPageWatchdog::default();
        dog.on_beat(start, note("/studio"));
        for n in 1..=3 { dog.on_check(start + CHECK_EVERY * n, true); }
        dog.on_check(start + Duration::from_secs(900), false);
        dog.on_check(start + Duration::from_secs(1800), true);
        let back = dog.on_beat(start + Duration::from_secs(1800), note("/studio"));
        assert!(matches!(back, WatchEvent::Back { silent_for, .. } if silent_for == SILENCE_LIMIT), "{back:?}");
    }

    #[test]
    fn only_a_new_document_beat_confirms_renderer_recovery_in_a_child() {
        const CHILD: &str = "P28_RENDERER_CHILD";
        if let Some(dir) = std::env::var_os(CHILD) {
            let root = std::path::Path::new(&dir);
            use crate::server_error_journal::crash_box;
            crate::server_error_journal::install(root, crash_box::start(root));
            let dog = StudioPageWatchdog::default();
            let start = Instant::now();
            let old = dog.on_document_finished(start);
            log(dog.on_beat(start, note("/private")));
            let lost = start + Duration::from_secs(3);
            assert!(dog.admit_process_event("render_process_exited", lost, false));
            crash_box::note_page_process_failed("render_process_exited", Some("crashed"), Some(-1), None);
            let count = || std::fs::read_dir(root.join("logs/crash-box")).unwrap().count();
            // The final old beat, onload and mount are not proof that the
            // replacement can beat. Do not mark recovery on a failed reload.
            log(dog.on_beat(lost, note("/private")));
            dog.on_document_replaced();
            log(dog.on_beat(lost, json!({"stopped":true})));
            let current = dog.on_document_finished(lost + Duration::from_secs(1));
            dog.on_mounted();
            log(dog.on_beat(lost + Duration::from_secs(1), json!({"document":old,"route":"/private"})));
            log(dog.on_beat(lost + Duration::from_secs(1), note("/private")));
            assert_eq!(count(), 1);
            let beat = json!({"document":current,"route":"/private","beat":1});
            log(dog.on_beat(lost + Duration::from_secs(2), beat.clone()));
            log(dog.on_beat(lost + Duration::from_secs(7), beat));
            assert_eq!(count(), 2, "one confirmed renderer recovery");
            crash_box::end_session();
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "window::page_watchdog::tests::only_a_new_document_beat_confirms_renderer_recovery_in_a_child", "--nocapture"])
            .env(CHILD, root.path())
            .env("APPDATA", root.path())
            .env("LOCALAPPDATA", root.path())
            .current_dir(root.path())
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let mut reasons = Vec::new();
        for entry in std::fs::read_dir(root.path().join("logs/crash-box")).unwrap() {
            let raw = std::fs::read_to_string(entry.unwrap().path()).unwrap();
            assert!(!raw.contains("/private"));
            let report: Value = serde_json::from_str(&raw).unwrap();
            if report["reason"] == "renderer_recovered" {
                assert_eq!(report["detail"]["observedAfterMs"], 2000);
                assert_eq!(report["diagnosis"]["recovered"], true);
            }
            reasons.push(report["reason"].as_str().unwrap().to_string());
        }
        reasons.sort();
        assert_eq!(reasons, ["page_process_failed", "renderer_recovered"]);
    }

    fn note(route: &str) -> Value {
        json!({ "route": route })
    }

    #[test]
    fn only_studio_ready_of_the_current_finished_document_proves_the_build() {
        use crate::commands::authorities::update_boot_health::HealthMark;
        let watchdog = StudioPageWatchdog::default();
        let now = Instant::now();
        let impossible = || panic!("this word must not touch disk");
        assert_eq!(watchdog.record_document_word(None, false, impossible), "pending");
        let first = watchdog.on_document_finished(now);
        assert_eq!(watchdog.record_document_word(None, true, impossible), "pending");
        assert_eq!(watchdog.record_document_word(Some(first), false, || HealthMark::Unwritten), "retry");
        assert_eq!(watchdog.record_document_word(Some(first), false, || HealthMark::Written), "written");
        assert_eq!(watchdog.record_document_word(Some(first), false, impossible), "written");
        assert!(!watchdog.watch.lock().unwrap().health_written, "the Welcome never proves Studio");
        watchdog.on_document_replaced();
        assert_eq!(watchdog.record_document_word(Some(first), false, impossible), "replaced");
        let next = watchdog.on_document_finished(now);
        assert_eq!(watchdog.record_document_word(Some(first), true, impossible), "replaced");
        assert_eq!(watchdog.record_document_word(Some(first), false, impossible), "replaced");
        assert_eq!(watchdog.on_check(now + FIRST_WORD_LIMIT, true), WatchEvent::SilentDocument { silent_for: FIRST_WORD_LIMIT });
        assert_eq!(watchdog.record_document_word(Some(next), true, || HealthMark::Unwritten), "retry");
        assert_eq!(watchdog.record_document_word(Some(next), true, || HealthMark::Written), "written");
        watchdog.on_beat(now, json!({"stopped": true}));
        assert_eq!(watchdog.record_document_word(Some(next), true, impossible), "written");

    }

    #[test]
    fn a_page_that_never_beat_is_never_watched() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        assert_eq!(dog.on_check(start + Duration::from_secs(600), true), WatchEvent::Nothing);
    }

    #[test]
    fn a_document_that_loaded_and_never_spoke_is_named_once() {
        // 27 Nov 2026: the document finished loading after the guest choice and
        // the page made no call for 31 s. Nothing in main.log said so.
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_document_finished(start);
        assert_eq!(dog.on_check(start + Duration::from_secs(9), true), WatchEvent::Nothing);
        assert_eq!(
            dog.on_check(start + Duration::from_secs(11), true),
            WatchEvent::SilentDocument { silent_for: Duration::from_secs(11) }
        );
        assert_eq!(dog.on_check(start + Duration::from_secs(31), true), WatchEvent::Nothing, "once");
    }

    #[test]
    fn a_document_that_only_reported_an_error_is_still_silent() {
        // The handler logs the error and leaves the watch alone: no `on_page_word`.
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_document_finished(start);
        assert!(page_error(&json!({ "pageError": { "kind": "error", "message": "x is not a function" } })).is_some());
        assert_eq!(
            dog.on_check(start + Duration::from_secs(11), true),
            WatchEvent::SilentDocument { silent_for: Duration::from_secs(11) }
        );
    }

    #[test]
    fn a_document_whose_page_said_anything_is_not_silent() {
        let start = Instant::now();
        let beat = StudioPageWatchdog::default();
        beat.on_document_finished(start);
        beat.on_beat(start + Duration::from_millis(70), note("/studio"));
        assert_eq!(beat.on_check(start + Duration::from_secs(11), true), WatchEvent::Nothing);
        let word = StudioPageWatchdog::default();
        word.on_document_finished(start);
        word.on_mounted();
        assert_eq!(word.on_check(start + Duration::from_secs(60), true), WatchEvent::Nothing);
        // A word is not a beat: the page is still not watched for freezing.
        assert_eq!(word.on_check(start + Duration::from_secs(600), true), WatchEvent::Nothing);
    }

    #[test]
    fn a_silent_document_is_excused_while_hidden_and_forgotten_when_replaced() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_document_finished(start);
        assert_eq!(dog.on_check(start + Duration::from_secs(30), false), WatchEvent::Nothing);
        assert_eq!(dog.on_check(start + Duration::from_secs(35), true), WatchEvent::Nothing);
        assert!(matches!(dog.on_check(start + Duration::from_secs(41), true), WatchEvent::SilentDocument { .. }));
        let replaced = StudioPageWatchdog::default();
        replaced.on_document_finished(start);
        replaced.on_document_replaced();
        assert_eq!(replaced.on_check(start + Duration::from_secs(60), true), WatchEvent::Nothing);
    }

    #[test]
    fn an_error_report_and_a_mounted_note_are_told_apart_from_a_beat() {
        let report = json!({ "pageError": { "kind": "resource", "tag": "script", "url": "/_next/static/chunks/a.js" } });
        assert_eq!(page_error(&report), Some(json!({"kind":"resource","tag":"script"})));
        assert_eq!(page_error(&json!({ "pageError": "text" })), Some(json!({ "unreadable": true })));
        assert_eq!(page_error(&note("/studio")), None);
        assert!(says_mounted(&json!({ "mounted": true })));
        assert!(!says_mounted(&json!({ "mounted": "yes" })));
        assert!(!says_mounted(&note("/studio")));
    }

    #[test]
    fn a_page_on_screen_silent_past_the_limit_is_reported_once_with_its_last_note() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_beat(start, note("/studio/chat"));
        assert_eq!(dog.on_check(start + Duration::from_secs(14), true), WatchEvent::Nothing);
        let silent = dog.on_check(start + Duration::from_secs(16), true);
        assert_eq!(
            silent,
            WatchEvent::Silent { silent_for: Duration::from_secs(16), note: note("/studio/chat") }
        );
        assert_eq!(dog.on_check(start + Duration::from_secs(60), true), WatchEvent::Nothing, "once");
    }

    #[test]
    fn the_beat_after_a_reported_silence_says_how_long_it_lasted() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_beat(start, note("/studio"));
        dog.on_check(start + Duration::from_secs(20), true);
        let back = dog.on_beat(start + Duration::from_secs(42), json!({ "longTaskMaxMs": 41000 }));
        assert_eq!(
            back,
            WatchEvent::Back { silent_for: Duration::from_secs(42), note: json!({ "longTaskMaxMs": 41000 }) }
        );
        // Watched again from the new beat.
        assert_eq!(dog.on_beat(start + Duration::from_secs(47), note("/studio")), WatchEvent::Nothing);
        // Keep the observer running during the new silence. A sleeping observer
        // would be inconclusive even when the page stopped too.
        for second in [48, 53, 58] {
            assert_eq!(dog.on_check(start + Duration::from_secs(second), true), WatchEvent::Nothing);
        }
        assert!(matches!(dog.on_check(start + Duration::from_secs(63), true), WatchEvent::Silent { .. }));
    }

    #[test]
    fn hidden_or_minimized_time_is_excused() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_beat(start, note("/studio"));
        assert_eq!(dog.on_check(start + Duration::from_secs(300), false), WatchEvent::Nothing);
        // Shown again: the clock restarted when it was last seen hidden.
        assert_eq!(dog.on_check(start + Duration::from_secs(305), true), WatchEvent::Nothing);
        assert!(matches!(dog.on_check(start + Duration::from_secs(316), true), WatchEvent::Silent { .. }));
    }

    #[test]
    fn a_page_being_replaced_is_not_a_freeze() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_beat(start, note("/studio"));
        dog.on_document_replaced();
        assert_eq!(dog.on_check(start + Duration::from_secs(120), true), WatchEvent::Nothing);
    }

    #[test]
    fn a_heartbeat_that_says_it_stopped_is_not_watched() {
        let dog = StudioPageWatchdog::default();
        let start = Instant::now();
        dog.on_beat(start, note("/studio"));
        dog.on_beat(start + Duration::from_secs(1), json!({ "stopped": true }));
        assert_eq!(dog.on_check(start + Duration::from_secs(120), true), WatchEvent::Nothing);
    }

    #[test]
    fn only_a_small_object_is_kept() {
        assert_eq!(bounded_note(json!("text")), json!({ "unreadable": true }));
        let huge = json!({ "x": "y".repeat(NOTE_LIMIT_BYTES) });
        assert!(bounded_note(huge)["tooLargeBytes"].as_u64().unwrap() > NOTE_LIMIT_BYTES as u64);
        assert_eq!(bounded_note(note("/a")), note("/a"));
    }

    #[test]
    fn a_beat_carrying_voice_reads_names_them_for_the_log() {
        let reads = json!([{ "voice": "natural", "chars": null }, { "voice": "system", "chars": 42, "reason": "not installed" }]);
        assert_eq!(voice_reads(&json!({ "route": "/studio", "voiceReads": reads })), Some(&reads));
        assert_eq!(voice_reads(&json!({ "route": "/studio", "voiceReads": [] })), None);
        assert_eq!(voice_reads(&note("/studio")), None);
    }

    #[test]
    fn the_looking_thread_starts_once() {
        let dog = StudioPageWatchdog::default();
        assert!(dog.start_looking());
        assert!(!dog.start_looking());
        assert_eq!(PAGE_WATCHDOG_COMMANDS, &["window_page_heartbeat"]);
    }
}
