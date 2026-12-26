//! The production PTY authority.
//!
//! This is the delegation target behind `commands/pty.rs`. It is a CLIENT of the
//! shipped `codevalanche-pty-host` (`codevalanche-pty-protocol`, version `PROTOCOL_VERSION`),
//! exactly as the retired Node PTY runtime was: one host
//! process per session, `hello` → `hello_ack`, `open` → `opened`, then
//! correlated control frames and an asynchronous output stream. There is no
//! second ConPTY implementation here and no fallback to a plain pipe — if a PTY
//! cannot be created the session fails, it does not silently become an
//! ungoverned shell.
//!
//! WHAT THIS OWNS, AND WHY. The host protocol is session-level: open, write,
//! resize, interrupt, close, stats. Everything the renderer's 9 methods need on
//! top of that — the plan map, the retained-output ring, the ended-session
//! directory and the durable transcripts an ended session replays from — is
//! the client's, and was `pty-runtime.cjs`'s. Those move here as `pty_plan`,
//! `pty_replay`, `pty_env` and `pty_transcripts`.
//!
//! Owner, 12 Oct 2026: the terminal is the side panel's shell and nothing else.
//! The process tree, the saved-transcript list, read and export, and the
//! private (no-history) shell went with the bottom panel that used them; their
//! paths now answer `codevalanche_pty_unauthorized_sender` like any other
//! unknown path.
//!
//! ## Output is gated on redaction, and fails closed
//!
//! `pty-runtime.cjs` never publishes a byte that has not passed secret
//! redaction, and its transcripts record `redacted: true` as PROOF rather than
//! as a hope. This authority keeps that contract by requiring a [`Redactor`] and
//! by dropping — never forwarding — any chunk it cannot redact, with a one-time
//! notice so the user is told rather than silently shown less.
//!
//! The shipped engine is now ported in [`super::pty_redaction`] and is what
//! `register_all` installs: ANSI-aware segmentation, literal and shape matching,
//! streaming hold-back with lookbehind, asserted byte-for-byte against fixtures
//! the production `.cjs` redactor produced — hold-back timing included.
//!
//! [`FailClosedRedactor`] remains as the FALLBACK TYPE, not the default. It is
//! what anything unable to build a real redactor gets, and it publishes nothing
//! at all. A pass-through fallback would put unredacted terminal output on
//! screen and into a transcript that records `redacted: true`, which is the
//! exact failure this gate exists to prevent.

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use serde_json::{json, Value};

use super::host_process::{
    resolve_host_executable, HostFrameReceiver, HostProcess, HostProcessError,
    DEFAULT_REPLY_TIMEOUT,
};
use super::pty_env::{build_environment, current_environment};
use super::pty_plan::{
    build_spawn_plan, clamp_viewport, is_retained_plan_still_contained, resolve_shell_executable,
    PlanRequest, SpawnPlan,
};
use super::pty_replay::{ReplayLog, ReplayResult, ReplayStatus};
use super::pty_transcripts::{TranscriptOpen, TranscriptStore};

#[path = "pty/host_session.rs"]
mod host_session;
pub(crate) mod transcript_journal;
use transcript_journal::TranscriptJournal;
#[path = "pty/session_controls.rs"]
mod session_controls;

/// Mirrored from the retired Node PTY runtime, not re-invented.
///
/// v3 added the `terminate` escalation the Stop path below drives. The
/// handshake is an exact match, so this number and
/// `codevalanche_pty_protocol::PTY_PROTOCOL_VERSION` move together or the
/// terminal does not open at all. This crate does not depend on the protocol
/// crate, so `tests/codevalanche-pty-protocol-version-pin.test.mts` reads both
/// numbers (and the TS client's) from source and fails when one moves alone.
const PROTOCOL_VERSION: u32 = 3;
const STARTUP_ORDERING_CAPABILITY: &str = "pty.startup-ordering.v1";

/// How long a Ctrl+C gets to work before a repeat of it means "kill it".
///
/// Short enough that a user who pressed Ctrl+C twice on purpose is obeyed,
/// long enough that a key repeat or a double-tap is still one interrupt. A
/// well-behaved command answers a Ctrl+C in tens of milliseconds.
pub const INTERRUPT_ESCALATION_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);

