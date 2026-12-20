//! n10 S3 (K7.8, K7.9, K7.10, K7.12): the journal of an action the owner
//! said "Yes" to on an app tool's own card, so its outcome is known
//! (`succeeded`, `failed`, or `unknown` when the run ended first).
//!
//! - The owner's yes writes an approval row ([`ApprovalLedger::grant`]) and
//!   uses it at once ([`ApprovalLedger::consume`]), which journals the action
//!   `pending` before it runs.
//! - A run that ended gets no row; its unused approvals are revoked and what
//!   it sent and never reported becomes `unknown` (K7.8, K7.9).
//! - n10 NATIV / B2-curat 0003b: the git guard and the local channel it
//!   asked over are deleted; old rows of a guarded push still read
//!   ([`ApprovalAction::GitPush`]).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rand::RngCore;
use serde::{Deserialize, Serialize};

/// K7.6: 600 s.
pub const APPROVAL_TTL_MS: i64 = 600_000;

/// One ref a push writes, with what the remote held before (`old`: `None`
/// when the guard could not read it, `Some("")` when the ref does not exist).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct RefUpdate {
    /// The object sent; `None` deletes the ref.
    pub source: Option<String>,
    pub destination: String,
    pub old: Option<String>,
}

/// One address of a configured remote, as the repository's config gives it:
/// `remote.<remote>.<key>` = `address` (`key`: `url`, `pushurl`, `lfsurl`
/// or `lfspushurl`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct RemoteAddress {
    pub remote: String,
    pub key: String,
    pub address: String,
}

/// S30 0013: the pre-push hook a push runs: where it is and a hash over its
/// content and the `hook.*` config entries (git's config-based hooks).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HookBinding {
    pub path: String,
    pub hash: String,
}

/// What exactly the owner says yes to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApprovalAction {
    /// A `git push` whose every ref the guard worked out.
    ///
    /// S30 0013 (RV2 N3): `pre_push_hook` is the pre-push hook the push
    /// runs (its path and a hash of it, with any `hook.*` config), so a hook
    /// written after the yes asks again. `None` when there is none; older
    /// rows have none.
    GitPush {
        repository: String,
        push_url: String,
        force: bool,
        updates: Vec<RefUpdate>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pre_push_hook: Option<HookBinding>,
    },
    /// A remote write the guard cannot work out ("cannot tell what leaves"):
    /// bound to the exact command, valid once. `remote_url` is the push URL
    /// of a `git push` the guard resolved from the repository (n10 S3 0044);
    /// absent when it could not, never guessed. Older rows have none.
    GitRaw {
        repository: String,
        subcommand: String,
        arguments: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remote_url: Option<String>,
        /// S30 0010 (G9): the addresses of every configured remote the
        /// command names (a remote writer that is not `git push`, such as
        /// `git subtree push origin …`), read when the owner is asked and
        /// read again before the run: the yes holds only while they are the
        /// same. Empty when it names none; older rows have none.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        remote_addresses: Vec<RemoteAddress>,
    },
    /// A command the harness itself runs after the owner's "Yes" on its own
    /// card (Claude Code's `ask` rules, K7.12 c): the exact command and the
    /// target the app computed for the card.
    ///
    /// `call` says it is a tool, not a shell command (n10 S3 0044): `server`
    /// (`null` for the app's own tools), `tool` and `arguments`, from the
    /// harness's question. A shell command has none; older rows have none.
    HarnessCommand {
        repository: String,
        command: String,
        target: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        call: Option<serde_json::Value>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub id: String,
    pub run_id: String,
    pub harness: String,
    pub action: ApprovalAction,
    pub granted_at_ms: i64,
    pub expires_at_ms: i64,
}

impl Grant {
    /// An approval the owner gives now for `action` on `run_id`.
    pub fn new(run_id: &str, harness: &str, action: ApprovalAction, now_ms: i64) -> Grant {
        Grant {
            id: new_token(),
            run_id: run_id.to_owned(),
            harness: harness.to_owned(),
            action,
            granted_at_ms: now_ms,
            expires_at_ms: now_ms + APPROVAL_TTL_MS,
        }
    }
}

