//! The refusal layer: every way a client can address a session that is gone,
//! dead, malformed or over quota, resolved to a TYPED error before anything
//! touches a kernel handle.
//!
//! This module is deliberately platform-independent and expressed against a
//! trait, so the refusal semantics can be proven exhaustively without spawning
//! a single shell. "Resize and write to a dead session are typed refusals,
//! never panics" is a claim about THIS file, and it is tested here.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use codevalanche_pty_protocol::{base64, dimensions_are_valid, ErrorCode, MAX_LIVE_SESSIONS};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionStatsView {
    pub alive: bool,
    pub total_bytes_from_child: u64,
    pub delivered_bytes: u64,
    pub dropped_bytes: u64,
    pub buffered_bytes: u64,
    pub peak_buffered_bytes: u64,
    pub buffer_capacity_bytes: u64,
}

/// What the registry needs from a session. Implemented by the real ConPTY
/// session on Windows and by a scripted fake in the tests below.
pub trait ManagedSession: Send + Sync {
    fn session_id(&self) -> &str;
    fn pid(&self) -> u32;
    fn is_alive(&self) -> bool;
    fn write_bytes(&self, bytes: &[u8]) -> bool;
    fn resize(&self, cols: u16, rows: u16) -> bool;
    fn interrupt(&self) -> bool;
    /// Kills the foreground command tree, keeping the shell, if it is the
    /// command the last `interrupt` reached. Any other command is interrupted
    /// instead, and the answer is zero. `None` is "could not be done".
    fn terminate_foreground(&self) -> Option<u32>;
    fn close(&self);
    /// A close acknowledgement requires completed cleanup. Backends with
    /// asynchronous reaping override this instead of equating "closed" with
    /// "the child has been collected".
    fn close_has_settled(&self) -> bool { !self.is_alive() }
    fn stats(&self) -> SessionStatsView;
}

#[derive(Default)]
pub struct SessionRegistry {
    sessions: Mutex<HashMap<String, Arc<dyn ManagedSession>>>,
}