/// After this, a Ctrl+C is a fresh first press. Without an upper bound the
/// escalation would remember an interrupt from ten minutes and three commands
/// ago and kill the wrong thing on the next press.
pub const INTERRUPT_ESCALATION_WINDOW: std::time::Duration = std::time::Duration::from_secs(20);

/// What one `pty.interrupt` call should actually send to the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterruptStep {
    /// Ctrl+C. The command may handle it; the shell survives either way.
    Interrupt,
    /// The previous Ctrl+C had its bounded grace and the user asked again:
    /// kill the foreground process tree, keep the shell.
    Escalate,
}

/// The host frame each step sends. A separate function so the mapping from
/// decision to wire is testable without a live shell — it is the one place
/// where "the user pressed Ctrl+C twice" becomes "kill the command", and a
/// mistake here would be a Ctrl+C that kills or an escalation that does nothing.
pub fn interrupt_frame(step: InterruptStep) -> Value {
    match step {
        InterruptStep::Interrupt => json!({ "type": "interrupt", "id": 0 }),
        InterruptStep::Escalate => json!({ "type": "terminate", "id": 0 }),
    }
}

/// THE escalation policy, isolated from every handle and every clock so it can
/// be argued with directly. Time is only half of it: the PTY host kills nothing
/// but the command the previous interrupt reached.
///
/// `since_previous` is the time since this session's last interrupt, or `None`
/// if there has not been one. Three cases, and each is a deliberate answer:
///
/// - no previous interrupt: Ctrl+C, obviously;
/// - a previous one that has not had its grace yet: still Ctrl+C, because a key
///   repeat is not a second decision by the user;
/// - a previous one older than the window: Ctrl+C, because the escalation must
///   not remember an interrupt from a command that has since finished.
pub fn resolve_interrupt_step(since_previous: Option<std::time::Duration>) -> InterruptStep {
    match since_previous {
        Some(elapsed)
            if elapsed >= INTERRUPT_ESCALATION_GRACE && elapsed <= INTERRUPT_ESCALATION_WINDOW =>
        {
            InterruptStep::Escalate
        }
        _ => InterruptStep::Interrupt,
    }
}
const CLIENT_NAME: &str = "codevalanche-desktop";
const HOST_EXE_ENV: &str = "CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE";


/// `DEFAULT_MAX_ENDED_SESSION_RECORDS` in `pty-runtime.cjs`.
const MAX_ENDED_SESSIONS: usize = 32;
/// The notice shown once when redaction could not run for a session.
const REDACTION_FAILED_NOTICE: &str =
    "\r\n[codevalanche] Output withheld: secret redaction is unavailable for this session.\r\n";

fn now_iso() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond(),
    )
}

/// What a redactor must do before a byte may be published.
///
/// `redact` returns the text that may go out NOW; anything that might still be
/// the head of a secret stays inside the redactor and is released by a later
/// call or by `drain`. An `Err` is fail-closed: the caller drops the chunk and
/// accounts for it, rather than forwarding it unchecked.
pub trait Redactor: Send {
    fn redact(&mut self, chunk: &str) -> Result<RedactedChunk, RedactionUnavailable>;
    fn drain(&mut self) -> Result<RedactedChunk, RedactionUnavailable>;
}

/// Redaction could not run for this chunk.
///
/// A named type rather than `()` because the caller's response to it is
/// load-bearing: the bytes are dropped and accounted for, never forwarded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RedactionUnavailable;

#[derive(Debug, Default, Clone)]
pub struct RedactedChunk {
    pub text: String,
    /// Count only. A redaction never records the value it removed (Law A4).
    pub redacted_spans: u64,
}

/// The FALLBACK when a real redactor cannot be built: publishes NOTHING.
///
/// This is deliberately not a pass-through. A pass-through would put unredacted
/// terminal output on screen and into a transcript that claims it was redacted,
/// which is the exact failure the redaction gate exists to prevent.
pub struct FailClosedRedactor;

impl Redactor for FailClosedRedactor {
    fn redact(&mut self, _chunk: &str) -> Result<RedactedChunk, RedactionUnavailable> {
        Err(RedactionUnavailable)
    }
    fn drain(&mut self) -> Result<RedactedChunk, RedactionUnavailable> {
        Ok(RedactedChunk::default())
    }
}

/// Publishes a `pty.subscribe` frame. Agent A's event emitter supplies this.
pub type FrameSink = Arc<dyn Fn(Value) + Send + Sync>;