/// Where approvals live. The app implements it on its store; `grant` is
/// called only from the owner's route, never from the channel.
pub trait ApprovalLedger: Send + Sync {
    fn grant(&self, grant: Grant) -> Result<(), String>;
    /// Atomically finds an unused, unexpired approval of `run_id` for exactly
    /// `action`, marks it used (journaling the action as about to be sent)
    /// and returns its id. Refusals: [`NO_MATCHING_APPROVAL`], or
    /// [`OUTCOME_UNKNOWN`] when the same action was started before and nobody
    /// knows whether it left (K7.10: never repeated on its own).
    fn consume(&self, run_id: &str, action: &ApprovalAction, now_ms: i64) -> Result<String, &'static str>;
    /// The owner's own yes on a card for exactly `action` ([`ApprovalJournal::record_owner_yes`]):
    /// as [`Self::consume`], except that an open row of the same action does
    /// not refuse it (n10-NATIV, ERATA E1: a retry is a new request with a
    /// new approval); the new run gets its own `pending` row (RV1 N1). A
    /// ledger that keeps no such rows answers as `consume`.
    fn consume_owner_yes(&self, run_id: &str, action: &ApprovalAction, now_ms: i64) -> Result<String, &'static str> {
        self.consume(run_id, action, now_ms)
    }
    /// K7.8: Stop on an agent revokes every approval of its run not yet used.
    fn revoke_run(&self, run_id: &str) -> usize;
    /// K7.9: what happened to the action an approval of `run_id` sent.
    /// Returns whether a journal row moved.
    fn finish(&self, run_id: &str, approval_id: &str, succeeded: bool, detail: serde_json::Value) -> bool;
    /// The run ended: what it sent and never reported is now of unknown
    /// outcome (K7.9). Returns how many actions.
    fn settle_run(&self, _run_id: &str) -> usize {
        0
    }
    /// K7.9: the action left and nobody knows whether it took effect (an
    /// error came back after it was sent). Returns whether a row moved.
    fn mark_unknown(&self, _run_id: &str, _approval_id: &str, _detail: serde_json::Value) -> bool {
        false
    }
}

pub const NO_MATCHING_APPROVAL: &str = "no_matching_approval";
pub const OUTCOME_UNKNOWN: &str = "outcome_unknown";
/// n10 S3 0052 (RV1 r13): the run the owner's "Yes" names ended on this
/// channel; nothing is approved or journaled for it.
pub const RUN_ENDED: &str = "run_ended";

/// In memory, for tests and as the reference behaviour of a ledger.
#[derive(Default)]
pub struct MemoryLedger {
    grants: Mutex<Vec<(Grant, bool)>>,
    results: Mutex<Vec<(String, bool)>>,
}

impl MemoryLedger {
    /// The results reported so far: (approval id, succeeded).
    pub fn results(&self) -> Vec<(String, bool)> {
        self.results.lock().map(|r| r.clone()).unwrap_or_default()
    }
}

impl ApprovalLedger for MemoryLedger {
    fn grant(&self, grant: Grant) -> Result<(), String> {
        self.grants.lock().map_err(|_| "ledger_poisoned".to_owned())?.push((grant, false));
        Ok(())
    }
    fn consume(&self, run_id: &str, action: &ApprovalAction, now_ms: i64) -> Result<String, &'static str> {
        let mut grants = self.grants.lock().map_err(|_| NO_MATCHING_APPROVAL)?;
        let (grant, used) = grants
            .iter_mut()
            .find(|(g, used)| !*used && g.run_id == run_id && &g.action == action && now_ms < g.expires_at_ms && now_ms >= g.granted_at_ms)
            .ok_or(NO_MATCHING_APPROVAL)?;
        *used = true;
        Ok(grant.id.clone())
    }
    fn revoke_run(&self, run_id: &str) -> usize {
        let Ok(mut grants) = self.grants.lock() else { return 0 };
        let before = grants.len();
        grants.retain(|(g, used)| *used || g.run_id != run_id);
        before - grants.len()
    }
    fn finish(&self, run_id: &str, approval_id: &str, succeeded: bool, _detail: serde_json::Value) -> bool {
        let used = self.grants.lock().is_ok_and(|g| g.iter().any(|(g, used)| *used && g.id == approval_id && g.run_id == run_id));
        let Ok(mut results) = self.results.lock() else { return false };
        if !used || results.iter().any(|(id, _)| id == approval_id) {
            return false;
        }
        results.push((approval_id.to_owned(), succeeded));
        true
    }
}

