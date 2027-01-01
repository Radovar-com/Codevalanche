//! Required in-process owner primitives. No HTTP-shaped owner delegation.
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::sync::{Arc, atomic::AtomicBool};

pub struct Scope<'a> { pub ctx: &'a ProjectsContext, pub manifest: &'a Value, pub conversation_id: &'a str }
pub trait ConversationOwner: Send + Sync {
    /// Resolve aliases and reject permanently deleted scopes under native authority.
    fn canonical_id(&self, ctx: &ProjectsContext, manifest: &Value, id: &str, mutation: bool) -> ProjectsResult<String>;
    /// `withSession`'s door for every workspace route that names a
    /// conversation: a PURGED conversation (an archive tombstone) is a 404
    /// whatever the method, before the handler runs. The id is the raw one
    /// the request carried.
    fn assert_not_purged(&self, ctx: &ProjectsContext, manifest: &Value, id: &str) -> ProjectsResult<()>;
}
pub struct DraftConversationRequest {
    pub idempotency_key:String,pub title:String,pub model_id:Option<String>,
    pub reasoning_effort:Option<String>,pub permission_value:Option<String>,
}
/// FN4 primitive used by the native queue driver, outside request JSON.
pub trait DraftConversationOwner: Send + Sync {
    fn create(&self,ctx:&ProjectsContext,manifest:&Value,request:&DraftConversationRequest)->ProjectsResult<String>;
}
pub trait BrowserOwner: Send + Sync {
    fn wait_commands(&self, ctx: &ProjectsContext, manifest: &Value, client: &str, wait_ms: u64, cancelled: &AtomicBool) -> ProjectsResult<Option<Vec<Value>>>;
    fn register(&self, ctx: &ProjectsContext, manifest: &Value, client: &str, screenshots: bool) -> ProjectsResult<()>;
    fn unregister(&self, ctx: &ProjectsContext, manifest: &Value, client: &str) -> ProjectsResult<()>;
    /// The person took over (`held`) or gave back a tab; false for a client that is not this project's.
    fn hold(&self, ctx: &ProjectsContext, manifest: &Value, client: &str, tab: &str, held: bool) -> ProjectsResult<bool>;
    fn begin(&self, ctx: &ProjectsContext, manifest: &Value, client: &str, command: &str) -> ProjectsResult<bool>;
    fn complete(&self, ctx: &ProjectsContext, manifest: &Value, client: &str, command: &str, result: &Value) -> ProjectsResult<bool>;
}
#[derive(Clone, Copy)]
pub enum ComputerDecision { AllowOnce, AllowAlways, Deny }
pub trait ComputerUseOwner: Send + Sync {
    fn session(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Option<Value>>;
    fn stop(&self, ctx: &ProjectsContext, manifest: &Value, session: &str) -> ProjectsResult<Value>;
    fn decide(&self, ctx: &ProjectsContext, manifest: &Value, nonce: &str, decision: ComputerDecision) -> ProjectsResult<Value>;
}
pub struct HarnessTurn { pub kept: bool, pub run_id: Option<String>, pub running: bool }
/// `reason`: `process_ended`, or why this app stopped the work (M0-8:
/// `account_changed`, `credentials_missing`, `account_unreadable`,
/// `access_revoked`, `setup_changed`, `stopped_on_error`).
/// `closure_confirmed`: false when the app asked the process to stop but
/// could not confirm it stopped. `closure_assumed` (S37-05): nobody saw it
/// close; it ended with the app's last process (then `closure_confirmed`
/// is false too).
pub struct DroppedWork { pub run_id: String, pub task_count: u64, pub reason: String, pub closure_confirmed: bool, pub closure_assumed: bool,
    /// The app started the agent again by itself and told it what stopped ("Reia singură").
    pub resumed: bool }
pub trait HarnessTurnOwner: Send + Sync {
    fn retained(&self, scope: &Scope<'_>) -> ProjectsResult<HarnessTurn>;
    fn dropped(&self, scope: &Scope<'_>) -> ProjectsResult<Option<DroppedWork>>;
}
/// Held across the owner observation and journal recovery.
pub trait TurnRecoveryGuard: Send {
    /// True only for an actual physical process-death observation.
    fn owner_is_dead(&self, store:&codevalanche_fs_journal::turn::TurnStore, turn:&codevalanche_fs_journal::turn::TurnRecord) -> ProjectsResult<bool>;
}
pub trait TurnMutationOwner: Send + Sync {
    /// Only for a known run in this project that could not take its own snapshot.
    fn undo_blocked_by_overlap(&self, _ctx: &ProjectsContext, _manifest: &Value, _run_id: &str) -> ProjectsResult<bool> {
        Ok(false)
    }
    /// Whether work nobody waits for may use the disk now: the app has started and no agent works.
    fn quiet(&self) -> bool {
        true
    }
    /// The copies a project's first turn needs are made, or cannot be: its next turn may have its
    /// Undo. `room`: false when they were deleted because the disk is short.
    fn copies_settled(&self, _root: &std::path::Path, _profile: &std::path::Path, _room: bool) {}
    /// Whether the run changed files by a command that nothing here can put back. `lost`: its
    /// snapshot was begun and could not be finished.
    fn commands_without_undo(&self, _ctx: &ProjectsContext, _manifest: &Value, _run_id: &str, _lost: bool) -> ProjectsResult<bool> {
        Ok(false)
    }
    /// Why nothing here can put back what the run may have changed: `copy_late`, `copy_none`,
    /// `copy_pending` or `copy_waiting` (the copies go on, said once or already said), or
    /// `lost` when its snapshot was begun and could not be finished.
    fn undo_unavailable(&self, _ctx: &ProjectsContext, _manifest: &Value, _run_id: &str, _lost: bool) -> ProjectsResult<Option<&'static str>> {
        Ok(None)
    }
    /// Whether the run did nothing but answer in words, by its own journal.
    fn spoke_only(&self, _manifest: &Value, _run_id: &str) -> bool {
        false
    }
    /// The recorded checkout for a native worker run, never a request path.
    fn snapshot_checkout(&self, _ctx: &ProjectsContext, _manifest: &Value, _run_id: &str) -> ProjectsResult<Option<std::path::PathBuf>> {
        Ok(None)
    }
    fn reserve_recovery<'a>(&'a self, ctx:&ProjectsContext, manifest:&Value) -> ProjectsResult<Box<dyn TurnRecoveryGuard+'a>>;
    /// When the agent of this turn was last heard, by its own journal. None: nobody can say, and
    /// what the app was killed over is then never taken back.
    fn last_sign_ms(&self, _turn_id: &str) -> ProjectsResult<Option<i64>> {
        Ok(None)
    }
    /// Repeat the turn's own tests on copies of its old and new code. True when
    /// they failed before and pass now, with the tests' names; None says nothing.
    fn recheck(&self, _ctx: &ProjectsContext, _manifest: &Value, _run_id: &str, _store: &codevalanche_fs_journal::turn::TurnStore,
        _record: &codevalanche_fs_journal::turn::TurnRecord, _folder: &std::path::Path) -> ProjectsResult<Option<(bool, Vec<String>)>> {
        Ok(None)
    }
    /// Stop this turn's own writer and close its snapshot before undo or redo.
    fn prepare_mutation(&self, ctx: &ProjectsContext, manifest: &Value, store: &codevalanche_fs_journal::turn::TurnStore, turn_id: &str) -> ProjectsResult<()>;
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueueRunStatus { Running, Completed, Failed, Interrupted, CancelRequested, Cancelled, Paused, Unknown }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimRecoveryEvidence { LiveRun, NoLiveRun, Unknown }
pub trait QueueAdmissionGuard {}
pub trait QueueRunOwner: Send + Sync {
    /// Shared with direct native admission; held across the durable queue CAS.
    fn admission_guard<'a>(&'a self,scope:&Scope<'_>)->ProjectsResult<Box<dyn QueueAdmissionGuard+'a>>;
    fn occupied(&self, scope: &Scope<'_>) -> ProjectsResult<bool>;
    fn run_status(&self, scope: &Scope<'_>, run_id: &str, kind: &str) -> ProjectsResult<QueueRunStatus>;
    fn recovery_evidence(&self, scope: &Scope<'_>, row: &Value) -> ProjectsResult<ClaimRecoveryEvidence>;
    /// Must match the prepared native journal's committed run.started payload.
    fn verify_start_binding(&self, scope: &Scope<'_>, row: &Value, run_id: &str, kind: &str) -> ProjectsResult<bool>;
    fn wake(&self, scope: &Scope<'_>);
    /// Resolve a timer or monitor against its conversation. No authoritative
    /// answer means no delivery or claim.
    fn current_wake_template(&self, _: &Scope<'_>, _: &Value) -> Option<Value> {
        None
    }
    /// #184: the conversation is deleted or purged, so a claim on it is
    /// refused (`conversation_deleted`). Only the production owner can see
    /// FN4's index and tombstones; the rest answer "not deleted".
    fn conversation_deleted(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    /// F04: whether a turn nobody asked for now (`queue::automatic`) has to
    /// wait here: the project is paused, or its owner stopped this agent.
    fn holds_automatic(&self, _: &Scope<'_>) -> bool {
        false
    }
    /// Whether such a wait was seen here and is over. Answers `true` once.
    fn take_ended_hold(&self, _: &Scope<'_>) -> bool {
        false
    }
}
pub struct WorkspaceServices {
    pub conversations: Arc<dyn ConversationOwner>,
    pub browser: Arc<dyn BrowserOwner>,
    pub computer: Arc<dyn ComputerUseOwner>,
    pub harness: Arc<dyn HarnessTurnOwner>,
    pub turns: Arc<dyn TurnMutationOwner>,
    pub queue: Arc<dyn QueueRunOwner>,
}