/// Refuses strings that Win32 would truncate at an embedded NUL.
pub fn validate_open_arguments(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
) -> Result<(), ErrorCode> {
    if command.contains('\0')
        || args.iter().any(|arg| arg.contains('\0'))
        || cwd.is_some_and(|path| path.contains('\0'))
    {
        Err(ErrorCode::SpawnFailed)
    } else {
        Ok(())
    }
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Admission control. An unbounded registry is an unbounded number of
    /// shells; the 9th is refused, not queued and not silently dropped.
    #[expect(
        clippy::expect_used,
        reason = "a poisoned lifecycle registry means session bookkeeping panicked; continuing could address inconsistent session state"
    )]
    pub fn insert(&self, session: Arc<dyn ManagedSession>) -> Result<(), ErrorCode> {
        let mut sessions = self.sessions.lock().expect("registry mutex poisoned");
        if sessions.len() >= MAX_LIVE_SESSIONS {
            return Err(ErrorCode::SessionLimitReached);
        }
        sessions.insert(session.session_id().to_string(), session);
        Ok(())
    }

    #[expect(
        clippy::expect_used,
        reason = "a poisoned lifecycle registry means session bookkeeping panicked; continuing could address inconsistent session state"
    )]
    pub fn has_capacity(&self) -> bool {
        self.sessions.lock().expect("registry mutex poisoned").len() < MAX_LIVE_SESSIONS
    }

    #[expect(
        clippy::expect_used,
        reason = "a poisoned lifecycle registry means session bookkeeping panicked; continuing could address inconsistent session state"
    )]
    fn lookup(&self, session_id: &str) -> Result<Arc<dyn ManagedSession>, ErrorCode> {
        self.sessions
            .lock()
            .expect("registry mutex poisoned")
            .get(session_id)
            .cloned()
            .ok_or(ErrorCode::UnknownSession)
    }

    /// Order of refusals matters and is asserted in the tests: an unknown
    /// session outranks a malformed payload, because the caller's first error
    /// is the one worth reporting; a dead session outranks the write attempt,
    /// because the point is to refuse BEFORE the side effect.
    pub fn write(&self, session_id: &str, data_base64: &str) -> Result<(), ErrorCode> {
        let session = self.lookup(session_id)?;
        if !session.is_alive() {
            return Err(ErrorCode::SessionNotAlive);
        }
        let bytes = base64::decode(data_base64).ok_or(ErrorCode::PayloadNotBase64)?;
        if session.write_bytes(&bytes) {
            Ok(())
        } else {
            Err(ErrorCode::WriteFailed)
        }
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), ErrorCode> {
        let session = self.lookup(session_id)?;
        if !dimensions_are_valid(cols, rows) {
            return Err(ErrorCode::InvalidDimensions);
        }
        if !session.is_alive() {
            return Err(ErrorCode::SessionNotAlive);
        }
        if session.resize(cols, rows) {
            Ok(())
        } else {
            Err(ErrorCode::SessionNotAlive)
        }
    }

    /// Ctrl+C is an acknowledged control operation, deliberately separate from
    /// arbitrary terminal input. A dead session is refused before its native
    /// handles are touched.
    pub fn interrupt(&self, session_id: &str) -> Result<(), ErrorCode> {
        let session = self.lookup(session_id)?;
        if !session.is_alive() {
            return Err(ErrorCode::SessionNotAlive);
        }
        if session.interrupt() {
            Ok(())
        } else {
            Err(ErrorCode::InterruptFailed)
        }
    }

    /// The escalation, refused in the same order as `interrupt`: an unknown
    /// session outranks a dead one, and a dead one is refused before any handle
    /// is touched. A session whose job cannot be read is `terminate_failed`,
    /// never a silent "terminated zero".
    pub fn terminate(&self, session_id: &str) -> Result<u32, ErrorCode> {
        let session = self.lookup(session_id)?;
        if !session.is_alive() {
            return Err(ErrorCode::SessionNotAlive);
        }
        session
            .terminate_foreground()
            .ok_or(ErrorCode::TerminateFailed)
    }

    /// Closing is idempotent from the client's point of view only in the sense
    /// that a second close reports `unknown_session` — the session really is
    /// gone. What must never happen is a second kernel-level teardown.
    #[expect(
        clippy::expect_used,
        reason = "a poisoned lifecycle registry means session bookkeeping panicked; continuing could address inconsistent session state"
    )]
    pub fn close(&self, session_id: &str) -> Result<(), ErrorCode> {
        let session = self
            .sessions
            .lock()
            .expect("registry mutex poisoned")
            .remove(session_id)
            .ok_or(ErrorCode::UnknownSession)?;
        session.close();
        if session.close_has_settled() {
            Ok(())
        } else {
            self.sessions.lock().expect("registry mutex poisoned").insert(session_id.to_owned(), session);
            Err(ErrorCode::TerminateFailed)
        }
    }

    pub fn stats(&self, session_id: &str) -> Result<SessionStatsView, ErrorCode> {
        Ok(self.lookup(session_id)?.stats())
    }

    /// Collects every remaining session. Called on clean shutdown; the kernel
    /// job is what covers the UNclean paths.
    #[expect(
        clippy::expect_used,
        reason = "a poisoned lifecycle registry means session bookkeeping panicked; continuing could address inconsistent session state"
    )]
    pub fn close_all(&self) -> bool {
        let drained: Vec<Arc<dyn ManagedSession>> = self
            .sessions
            .lock()
            .expect("registry mutex poisoned")
            .drain()
            .map(|(_, session)| session)
            .collect();
        let mut settled = true;
        for session in drained {
            session.close();
            settled &= session.close_has_settled();
        }
        settled
    }

    #[expect(
        clippy::expect_used,
        reason = "a poisoned lifecycle registry means session bookkeeping panicked; continuing could address inconsistent session state"
    )]
    pub fn len(&self) -> usize {
        self.sessions.lock().expect("registry mutex poisoned").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "fixture session admission must succeed before each refusal or lifecycle assertion"
)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[test]
    fn wire_open_with_nul_in_any_native_argument_is_a_typed_refusal() {
        for json in [
            r#"{"type":"open","id":1,"command":"cmd.exe\u0000other.exe","cols":80,"rows":24}"#,
            r#"{"type":"open","id":2,"command":"cmd.exe","args":["/c","echo\u0000other"],"cols":80,"rows":24}"#,
            r#"{"type":"open","id":3,"command":"cmd.exe","cwd":"C:\\work\u0000elsewhere","cols":80,"rows":24}"#,
        ] {
            let request: codevalanche_pty_protocol::ClientMessage =
                serde_json::from_str(json).unwrap();
            let codevalanche_pty_protocol::ClientMessage::Open {
                command, args, cwd, ..
            } = request
            else {
                panic!("fixture must be an open request");
            };
            assert_eq!(
                validate_open_arguments(&command, &args, cwd.as_deref()),
                Err(ErrorCode::SpawnFailed),
                "request must be refused before the native spawn: {json}"
            );
        }
    }

    #[test]
    fn open_preflight_preserves_nul_free_strings() {
        assert_eq!(validate_open_arguments("cmd.exe", &[], None), Ok(()));
        assert_eq!(
            validate_open_arguments(
                "C:\\Program Files\\shell.exe",
                &["".to_owned(), "echo café".to_owned()],
                Some("C:\\work folder"),
            ),
            Ok(())
        );
    }

    struct FakeSession {
        close_settles: bool,
        id: String,
        alive: AtomicBool,
        writes_succeed: bool,
        closes: AtomicUsize,
        /// What `terminate_foreground` answers: `None` models a job whose
        /// membership could not be read.
        foreground: Option<u32>,
    }

    impl FakeSession {
        fn new(id: &str) -> Arc<Self> {
            Arc::new(Self {
                close_settles: true,
                id: id.to_string(),
                alive: AtomicBool::new(true),
                writes_succeed: true,
                closes: AtomicUsize::new(0),
                foreground: Some(2),
            })
        }
        fn failing_writes(id: &str) -> Arc<Self> {
            Arc::new(Self {
                close_settles: true,
                id: id.to_string(),
                alive: AtomicBool::new(true),
                writes_succeed: false,
                closes: AtomicUsize::new(0),
                foreground: Some(2),
            })
        }
        fn with_foreground(id: &str, foreground: Option<u32>) -> Arc<Self> {
            Arc::new(Self {
                close_settles: true,
                id: id.to_string(),
                alive: AtomicBool::new(true),
                writes_succeed: true,
                closes: AtomicUsize::new(0),
                foreground,
            })
        }
    }

    impl ManagedSession for FakeSession {
        fn session_id(&self) -> &str {
            &self.id
        }
        fn pid(&self) -> u32 {
            4242
        }
        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
        fn write_bytes(&self, _bytes: &[u8]) -> bool {
            self.writes_succeed
        }
        fn resize(&self, _cols: u16, _rows: u16) -> bool {
            self.is_alive()
        }
        fn interrupt(&self) -> bool {
            self.writes_succeed && self.is_alive()
        }
        fn terminate_foreground(&self) -> Option<u32> {
            self.foreground
        }
        fn close(&self) {
            self.closes.fetch_add(1, Ordering::SeqCst);
            if self.close_settles { self.alive.store(false, Ordering::SeqCst); }
        }
        fn stats(&self) -> SessionStatsView {
            SessionStatsView {
                alive: self.is_alive(),
                total_bytes_from_child: 0,
                delivered_bytes: 0,
                dropped_bytes: 0,
                buffered_bytes: 0,
                peak_buffered_bytes: 0,
                buffer_capacity_bytes: 0,
            }
        }
    }

    #[test]
    fn an_unsettled_close_is_refused_instead_of_acknowledged() {
        let registry = SessionRegistry::new();
        let mut session = FakeSession::new("uncertain");
        Arc::get_mut(&mut session).unwrap().close_settles = false;
        registry.insert(session).unwrap();
        assert_eq!(registry.close("uncertain"), Err(ErrorCode::TerminateFailed));
    }

    #[test]
    fn writing_to_an_unknown_session_is_a_typed_refusal() {
        let registry = SessionRegistry::new();
        assert_eq!(
            registry.write("nope", "aGk="),
            Err(ErrorCode::UnknownSession)
        );
    }

    #[test]
    fn writing_to_a_dead_session_is_refused_before_the_handle_is_touched() {
        let registry = SessionRegistry::new();
        let session = FakeSession::new("s1");
        registry.insert(session.clone()).unwrap();
        session.alive.store(false, Ordering::SeqCst);
        assert_eq!(
            registry.write("s1", "aGk="),
            Err(ErrorCode::SessionNotAlive)
        );
    }

    #[test]
    fn resizing_a_dead_session_is_a_typed_refusal_not_a_panic() {
        let registry = SessionRegistry::new();
        let session = FakeSession::new("s1");
        registry.insert(session.clone()).unwrap();
        session.alive.store(false, Ordering::SeqCst);
        assert_eq!(
            registry.resize("s1", 80, 24),
            Err(ErrorCode::SessionNotAlive)
        );
        assert_eq!(
            registry.resize("gone", 80, 24),
            Err(ErrorCode::UnknownSession)
        );
    }

    #[test]
    fn absurd_dimensions_are_refused_on_a_live_session() {
        let registry = SessionRegistry::new();
        registry.insert(FakeSession::new("s1")).unwrap();
        assert_eq!(
            registry.resize("s1", 0, 24),
            Err(ErrorCode::InvalidDimensions)
        );
        assert_eq!(
            registry.resize("s1", 80, 60000),
            Err(ErrorCode::InvalidDimensions)
        );
        assert_eq!(registry.resize("s1", 80, 24), Ok(()));
    }

    #[test]
    fn a_non_base64_payload_never_reaches_the_shell() {
        let registry = SessionRegistry::new();
        registry.insert(FakeSession::new("s1")).unwrap();
        assert_eq!(
            registry.write("s1", "not base64!!"),
            Err(ErrorCode::PayloadNotBase64)
        );
    }

    #[test]
    fn internally_padded_base64_is_refused_before_the_shell_write() {
        let registry = SessionRegistry::new();
        registry.insert(FakeSession::failing_writes("s1")).unwrap();
        assert_eq!(
            registry.write("s1", "YQ==Yg=="),
            Err(ErrorCode::PayloadNotBase64)
        );
    }

    #[test]
    fn an_os_level_write_failure_is_reported_not_swallowed() {
        let registry = SessionRegistry::new();
        registry.insert(FakeSession::failing_writes("s1")).unwrap();
        assert_eq!(registry.write("s1", "aGk="), Err(ErrorCode::WriteFailed));
    }

    #[test]
    fn noncanonical_base64_is_refused_before_the_shell_write() {
        let registry = SessionRegistry::new();
        registry.insert(FakeSession::failing_writes("s1")).unwrap();
        assert_eq!(
            registry.write("s1", "Zh=="),
            Err(ErrorCode::PayloadNotBase64)
        );
        assert_eq!(
            registry.write("s1", "Zm9="),
            Err(ErrorCode::PayloadNotBase64)
        );
    }

    #[test]
    fn the_session_limit_refuses_rather_than_leaks() {
        let registry = SessionRegistry::new();
        for index in 0..MAX_LIVE_SESSIONS {
            registry
                .insert(FakeSession::new(&format!("s{index}")))
                .unwrap();
        }
        assert!(!registry.has_capacity());
        assert_eq!(
            registry.insert(FakeSession::new("one-too-many")),
            Err(ErrorCode::SessionLimitReached)
        );
    }

    #[test]
    fn closing_twice_tears_down_exactly_once() {
        let registry = SessionRegistry::new();
        let session = FakeSession::new("s1");
        registry.insert(session.clone()).unwrap();
        assert_eq!(registry.close("s1"), Ok(()));
        assert_eq!(registry.close("s1"), Err(ErrorCode::UnknownSession));
        assert_eq!(
            session.closes.load(Ordering::SeqCst),
            1,
            "a second close must not run a second kernel teardown"
        );
    }

    #[test]
    fn close_all_collects_every_remaining_session() {
        let registry = SessionRegistry::new();
        let sessions: Vec<_> = (0..4).map(|i| FakeSession::new(&format!("s{i}"))).collect();
        for session in &sessions {
            registry.insert(session.clone()).unwrap();
        }
        registry.close_all();
        assert!(registry.is_empty());
        for session in &sessions {
            assert_eq!(session.closes.load(Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn the_escalation_refuses_an_unknown_or_dead_session_before_any_kill() {
        let registry = SessionRegistry::new();
        assert_eq!(registry.terminate("ghost"), Err(ErrorCode::UnknownSession));
        let session = FakeSession::new("s1");
        registry.insert(session.clone()).unwrap();
        session.alive.store(false, Ordering::SeqCst);
        assert_eq!(registry.terminate("s1"), Err(ErrorCode::SessionNotAlive));
    }

    #[test]
    fn terminating_nothing_is_an_answer_and_an_unreadable_job_is_a_refusal() {
        // The whole reason the escalation reports a COUNT: "the command was
        // already gone" and "I could not tell what was running" are different
        // facts, and a caller that conflates them escalates blind.
        let registry = SessionRegistry::new();
        registry
            .insert(FakeSession::with_foreground("idle", Some(0)))
            .unwrap();
        registry
            .insert(FakeSession::with_foreground("busy", Some(3)))
            .unwrap();
        registry
            .insert(FakeSession::with_foreground("opaque", None))
            .unwrap();
        assert_eq!(registry.terminate("idle"), Ok(0));
        assert_eq!(registry.terminate("busy"), Ok(3));
        assert_eq!(
            registry.terminate("opaque"),
            Err(ErrorCode::TerminateFailed),
            "an unreadable job must never be reported as a successful termination of zero"
        );
    }

    #[test]
    fn stats_on_an_unknown_session_is_a_typed_refusal() {
        let registry = SessionRegistry::new();
        assert_eq!(registry.stats("ghost"), Err(ErrorCode::UnknownSession));
    }
}