/// One run on the journal: its run id.
struct Run {
    run_id: String,
}

/// The app's journal of the owner's yes. One per app; each agent run
/// registers for a token that ends with the run ([`RunApproval`]).
pub struct ApprovalJournal {
    runs: Mutex<HashMap<String, Run>>,
    /// n10 S3 0052: the runs whose last token ended. Changed only while the
    /// `runs` lock is held (lock order: runs, then this, then the database).
    ended: Mutex<EndedRuns>,
    ledger: Arc<dyn ApprovalLedger>,
}

impl ApprovalJournal {
    pub fn new(ledger: Arc<dyn ApprovalLedger>) -> ApprovalJournal {
        ApprovalJournal { runs: Mutex::default(), ended: Mutex::default(), ledger }
    }

    /// A new token for one run.
    pub fn register_run(&self, run_id: &str) -> String {
        let token = new_token();
        let mut runs = self.runs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        runs.insert(token.clone(), Run { run_id: run_id.to_owned() });
        self.ended.lock().unwrap_or_else(std::sync::PoisonError::into_inner).forget(run_id);
        drop(runs);
        token
    }

    /// The run ended (finished or stopped): every approval of the run not
    /// yet used is revoked (K7.8) and what it sent and never reported is of
    /// unknown outcome (K7.9), once its last token ended.
    pub fn end_run(&self, token: &str) {
        let ended = {
            let mut runs = self.runs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let run = runs.remove(token);
            if let Some(run) = &run {
                if !runs.values().any(|other| other.run_id == run.run_id) {
                    self.ended.lock().unwrap_or_else(std::sync::PoisonError::into_inner).add(&run.run_id);
                }
            }
            run
        };
        if let Some(run) = ended {
            self.ledger.revoke_run(&run.run_id);
            self.ledger.settle_run(&run.run_id);
        }
    }

    /// K7.12 c: the owner said "Yes" on an app tool's card. An approval row
    /// is written and used at once (the tool runs now), which journals the
    /// action `pending`.
    ///
    /// n10 S3 0052 (RV1 r13): a run whose last token already ended gets
    /// [`RUN_ENDED`] and nothing is written. The check and the write are one
    /// step under the runs lock, so a Stop either comes after the row (and
    /// settles it) or before (and refuses it). A run that never registered
    /// here (a harness's own turn on a kept CLI, a test) is answered as before.
    pub fn record_owner_yes(&self, run_id: &str, harness: &str, action: ApprovalAction, now_ms: i64) -> Result<String, String> {
        let runs = self.runs.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let live = runs.values().any(|run| run.run_id == run_id);
        if !live && self.ended.lock().unwrap_or_else(std::sync::PoisonError::into_inner).contains(run_id) {
            return Err(RUN_ENDED.to_owned());
        }
        let grant = Grant::new(run_id, harness, action.clone(), now_ms);
        self.ledger.grant(grant)?;
        let used = self.ledger.consume_owner_yes(run_id, &action, now_ms).map_err(str::to_owned);
        drop(runs);
        used
    }

    /// K7.9: the result of an action the owner approved. Once per approval.
    pub fn finish(&self, run_id: &str, approval_id: &str, succeeded: bool, detail: serde_json::Value) -> bool {
        self.ledger.finish(run_id, approval_id, succeeded, detail)
    }