/// Builds the redactor for one session.
pub type RedactorFactory = Arc<dyn Fn() -> Box<dyn Redactor> + Send + Sync>;

pub struct PtyConfig {
    /// `<userData>/pty-transcripts`, or `None` to run without durable scrollback.
    pub transcript_root: Option<PathBuf>,
    /// Where the packaged `native/` directory lives beside the shell.
    pub packaged_native_dir: Option<PathBuf>,
    pub frame_sink: FrameSink,
    pub redactor_factory: RedactorFactory,
    /// Which directories may be a workspace root.
    ///
    /// `AUDIT-API-SURFACE-20260902` §4: without this the renderer named its own
    /// containment root and `{"workspaceRoot":"C:\\"}` produced an allowed plan
    /// rooted at the drive. See [`super::workspace_roots`].
    pub workspace_roots: Arc<super::workspace_roots::WorkspaceRootRegistry>,
    // No approval surface (owner decision, 7 Oct 2026): a contained, governed
    // shell the person opens starts without a "Start a terminal?" modal. The
    // decision, its quote and the accepted trade-off are in `pty_plan`'s docs.
}

/// The per-session state a pump thread and the authority both touch.
struct SessionRuntime {
    replay: ReplayLog,
    /// At most three bytes: the incomplete UTF-8 character at a native frame's end.
    utf8_pending: Vec<u8>,
    redactor: Box<dyn Redactor>,
    redaction_notice_shown: bool,
    redacted_spans: u64,
    redaction_failed_bytes: u64,
    dropped_bytes: u64,
    dropped_chunks: u64,
    /// Latched before a user/app initiated teardown so a racing native exit
    /// cannot be misreported as spontaneous completion.
    closing_by_user: bool,
    exit: Option<ExitRecord>,
}

/// Native reads and ring drains may split a character anywhere. Retain only an
/// incomplete suffix; malformed sequences become replacement characters without
/// swallowing their valid neighbors. The count is source bytes, since a one-byte
/// invalid sequence can produce a three-byte replacement in the published stream.
fn decode_utf8(pending: &mut Vec<u8>, bytes: &[u8], finish: bool) -> (String, u64) {
    let mut input = std::mem::take(pending);
    input.extend_from_slice(bytes);
    let mut text = String::new();
    let mut consumed = 0;
    while consumed < input.len() {
        match std::str::from_utf8(&input[consumed..]) {
            Ok(valid) => {
                text.push_str(valid);
                consumed = input.len();
            }
            Err(error) => {
                let valid_end = consumed + error.valid_up_to();
                text.push_str(
                    std::str::from_utf8(&input[consumed..valid_end])
                        .expect("validated UTF-8 prefix"),
                );
                consumed = valid_end;
                match error.error_len() {
                    Some(invalid_len) => {
                        text.push('\u{fffd}');
                        consumed += invalid_len;
                    }
                    None => {
                        if finish {
                            text.push('\u{fffd}');
                            consumed = input.len();
                        }
                        break;
                    }
                }
            }
        }
    }
    // Do not retain the allocation for the entire native frame with its suffix.
    *pending = input[consumed..].to_vec();
    debug_assert!(pending.len() <= 3);
    (text, consumed as u64)
}

#[derive(Debug, Clone)]
struct ExitRecord {
    ended_at: String,
    exit_code: Option<i64>,
    closed_by_user: bool,
}

struct Settlement {
    tail_frame: Option<Value>,
    exit_frame: Value,
}

struct LiveSession {
    host: Arc<Mutex<HostProcess>>,
    host_kill: super::host_process::HostProcessKillHandle,
    /// The id the HOST gave the session, distinct from the id the renderer uses.
    host_session_id: String,
    pid: u32,
    plan: SpawnPlan,
    started_at: String,
    runtime: Arc<Mutex<SessionRuntime>>,
    /// When this session was last interrupted, for [`resolve_interrupt_step`].
    /// WHICH command that interrupt reached is the PTY host's to remember.
    last_interrupt_at: Option<std::time::Instant>,
}

/// How many plans may wait for their start at once.
///
/// The Studio starts a plan the moment it has one, so more than a handful
/// outstanding is a loop calling `pty.plan`, not a person. The oldest is
/// dropped rather than letting that loop grow the host's memory.
const MAX_RETAINED_PLANS: usize = 32;