    /// K7.9: an app tool's action was sent and its outcome is not known.
    pub fn mark_unknown(&self, run_id: &str, approval_id: &str, detail: serde_json::Value) -> bool {
        self.ledger.mark_unknown(run_id, approval_id, detail)
    }
}

/// The runs that ended on this journal, newest kept (bounded: a session
/// that ran more than `KEPT` runs forgets the oldest).
#[derive(Default)]
struct EndedRuns {
    ids: std::collections::HashSet<String>,
    order: std::collections::VecDeque<String>,
}

impl EndedRuns {
    const KEPT: usize = 10_000;
    fn add(&mut self, run_id: &str) {
        if self.ids.insert(run_id.to_owned()) {
            self.order.push_back(run_id.to_owned());
            if self.order.len() > Self::KEPT {
                if let Some(oldest) = self.order.pop_front() {
                    self.ids.remove(&oldest);
                }
            }
        }
    }
    fn forget(&mut self, run_id: &str) {
        if self.ids.remove(run_id) {
            self.order.retain(|id| id != run_id);
        }
    }
    fn contains(&self, run_id: &str) -> bool {
        self.ids.contains(run_id)
    }
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The app's one journal, once made ([`install`]).
static INSTALLED: std::sync::OnceLock<ApprovalJournal> = std::sync::OnceLock::new();

/// Makes `journal` the app's journal; agent runs register with it through
/// [`RunApproval::register`]. A second install is refused (returns false).
pub fn install(journal: ApprovalJournal) -> bool {
    INSTALLED.set(journal).is_ok()
}

pub fn installed() -> Option<&'static ApprovalJournal> {
    INSTALLED.get()
}

/// One agent run's place on the journal: when dropped (the run ended or was
/// stopped), its unused approvals are revoked and its unreported actions
/// become `unknown`. The agent process is given nothing.
pub struct RunApproval {
    journal: &'static ApprovalJournal,
    token: String,
}

impl RunApproval {
    /// `None` when the app has no journal (tests, tools).
    pub fn register(run_id: &str) -> Option<RunApproval> {
        Some(RunApproval::on(installed()?, run_id))
    }
    pub fn on(journal: &'static ApprovalJournal, run_id: &str) -> RunApproval {
        RunApproval { journal, token: journal.register_run(run_id) }
    }
}

impl Drop for RunApproval {
    fn drop(&mut self) {
        self.journal.end_run(&self.token);
    }
}