/// How long a plan waits for its start. Milliseconds in every real flow; a
/// plan nobody started within a minute authorizes nothing any more.
const RETAINED_PLAN_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// A plan waiting for its start, and when the host built it.
struct RetainedPlan {
    plan: SpawnPlan,
    planned_at: std::time::Instant,
}

impl RetainedPlan {
    fn is_expired(&self, now: std::time::Instant) -> bool {
        now.saturating_duration_since(self.planned_at) >= RETAINED_PLAN_TTL
    }
}

#[derive(Default)]
struct State {
    /// Plans the renderer has not yet started: at most [`MAX_RETAINED_PLANS`],
    /// none older than [`RETAINED_PLAN_TTL`]. A blocked plan is never retained:
    /// there is nothing for a later start call to reference.
    plans: BTreeMap<String, RetainedPlan>,
    /// Reserved starts, with independent cancellation once the host exists.
    /// Native startup never owns the directory mutex while waiting on a pipe.
    starting: BTreeMap<String, Option<super::host_process::HostProcessKillHandle>>,
    sessions: BTreeMap<String, LiveSession>,
    /// Metadata only. Not one byte of output goes in here.
    ended: VecDeque<Value>,
    counter: u64,
}

impl State {
    /// Drops every expired plan, then the oldest ones, until one more fits.
    fn make_room_for_a_plan(&mut self, now: std::time::Instant) {
        self.plans.retain(|_, retained| !retained.is_expired(now));
        while self.plans.len() >= MAX_RETAINED_PLANS {
            let Some(oldest) = self
                .plans
                .iter()
                .min_by_key(|(_, retained)| retained.planned_at)
                .map(|(session_id, _)| session_id.clone())
            else {
                break;
            };
            self.plans.remove(&oldest);
        }
    }
}

pub struct PtyAuthorityImpl {
    state: Arc<Mutex<State>>,
    transcripts: TranscriptJournal,
    config: PtyConfig,
}

/// Clear a failed start on every early return. Plans retain their existing
/// retry semantics; close/shutdown remove both the plan and this reservation.
struct PendingStart {
    state: Arc<Mutex<State>>,
    session_id: String,
}

impl Drop for PendingStart {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock() {
            state.starting.remove(&self.session_id);
        }
    }
}

fn unauthorized() -> Value {
    json!({ "ok": false, "error": "codevalanche_pty_unauthorized_sender" })
}

/// `failure(code)` in `pty-ipc.cjs`: three keys, message always null.
fn failure(code: &str) -> Value {
    json!({ "ok": false, "error": code, "message": Value::Null })
}

fn host_failure(error: HostProcessError) -> Value {
    match error {
        HostProcessError::StartupOrderingUnavailable => json!({
            "ok": false, "error": "codevalanche_pty_start_failed",
            "reason": "startup_ordering_unavailable",
            "message": Value::Null,
        }),
        HostProcessError::Unavailable => {
            failure("codevalanche_pty_native_unavailable")
        }
        _ => failure("codevalanche_pty_start_failed"),
    }
}

impl PtyAuthorityImpl {
    pub fn new(config: PtyConfig) -> Self {
        let mut transcripts = TranscriptStore::new(config.transcript_root.clone());
        // #172: sessions a previous instance left open ended with it.
        let mut left_open = transcripts.end_sessions_of_previous_instance();
        // Astra's re-check (4 Dec): and those that ended on their own still replay.
        for session_id in transcripts.sessions_ended_on_their_own() {
            if !left_open.contains(&session_id) {
                left_open.push(session_id);
            }
        }
        // f39: and they are listed as ended, so the Terminal shows
        // them again with the output they had, replayed from the transcript.
        let mut state = State::default();
        let mut restored: Vec<Value> = left_open
            .iter()
            .filter_map(|session_id| transcripts.restart_ended_record(session_id))
            .collect();
        restored.sort_by(|left, right| left["startedAt"].as_str().cmp(&right["startedAt"].as_str()));
        let skip = restored.len().saturating_sub(MAX_ENDED_SESSIONS);
        state.ended.extend(restored.into_iter().skip(skip));
        Self {
            state: Arc::new(Mutex::new(state)),
            transcripts: TranscriptJournal::new(transcripts),
            config,
        }
    }