impl std::fmt::Debug for RunApproval {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RunApproval").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push(updates: &[(&str, &str, &str)]) -> ApprovalAction {
        ApprovalAction::GitPush {
            repository: "/w/.git".into(),
            push_url: "/r.git".into(),
            force: false,
            updates: updates
                .iter()
                .map(|(s, d, o)| RefUpdate { source: Some((*s).into()), destination: (*d).into(), old: Some((*o).into()) })
                .collect(),
            pre_push_hook: None,
        }
    }

    fn tool(command: &str) -> ApprovalAction {
        ApprovalAction::HarnessCommand { repository: "/w".into(), command: command.into(), target: serde_json::Value::Null, call: None }
    }

    const NOW: i64 = 1_000_000;

    fn fixture() -> (Arc<MemoryLedger>, ApprovalJournal) {
        let ledger = Arc::new(MemoryLedger::default());
        (ledger.clone(), ApprovalJournal::new(ledger))
    }

    /// n10 S3 0052 (RV1 r13): a yes after the run's last token ended writes
    /// nothing; while another token of the run lives, after it registered
    /// again, or for a run that never registered, it is answered as before.
    #[test]
    fn n10_s3_0052_a_yes_after_the_run_ended_writes_nothing() {
        let (ledger, journal) = fixture();
        let action = tool("supabase.change drop table x");
        let grants_of = |run: &str| ledger.grants.lock().unwrap().iter().filter(|(g, _)| g.run_id == run).count();
        let token = journal.register_run("run-e");
        journal.end_run(&token);
        assert_eq!(journal.record_owner_yes("run-e", "claude", action.clone(), NOW), Err(RUN_ENDED.to_owned()));
        assert_eq!(grants_of("run-e"), 0, "nothing approved for an ended run");

        let (a, b) = (journal.register_run("run-two"), journal.register_run("run-two"));
        journal.end_run(&a);
        assert!(journal.record_owner_yes("run-two", "claude", action.clone(), NOW).is_ok(), "another token still lives");
        journal.end_run(&b);
        assert_eq!(journal.record_owner_yes("run-two", "claude", tool("vercel.publish"), NOW), Err(RUN_ENDED.to_owned()));

        let again = journal.register_run("run-e");
        assert!(journal.record_owner_yes("run-e", "claude", action.clone(), NOW).is_ok(), "registered again: live");
        journal.end_run(&again);
        assert!(journal.record_owner_yes("run-never", "claude", action, NOW).is_ok(), "a run never registered: as before");
    }

    /// K7.8: the run's end revokes what it did not use.
    #[test]
    fn n10_s3_run_approval_ends_with_the_run() {
        let (ledger, journal) = fixture();
        let journal: &'static ApprovalJournal = Box::leak(Box::new(journal));
        let action = tool("supabase.change drop table x");
        let run = RunApproval::on(journal, "run1");
        ledger.grant(Grant::new("run1", "codex", action.clone(), NOW)).unwrap();
        drop(run);
        assert_eq!(ledger.consume("run1", &action, NOW + 1), Err(NO_MATCHING_APPROVAL), "revoked when the run ended");
        assert_eq!(ledger.revoke_run("run1"), 0, "nothing left to revoke");
    }

    /// K7.12 c: the owner's yes writes a used approval; its result is
    /// recorded once.
    #[test]
    fn n10_s3_owner_yes_on_an_app_tool_card_writes_a_used_approval() {
        let (ledger, journal) = fixture();
        let action = tool("supabase.change drop table x");
        let id = journal.record_owner_yes("run1", "claude", action.clone(), NOW).unwrap();
        assert!(!id.is_empty());
        assert_eq!(ledger.consume("run1", &action, NOW), Err(NO_MATCHING_APPROVAL), "used at once");
        assert!(journal.finish("run1", &id, true, serde_json::Value::Null), "its result is recorded");
        assert!(!journal.finish("run1", &id, false, serde_json::Value::Null), "once");
    }

    /// An approval expires after its time.
    #[test]
    fn n10_s3_approval_expires() {
        let (ledger, _) = fixture();
        let action = push(&[("c1", "refs/heads/main", "c0")]);
        ledger.grant(Grant::new("run1", "codex", action.clone(), NOW)).unwrap();
        assert_eq!(ledger.consume("run1", &action, NOW + APPROVAL_TTL_MS + 1), Err(NO_MATCHING_APPROVAL));
    }

    /// S30 0013: a push approved by an older build (no hook field) still
    /// reads, as a push with no hook; a hook round-trips, and "none" is not
    /// written.
    #[test]
    fn n10_s30_0013_an_older_push_row_reads_with_no_hook() {
        let old = r#"{"kind":"git_push","repository":"/w/.git","push_url":"/r.git","force":false,"updates":[]}"#;
        let action: ApprovalAction = serde_json::from_str(old).unwrap();
        assert!(matches!(&action, ApprovalAction::GitPush { pre_push_hook: None, .. }), "{action:?}");
        assert!(!serde_json::to_string(&action).unwrap().contains("pre_push_hook"));
        let ApprovalAction::GitPush { repository, push_url, force, updates, .. } = action else { unreachable!() };
        let hooked = ApprovalAction::GitPush { repository, push_url, force, updates, pre_push_hook: Some(HookBinding { path: "/h".into(), hash: "x".into() }) };
        let back: ApprovalAction = serde_json::from_str(&serde_json::to_string(&hooked).unwrap()).unwrap();
        assert_eq!(back, hooked);
    }
}