    /// The single entry point `commands::pty::dispatch` delegates into.
    ///
    /// The request has ALREADY been validated by the adapter; this never
    /// re-parses a shape the contract settled.
    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        match path {
            "pty.plan" => self.plan(request),
            "pty.start" => self.start(request),
            "pty.write" => self.write(request),
            "pty.resize" => self.resize(request),
            "pty.interrupt" => self.interrupt(request),
            "pty.close" => self.close(request),
            "pty.list" => self.list(),
            "pty.replay" => self.replay(request),
            _ => unauthorized(),
        }
    }

    /// Reserved starts count before any native host I/O. Ended transcript
    /// records do not keep Node resident; missing lock coverage is unknown.
    pub fn node_residency_count(&self) -> Option<usize> {
        let state = self.state.lock().ok()?;
        state.starting.len().checked_add(state.sessions.len())
    }

    fn next_session_id(state: &mut State) -> String {
        state.counter += 1;
        format!(
            "pty_{:x}_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis())
                .unwrap_or_default(),
            state.counter
        )
    }

    fn plan(&self, request: &Value) -> Value {
        let field = |key: &str| request.get(key).and_then(Value::as_str);
        let workspace_roots = self.config.workspace_roots.clone();
        let mut plan = build_spawn_plan(&PlanRequest {
            workspace_root: field("workspaceRoot").unwrap_or_default(),
            cwd: field("cwd"),
            shell: field("shell"),
            cols: request.get("cols").and_then(Value::as_i64),
            rows: request.get("rows").and_then(Value::as_i64),
            home: crate::platform::pty::home_directory(&|name| std::env::var(name).ok()).as_deref(),
            // The container is not the caller's to pick.
            admitted: &move |root: &std::path::Path| workspace_roots.is_admitted(root),
        });
        // The project it is opened in rides with the session (ui-1141).
        plan.workspace_id = field("workspaceId").map(str::to_owned);
        let Ok(mut state) = self.state.lock() else {
            return failure("codevalanche_pty_start_failed");
        };
        let session_id = Self::next_session_id(&mut state);
        // A blocked plan is still returned so the UI can explain WHY, but it is
        // never retained. A retained one is bounded in number and in age.
        if !plan.is_blocked() {
            let now = std::time::Instant::now();
            state.make_room_for_a_plan(now);
            state.plans.insert(
                session_id.clone(),
                RetainedPlan {
                    plan: plan.clone(),
                    planned_at: now,
                },
            );
        }
        json!({ "ok": true, "sessionId": session_id, "plan": plan })
    }

    /// The start gate, after the owner decision of 7 Oct 2026 (`pty_plan`'s
    /// docs): no prompt, no receipt.
    ///
    /// What still decides is the plan the HOST built and retained — admitted
    /// workspace, contained cwd, governed shell — and the renderer's flag in
    /// its one remaining meaning: `approved: false` is the person cancelling,
    /// and it denies. `true` grants nothing it did not already have. A plan
    /// that ever asks for approval again is refused: there is no surface left
    /// to grant it, and inventing a yes would be the defect
    /// `AUDIT-API-SURFACE-20260902` §4 closed.
    fn authorize_spawn(plan: &SpawnPlan, renderer_cancelled: bool) -> Result<(), Value> {
        if renderer_cancelled || !plan.may_spawn(false) {
            return Err(failure("codevalanche_pty_approval_required"));
        }
        Ok(())
    }

    fn start(&self, request: &Value) -> Value {
        let session_id = request
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        // THE RENDERER'S FLAG CAN ONLY DENY. `false` is the person cancelling
        // the start, and it stops here. `true` grants nothing: the plan the
        // host built is the whole authorization (see `authorize_spawn`).
        let renderer_cancelled = request.get("approved").and_then(Value::as_bool) == Some(false);
        let cols = request.get("cols").and_then(Value::as_i64);
        let rows = request.get("rows").and_then(Value::as_i64);

        // The plan is read, and the state lock RELEASED, before the gate. The
        // gate no longer waits on anybody (7 Oct 2026: no native prompt), so
        // this is no longer about a modal — the re-check below simply keeps a
        // start honest against a close or a second start in between.
        let plan = {
            let Ok(mut state) = self.state.lock() else {
                return failure("codevalanche_pty_start_failed");
            };
            // No plan means a blocked verdict, a cancelled one, or one that
            // waited too long. Either way there is no path to a spawn from here.
            let Some(retained) = state.plans.get(&session_id) else {
                return failure("codevalanche_pty_no_authorized_plan");
            };
            if retained.is_expired(std::time::Instant::now()) {
                state.plans.remove(&session_id);
                return failure("codevalanche_pty_no_authorized_plan");
            }
            let plan = retained.plan.clone();
            if state.sessions.contains_key(&session_id) || state.starting.contains_key(&session_id)
            {
                return failure("codevalanche_pty_session_exists");
            }
            plan
        };
        if plan.is_blocked() {
            return failure("codevalanche_pty_no_authorized_plan");
        }
        if let Err(refusal) = Self::authorize_spawn(&plan, renderer_cancelled) {
            return refusal;
        }

        let Ok(mut state) = self.state.lock() else {
            return failure("codevalanche_pty_start_failed");
        };
        // Re-checked under the lock: the plan could have been consumed, or a
        // session started under this id, since it was read.
        if !state.plans.contains_key(&session_id) {
            return failure("codevalanche_pty_no_authorized_plan");
        }
        if state.sessions.contains_key(&session_id) || state.starting.contains_key(&session_id) {
            return failure("codevalanche_pty_session_exists");
        }
        // THE CONTAINMENT GATE, AGAIN. The plan's verdict is from when it was
        // made; a link swapped in since (the cwd or the root turned into a
        // junction out of the workspace) must not inherit it. Re-decided here,
        // under the lock, on the plan's own paths.
        let workspace_roots = self.config.workspace_roots.clone();
        if !is_retained_plan_still_contained(&plan, &|root| workspace_roots.is_admitted(root)) {
            state.plans.remove(&session_id);
            crate::shell_log!(Warn, "pty_plan_containment_changed_before_start");
            return failure("codevalanche_pty_no_authorized_plan");
        }
        state.starting.insert(session_id.clone(), None);
        drop(state);
        let _pending = PendingStart {
            state: Arc::clone(&self.state),
            session_id: session_id.clone(),
        };

        // THE ENVIRONMENT GATE. Built here rather than taken from the caller: an
        // allow-list a call site can replace is not an allow-list.
        let environment = build_environment(&current_environment(), &[]);
        let (cols, rows) = clamp_viewport(
            cols.or(Some(i64::from(plan.cols))),
            rows.or(Some(i64::from(plan.rows))),
        );

        let executable = match resolve_host_executable(
            HOST_EXE_ENV,
            &crate::platform::pty::host_executable_name(),
            self.config.packaged_native_dir.as_deref(),
        ) {
            Ok(executable) => executable,
            Err(error) => return host_failure(error),
        };
        // Q82: the host starts the shell from an EMPTY environment, where a bare
        // `powershell.exe` is never found. The authority names the file, from
        // this process's own facts (see `resolve_shell_executable`).
        let Some(shell_executable) = resolve_shell_executable(
            &plan.invocation.executable,
            &|name| std::env::var(name).ok(),
            &crate::platform::pty::shell_file_is_executable,
        ) else {
            crate::shell_log!(Warn, "pty_shell_not_found:{}", plan.shell);
            return failure("codevalanche_pty_start_failed");
        };
        let mut host = match HostProcess::spawn(&executable, &[]) {
            Ok(host) => host,
            Err(error) => return host_failure(error),
        };
        {
            let Ok(mut state) = self.state.lock() else {
                return failure("codevalanche_pty_start_failed");
            };
            let Some(pending) = state.starting.get_mut(&session_id) else {
                return failure("codevalanche_pty_no_authorized_plan");
            };
            *pending = Some(host.kill_handle());
        }

        if let Err(error) = Self::handshake(&mut host) {
            return host_failure(error);
        }
        let opened = match Self::open_session(
            &mut host,
            &plan,
            &shell_executable,
            cols,
            rows,
            &environment.entries,
        ) {
            Ok(opened) => opened,
            Err(value) => return value,
        };

        let Ok(mut state) = self.state.lock() else {
            return failure("codevalanche_pty_start_failed");
        };
        // Close/shutdown can cancel while the native host is starting. A late
        // `opened` response never resurrects that session or its authorization.
        if !state.starting.contains_key(&session_id) || !state.plans.contains_key(&session_id) {
            return failure("codevalanche_pty_no_authorized_plan");
        }

        let started_at = now_iso();
        if let Ok(mut transcripts) = self.transcripts.store().lock() {
            transcripts.open(
                &session_id,
                TranscriptOpen {
                    started_at: &started_at,
                    shell: &plan.shell,
                    cwd: &plan.cwd,
                    workspace_root: &plan.workspace_root,
                    workspace_id: plan.workspace_id.as_deref(),
                    owner: serde_json::to_value(&plan.owner).unwrap_or(Value::Null),
                },
            );
        }

        let runtime = Arc::new(Mutex::new(SessionRuntime {
            replay: ReplayLog::new(super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
            utf8_pending: Vec::new(),
            redactor: (self.config.redactor_factory)(),
            redaction_notice_shown: false,
            redacted_spans: 0,
            redaction_failed_bytes: 0,
            dropped_bytes: 0,
            dropped_chunks: 0,
            closing_by_user: false,
            exit: None,
        }));
        // The native startup barrier publishes `opened` before output or exit.
        // Subsequent frames stay in the bounded FIFO until this pump owns them.
        let frames = host.take_frames();
        state.plans.remove(&session_id);
        let response = json!({
            "ok": true,
            "sessionId": session_id,
            "pid": opened.1,
            "startedAt": started_at,
            "owner": plan.owner,
            // Names only — the counts let a UI say "18 passed, 47 withheld"
            // without a value ever crossing the boundary (Law A4).
            "environment": {
                "allowedNames": environment.receipt.allowed_names,
                "withheldCount": environment.receipt.withheld_names.len(),
                "refusedNames": environment.receipt.refused_names,
            }
        });
        state.sessions.insert(
            session_id.clone(),
            LiveSession {
                host_kill: host.kill_handle(),
                host: Arc::new(Mutex::new(host)),
                host_session_id: opened.0,
                pid: opened.1,
                plan,
                started_at: started_at.clone(),
                runtime: runtime.clone(),
                last_interrupt_at: None,
            },
        );
        // The pump can now finalize a very short-lived session without racing
        // an insertion that has not happened yet.
        drop(state);
        self.spawn_pump(session_id, frames, runtime);

        response
    }

    /// App shutdown. Every PTY this authority created is terminated with its
    /// tree, so quitting Codevalanche cannot leave orphaned shells behind.
    pub fn shutdown(&self) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        for session in state.sessions.values() {
            if let Ok(mut runtime) = session.runtime.lock() {
                runtime.closing_by_user = true;
            }
        }
        let sessions = std::mem::take(&mut state.sessions);
        let starting = std::mem::take(&mut state.starting);
        state.plans.clear();
        drop(state);
        for host in starting.into_values().flatten() {
            host.terminate(std::time::Duration::from_secs(1));
        }
        for (session_id, session) in sessions {
            let settlement =
                Self::settle(&session_id, &session.runtime, &self.transcripts, None, true);
            Self::shutdown_session(&session, false);
            if let Ok(mut state) = self.state.lock() {
                Self::record_ended(&mut state, &session_id, &session);
            }
            if let Some(settlement) = settlement {
                Self::emit_settlement(&self.config.frame_sink, settlement);
            }
        }
        // Fatal teardown and Windows session-end have an outer deadline.
        self.transcripts.drained(std::time::Duration::from_secs(3));
    }

    pub(super) fn drain_for_quit(&self) -> Result<(), String> {
        self.transcripts.drain_for_quit()
    }

    pub(super) fn drain_for_update(&self) -> Result<(), String> {
        self.transcripts.flush(Some(std::time::Duration::from_secs(3)))
    }
}

/// A frame sink that goes nowhere. Used before a window exists.
pub fn null_frame_sink() -> FrameSink {
    Arc::new(|_frame| {})
}

/// The default factory until the redaction engine is ported.
pub fn fail_closed_redactor_factory() -> RedactorFactory {
    Arc::new(|| Box::new(FailClosedRedactor))
}

/// Admission, the start-time containment re-check, the retained-plan bounds
/// and the no-prompt start (owner decision, 7 Oct 2026), end to end.
#[cfg(test)]
#[path = "pty_start_gate_tests.rs"]
mod start_gate_tests;

#[cfg(test)]
#[path = "pty/tests.rs"]
mod tests;
