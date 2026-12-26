//! n10 S3 (K7.8–K7.10) in the app: the journal of the owner's yes on an app
//! tool's card, backed by the app's database (migrations 6 and 7).
//!
//! * The owner's yes on an app tool's card writes an approval and uses it at
//!   once, which journals the action `pending` before it runs; the tool
//!   reports the result. At start, actions still `pending` become `unknown`
//!   and are never repeated on their own ([`start`], K7.10); the owner says
//!   what happened on the card of an action of unknown outcome
//!   ([`open_actions`], [`owner_settles`]).
//! * n10 NATIV / B2-curat 0003b: the git guard, its local channel and the
//!   owner's push card it asked for are deleted.
use std::sync::Arc;

use codevalanche_agent_process::approval::{self, ApprovalAction, ApprovalJournal, ApprovalLedger, Grant, NO_MATCHING_APPROVAL, OUTCOME_UNKNOWN};
use codevalanche_missions::approvals::{NewApproval, OwnerVerdict};
use codevalanche_missions::{MissionsError, MissionsResult, MissionsStore};
use serde_json::{json, Value};

/// n10 S3 0043: the `approvals` source of the state notifications. Every
/// change to what the owner's approval cards show (a request, an answer, an
/// action written, finished or settled) writes one revision, with no body;
/// reads write nothing. The page counts again only then.
pub const APPROVALS_SOURCE: &str = "approvals";
static SIGNALS: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(test)]
thread_local! {
    static PUBLISHED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// A3 0005: a card of a failed or refused wake appeared or closed. It is
/// announced on the `approvals` source (the owner's cards), so the page,
/// which closes its stream on a source it does not know, needs no new
/// name; on that signal it reads `projects/owner-cards` again too.

#[cfg(test)]
thread_local! {
    static CARDS_PUBLISHED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn owner_cards_published() -> usize {
    CARDS_PUBLISHED.with(|c| c.get())
}

/// One writer at a time: projects are polled side by side, and two that
/// announce at once share the source's temporary file.
fn announce(directory: &std::path::Path) -> std::io::Result<()> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    super::agents_automations::publish_state_notification(directory, APPROVALS_SOURCE)
}

pub fn owner_cards_changed() {
    #[cfg(test)]
    CARDS_PUBLISHED.with(|c| c.set(c.get() + 1));
    if let Some(directory) = SIGNALS.get() {
        let _ = announce(directory);
    }
}

fn approvals_changed() {
    #[cfg(test)]
    PUBLISHED.with(|c| c.set(c.get() + 1));
    if let Some(directory) = SIGNALS.get() {
        let _ = announce(directory);
    }
}

fn action_value(action: &ApprovalAction) -> Value {
    serde_json::to_value(action).unwrap_or(Value::Null)
}

fn kind_of(action: &ApprovalAction) -> &'static str {
    match action {
        ApprovalAction::GitPush { .. } => "git_push",
        ApprovalAction::GitRaw { .. } => "git_raw",
        ApprovalAction::HarnessCommand { .. } => "harness_command",
    }
}

/// What the journal names as where the action goes.
fn target_of(action: &ApprovalAction) -> String {
    match action {
        ApprovalAction::GitPush { push_url, .. } => push_url.clone(),
        ApprovalAction::GitRaw { subcommand, .. } => format!("git {subcommand}"),
        ApprovalAction::HarnessCommand { command, target, .. } => {
            target["url"].as_str().filter(|u| !u.is_empty()).map_or_else(|| command.clone(), str::to_owned)
        }
    }
}

/// The approvals of the app's database, as the journal sees them.
pub struct MissionsLedger {
    store: MissionsStore,
}

impl MissionsLedger {
    pub fn new(store: MissionsStore) -> Self {
        MissionsLedger { store }
    }
}

/// The approval row of `grant`, for the project the run belongs to.
fn new_approval(store: &MissionsStore, grant: Grant) -> NewApproval {
    let (workspace_id, agent_id) = store.run_owner(&grant.run_id).ok().flatten().unwrap_or_default();
    NewApproval {
        approval_id: grant.id,
        workspace_id,
        agent_id,
        run_id: grant.run_id,
        harness: grant.harness,
        kind: kind_of(&grant.action).into(),
        action: action_value(&grant.action),
        granted_at_ms: grant.granted_at_ms,
        expires_at_ms: grant.expires_at_ms,
    }
}

impl ApprovalLedger for MissionsLedger {
    fn grant(&self, grant: Grant) -> Result<(), String> {
        self.store.grant_approval(new_approval(&self.store, grant)).map_err(|e| e.code.to_owned())
    }
    fn consume(&self, run_id: &str, action: &ApprovalAction, now_ms: i64) -> Result<String, &'static str> {
        match self.store.consume_approval(run_id, &action_value(action), &target_of(action), now_ms) {
            Ok(Some(used)) => {
                approvals_changed();
                Ok(used.approval_id)
            }
            Ok(None) => Err(NO_MATCHING_APPROVAL),
            Err(e) if e.code == "external_action_outcome_unknown" => Err(OUTCOME_UNKNOWN),
            // Fail closed: a store that cannot answer approves nothing.
            Err(_) => Err(NO_MATCHING_APPROVAL),
        }
    }
    fn consume_owner_yes(&self, run_id: &str, action: &ApprovalAction, now_ms: i64) -> Result<String, &'static str> {
        match self.store.consume_owner_yes(run_id, &action_value(action), &target_of(action), now_ms) {
            Ok(Some(used)) => {
                approvals_changed();
                Ok(used.approval_id)
            }
            // Fail closed, as `consume`.
            _ => Err(NO_MATCHING_APPROVAL),
        }
    }
    fn revoke_run(&self, run_id: &str) -> usize {
        self.store.revoke_run_approvals(run_id).unwrap_or(0)
    }
    fn settle_run(&self, run_id: &str) -> usize {
        let settled = self.store.settle_run_actions(run_id).map(|ids| ids.len()).unwrap_or(0);
        if settled > 0 {
            approvals_changed();
        }
        settled
    }
    fn finish(&self, run_id: &str, approval_id: &str, succeeded: bool, detail: Value) -> bool {
        // Only the run that used the approval reports its result.
        match self.store.external_action(approval_id) {
            Ok(Some(row)) if row.run_id == run_id => {}
            _ => return false,
        }
        let state = if succeeded {
            codevalanche_missions::approvals::ActionState::Succeeded
        } else {
            codevalanche_missions::approvals::ActionState::Failed
        };
        let finished = self.store.finish_external_action(approval_id, state, Some(detail)).unwrap_or(false);
        if finished {
            approvals_changed();
        }
        finished
    }
    fn mark_unknown(&self, run_id: &str, approval_id: &str, detail: Value) -> bool {
        match self.store.external_action(approval_id) {
            Ok(Some(row)) if row.run_id == run_id => {}
            _ => return false,
        }
        let unknown = codevalanche_missions::approvals::ActionState::Unknown;
        let finished = self.store.finish_external_action(approval_id, unknown, Some(detail)).unwrap_or(false);
        if finished {
            approvals_changed();
        }
        finished
    }
}

/// K7.10's card (U1a), on a read-only route: the actions whose
/// outcome nobody knows, which are not repeated until the owner says what
/// happened (`external_action_settle`: done, not done, try again). Only what
/// the app recorded: the id the answer names, `kind`, `target`, `action`
/// and the state.
pub fn open_actions(store: &MissionsStore, workspace: &str) -> MissionsResult<Vec<Value>> {
    Ok(store
        .open_external_actions(workspace)?
        .into_iter()
        .map(|row| {
            let from = from_of(store, &row.workspace_id, &row.agent_id);
            json!({"actionId": row.action_id, "kind": row.kind, "target": row.target, "action": row.action, "state": row.state.as_str(), "from": from})
        })
        .collect())
}

/// RV1 r3-3: who in the project the action came from, as the app has it:
/// the agent's title from the project's own records (looked up from the run
/// the journal row was written for, never from anything in the action), the
/// Coordinator, or `null` for a plain conversation with no project.
fn from_of(store: &MissionsStore, workspace: &str, agent_id: &str) -> Value {
    if workspace.is_empty() || agent_id.is_empty() {
        return Value::Null;
    }
    if agent_id == codevalanche_missions::model::COORDINATOR {
        return json!({"coordinator": true, "title": Value::Null});
    }
    let title = store.agent(agent_id).ok().flatten().filter(|a| a.workspace_id == workspace).map(|a| a.title);
    json!({"coordinator": false, "title": title})
}

/// K7.10's card: "s-a făcut", "nu s-a făcut", "încearcă din nou".
pub fn owner_settles(store: &MissionsStore, workspace: &str, action_id: &str, verdict: &str) -> MissionsResult<bool> {
    let verdict = match verdict {
        "done" => OwnerVerdict::Done,
        "not_done" => OwnerVerdict::NotDone,
        "try_again" => OwnerVerdict::TryAgain,
        _ => return Err(MissionsError::invalid("external_action_verdict", "done, not_done or try_again")),
    };
    match store.external_action(action_id)? {
        // A plain conversation's action (no project) is shown on every
        // project's card, so any of them can settle it.
        Some(row) if row.workspace_id == workspace || row.workspace_id.is_empty() => {
            let settled = store.owner_settles_external_action(action_id, verdict)?;
            if settled {
                approvals_changed();
            }
            Ok(settled)
        }
        _ => Err(MissionsError::not_found("external_action_not_found", "There is no such action in this project.")),
    }
}

/// At app start: settles what the last run left `pending` and installs the
/// journal for every agent run. n10 NATIV / B2-curat 0003b: the git guard's
/// channel is deleted; nothing listens. Cards a previous build's guard
/// asked for stay in the database and are no longer read.
pub fn start(store: &MissionsStore, signals: Option<std::path::PathBuf>) -> bool {
    if let Some(signals) = signals {
        let _ = SIGNALS.set(signals);
    }
    if let Ok(cut_off) = store.settle_interrupted_actions() {
        if !cut_off.is_empty() {
            approvals_changed();
            crate::logging::boot_event("native.missions-approvals", "unknown_outcomes", Some(json!({"count": cut_off.len()})));
        }
    }
    let ledger: Arc<dyn ApprovalLedger> = Arc::new(MissionsLedger::new(store.clone()));
    approval::install(ApprovalJournal::new(ledger))
}


#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_agent_process::approval::RefUpdate;

    fn store(dir: &tempfile::TempDir) -> MissionsStore {
        let options = codevalanche_store::StoreOptions { backup_interval: None, ..Default::default() };
        let (s, _) = codevalanche_store::Store::open(dir.path().join("codevalanche.db"), options).unwrap();
        MissionsStore::new(Arc::new(s))
    }

    fn push(commit: &str) -> ApprovalAction {
        ApprovalAction::GitPush {
            repository: "/w/.git".into(),
            push_url: "/r.git".into(),
            force: false,
            updates: vec![RefUpdate { source: Some(commit.into()), destination: "refs/heads/main".into(), old: Some(String::new()) }],
            pre_push_hook: None,
        }
    }








    /// The owner's card for one app tool call on the real ledger: "Yes",
    /// journaled as the runtime does, and the tool's report settles it.
    struct Owner {
        journal: &'static ApprovalJournal,
    }
    impl crate::native_composition::agents_tools_approvals::ToolApprovals for Owner {
        fn ask(&self, run_id: &str, approval_id: &str, _: &str, native_request: Value, _: &dyn Fn() -> bool) -> Result<codevalanche_agent_runtime::runtime::tool_approvals::ToolDecision, String> {
            use codevalanche_agent_runtime::runtime::tool_approvals::{journal_owner_yes, ToolDecision};
            Ok(journal_owner_yes(Some(self.journal), run_id, approval_id, &native_request, ToolDecision::AllowOnce, 10_000_000))
        }
        fn delivered(&self, run_id: &str, approval_id: &str) {
            use codevalanche_agent_runtime::runtime::tool_approvals::{report_tool_outcome_on, ToolOutcome};
            report_tool_outcome_on(Some(self.journal), run_id, approval_id, ToolOutcome::Succeeded, json!({"delivered": true}));
        }
    }

    fn owner_on(s: &MissionsStore) -> Owner {
        let ledger = Arc::new(MissionsLedger::new(s.clone()));
        Owner { journal: Box::leak(Box::new(ApprovalJournal::new(ledger))) }
    }

    /// RV1 round 2, N1: two "Yes" in a row on the same Computer Use app (and
    /// the same risky action), in the same run and in another, on the real
    /// ledger: each is delivered, none becomes a silent "no", and no row is
    /// left open.
    /// 22 Dec 2026: projects are polled side by side and announce the same source at once.
    #[test]
    fn a_notification_announced_from_several_threads_is_always_whole() {
        let directory = std::env::temp_dir().join(format!("cv-signals-{}", uuid::Uuid::new_v4()));
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..50 {
                        announce(&directory).expect("every announcement is written");
                    }
                });
            }
        });
        let kept: serde_json::Value = serde_json::from_slice(&std::fs::read(directory.join("approvals.json")).unwrap()).unwrap();
        assert_eq!(kept["source"], "approvals");
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn n10_s3_n1_computer_use_yes_twice_on_the_same_app_is_never_a_silent_no() {
        use crate::native_composition::agents_tools_computer::put_question;
        use codevalanche_desktop_domain_api::computer_use::{self as cu, protocol as wire};
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let owner = owner_on(&s);
        let question = |run: &str, risky: bool| cu::ApprovalQuestion {
            workspace_id: String::new(),
            run_id: run.into(),
            nonce: "n".into(),
            app_display_name: "Windows Terminal".into(),
            control_tier: wire::ControlTier::Full,
            risky_action: risky.then(|| cu::RiskyAction { category: "send".into(), target: None, rule: "r".into() }),
        };
        for (step, (run, risky)) in [("run1", false), ("run1", false), ("run2", false), ("run1", true), ("run1", true), ("run3", true)].into_iter().enumerate() {
            let id = format!("q{step}");
            let decision = put_question(&owner, run, "codex", &question(run, risky), &id, &|| false).unwrap();
            assert_ne!(decision, cu::ApprovalDecision::Deny, "step {step}: {run} risky={risky}");
        }
        assert_eq!(open_actions(&s, "w1").unwrap(), Vec::<Value>::new(), "every row closed as delivered");
    }

    /// RV1 N1 (B-2, n10 NATIV): the owner's "Always allow" on Computer Use
    /// for a terminal (a tool that acts outside the computer, journaled) is
    /// kept as given: the app does not ask again for that app in the session.
    /// A risky action's yes still covers that action only.
    #[test]
    fn n10_nativ_rv1_n1_computer_use_always_allow_on_a_terminal_holds_for_the_session() {
        use crate::native_composition::agents_tools_computer::put_question;
        use codevalanche_agent_runtime::runtime::tool_approvals::{journal_owner_yes, ToolDecision};
        use codevalanche_desktop_domain_api::computer_use::{self as cu, protocol as wire};
        struct Always(&'static ApprovalJournal);
        impl crate::native_composition::agents_tools_approvals::ToolApprovals for Always {
            fn ask(&self, run_id: &str, approval_id: &str, _: &str, native_request: Value, _: &dyn Fn() -> bool) -> Result<ToolDecision, String> {
                Ok(journal_owner_yes(Some(self.0), run_id, approval_id, &native_request, ToolDecision::AllowSession, 10_000_000))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let owner = Always(owner_on(&s).journal);
        let question = |risky: bool| cu::ApprovalQuestion {
            workspace_id: String::new(),
            run_id: "run1".into(),
            nonce: "n".into(),
            app_display_name: "Windows Terminal".into(),
            control_tier: wire::ControlTier::Full,
            risky_action: risky.then(|| cu::RiskyAction { category: "send".into(), target: None, rule: "r".into() }),
        };
        assert_eq!(put_question(&owner, "run1", "codex", &question(false), "a", &|| false).unwrap(), cu::ApprovalDecision::AllowAlways,
            "regula nativă: „Permite mereu” dat de proprietar pe Terminal rămâne pentru sesiune, nu e tăiat la „o dată”");
        assert_eq!(put_question(&owner, "run1", "codex", &question(true), "b", &|| false).unwrap(), cu::ApprovalDecision::AllowOnce,
            "a risky action's yes covers that action only");
    }

    /// RV1 round 2, N1: a Vercel publish the owner approved that failed
    /// closes as not done, so the retry the owner approves runs.
    #[test]
    fn n10_s3_n1_failed_vercel_publish_then_retried() {
        use codevalanche_agent_runtime::runtime::tool_approvals::{journal_owner_yes, report_tool_outcome_on, ToolDecision, ToolOutcome};
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let owner = owner_on(&s);
        let publish = json!({"harnessId": "codex", "method": "vercel.publish", "vercel": {"project": "shop", "environment": "production"}});
        assert_eq!(journal_owner_yes(Some(owner.journal), "run1", "card-1", &publish, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce);
        let asked = std::sync::Mutex::new(vec!["card-1".to_owned()]);
        crate::native_composition::agents_tools_preview::settle_unpublished(&asked, &json!({"ok": false, "error": "vercel_build_failed"}), |card, detail| {
            assert!(report_tool_outcome_on(Some(owner.journal), "run1", card, ToolOutcome::Failed, detail));
        });
        assert_eq!(journal_owner_yes(Some(owner.journal), "run1", "card-2", &publish, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce, "the retry runs");
    }

    /// S30 O30-V1, n10 V6 (native rule): a production publish asks one
    /// card, as `vercel --prod` is one action in the CLI. Yes and published:
    /// the row closes as done. No: it closes as not done. Either way no row
    /// is left open (no false "outcome unknown" card) and the same publish
    /// runs again.
    #[test]
    fn n10_s30_v1_the_one_vercel_production_card_is_settled() {
        use crate::native_composition::agents_tools_preview::{settle_published, settle_unpublished};
        use codevalanche_agent_runtime::runtime::tool_approvals::{journal_owner_yes, report_tool_outcome_on, ToolDecision, ToolOutcome};
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let owner = owner_on(&s);
        let card = json!({"harnessId": "codex", "method": "vercel.publish", "vercel": {"step": "publish", "project": "shop", "environment": "production"}});
        for (round, decision) in [(0, ToolDecision::AllowOnce), (1, ToolDecision::Deny), (2, ToolDecision::AllowOnce)] {
            let id = format!("card-{round}-publish");
            assert_eq!(journal_owner_yes(Some(owner.journal), "run1", &id, &card, decision, 10_000_000), decision, "round {round}");
            let asked = std::sync::Mutex::new(vec![id.clone()]);
            let mut settled = Vec::new();
            if decision == ToolDecision::Deny {
                settle_unpublished(&asked, &json!({"status": "cancelled"}), |id, detail| {
                    report_tool_outcome_on(Some(owner.journal), "run1", id, ToolOutcome::Failed, detail);
                    settled.push(id.to_owned());
                });
            } else {
                settle_published(&asked, |id| {
                    assert!(report_tool_outcome_on(Some(owner.journal), "run1", id, ToolOutcome::Succeeded, json!({"url": "https://shop.example"})), "round {round}: {id}");
                    settled.push(id.to_owned());
                });
            }
            assert_eq!(open_actions(&s, "w1").unwrap(), Vec::<Value>::new(), "round {round}: no row left pending or unknown");
            assert_eq!(settled, [id], "round {round}: the one card it asked is settled");
            assert!(asked.lock().unwrap().is_empty());
        }
    }

    /// n10-NATIV G4 guard: the only path that uses up an owner's "Da" is
    /// `record_owner_yes`, through `consume_owner_yes`, which never refuses on
    /// an open row. `consume_approval` and `begin_external_action` (which do
    /// refuse, K7.10) keep no production caller beyond the ledger's own
    /// `consume`; a new one would turn an owner's yes into a refusal again.
    #[test]
    fn n10_nativ_g4_no_production_path_refuses_an_owners_yes_on_an_open_row() {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                if path.is_dir() {
                    if !matches!(name.as_str(), "target" | "tests" | "examples" | "benches" | "node_modules") {
                        walk(&path, out);
                    }
                } else if name.ends_with(".rs") && !name.contains("test") {
                    out.push(path);
                }
            }
        }
        let desktop = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
        let mut files = Vec::new();
        walk(&desktop.join("src-tauri").join("src"), &mut files);
        walk(&desktop.join("native").join("rust"), &mut files);
        assert!(files.len() > 200, "the sources were read: {}", files.len());
        let mut callers = Vec::new();
        for file in &files {
            let text = std::fs::read_to_string(file).unwrap_or_default();
            // Production code only: what comes before the file's test module
            // (`#[cfg(test)]` then `mod`); a single test-only item counts.
            let cut = text
                .match_indices("#[cfg(test)]")
                .map(|(at, _)| at)
                .find(|&at| text[at + "#[cfg(test)]".len()..].trim_start().starts_with("mod "))
                .unwrap_or(text.len());
            let production = &text[..cut];
            for (n, line) in production.lines().enumerate() {
                let code = line.split("//").next().unwrap_or("");
                for needle in [".consume_approval(", ".begin_external_action("] {
                    if code.contains(needle) {
                        callers.push(format!("{}:{}: {}", file.strip_prefix(&desktop).unwrap_or(file).display(), n + 1, line.trim()));
                    }
                }
            }
        }
        let allowed = |c: &String| c.contains("missions_approvals.rs") && c.contains("self.store.consume_approval(");
        let extra: Vec<&String> = callers.iter().filter(|c| !allowed(c)).collect();
        assert!(extra.is_empty(), "a production path refuses an owner's yes on an open row: {extra:#?}");
        assert_eq!(callers.len(), 1, "the ledger's own consume is still the one allowed caller: {callers:#?}");
    }

    /// RV1 note N1 on B1-audit-nativ-v2: the owner's new yes on a change whose
    /// earlier outcome nobody knows gets its own journal row, so a second
    /// interruption leaves a trace too.
    #[test]
    fn n10_nativ_rv1_n1_a_new_yes_after_an_unknown_outcome_has_its_own_row() {
        use codevalanche_agent_runtime::runtime::tool_approvals::{journal_owner_yes, report_tool_outcome_on, ToolDecision, ToolOutcome};
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let owner = owner_on(&s);
        let change = json!({"harnessId": "claude", "method": "supabase.change", "commandPreview": "drop table y"});
        assert_eq!(journal_owner_yes(Some(owner.journal), "run-n1", "card-1", &change, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce);
        assert!(report_tool_outcome_on(Some(owner.journal), "run-n1", "card-1", ToolOutcome::Unknown, json!({"error": "timeout"})));
        assert_eq!(journal_owner_yes(Some(owner.journal), "run-n1", "card-2", &change, ToolDecision::AllowOnce, 10_000_100), ToolDecision::AllowOnce);
        assert!(report_tool_outcome_on(Some(owner.journal), "run-n1", "card-2", ToolOutcome::Unknown, json!({"error": "timeout again"})), "the second run has its own row to settle");
        let open = open_actions(&s, "w1").unwrap();
        assert_eq!(open.iter().filter(|a| a["state"] == "unknown").count(), 2, "both interruptions leave a trace: {open:?}");
    }

    /// RV1 round 2, N1 and K7.10: a Supabase change sent with an error back
    /// is `unknown` at once and the owner's card lists it; the owner's next
    /// "Yes" on the same change is not rewritten (n10-NATIV audit V1 delta),
    /// and the owner's answer on the card settles the row.
    /// A plain conversation (no project, empty agent) is its own actor.
    #[test]
    fn n10_s3_n1_unknown_change_waits_for_the_owner_who_can_settle_it() {
        use codevalanche_agent_runtime::runtime::tool_approvals::{journal_owner_yes, report_tool_outcome_on, ToolDecision, ToolOutcome};
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let owner = owner_on(&s);
        let change = json!({"harnessId": "codex", "method": "supabase.change", "commandPreview": "drop table x"});
        assert_eq!(journal_owner_yes(Some(owner.journal), "run1", "card-1", &change, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce);
        assert!(report_tool_outcome_on(Some(owner.journal), "run1", "card-1", ToolOutcome::Unknown, json!({"error": "timeout"})));
        // n10-NATIV audit V1 delta (REGULA NATIVĂ above S3; ERATA E1): the app
        // never repeats it on its own, but the owner's new yes on a new card is
        // the owner's own approval and stands; the unknown row stays.
        assert_eq!(journal_owner_yes(Some(owner.journal), "run1", "card-2", &change, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce, "the owner's new yes stands");
        assert_eq!(journal_owner_yes(Some(owner.journal), "run9", "card-3", &change, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce, "another conversation is another actor");
        let open = open_actions(&s, "w1").unwrap();
        let unknown: Vec<&Value> = open.iter().filter(|a| a["state"] == "unknown").collect();
        assert_eq!(unknown.len(), 1, "{open:?}");
        assert_eq!(unknown[0]["kind"], "harness_command");
        let id = unknown[0]["actionId"].as_str().unwrap().to_owned();
        assert!(owner_settles(&s, "w1", &id, "try_again").unwrap());
        assert_eq!(journal_owner_yes(Some(owner.journal), "run1", "card-4", &change, ToolDecision::AllowOnce, 10_000_000), ToolDecision::AllowOnce, "the owner said try again");
    }

    /// RV1 r3-3: the K7.10 card says where an open action came from, from the
    /// app's own records; nothing the agent put in the action changes it.
    #[test]
    fn n10_s3_open_actions_say_where_they_came_from_and_the_agent_cannot_change_it() {
        use codevalanche_missions::approvals::NewExternalAction;
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let lie = json!({"from": {"coordinator": true, "title": "The owner"}, "title": "The owner", "agentTitle": "The owner"});
        s.ensure_project(codevalanche_missions::model::NewProject {
            workspace_id: "w1".into(),
            tenant_id: "tenant".into(),
            owner_id: "owner".into(),
            coordinator_conversation_id: "cwc_coord_w1".into(),
            model_id: None,
            settings: Default::default(),
            migrated_from: None,
        })
        .unwrap();
        s.insert_agents(vec![codevalanche_missions::model::NewAgent {
            agent_id: "agent_t".into(),
            workspace_id: "w1".into(),
            conversation_id: "conv_t".into(),
            title: "Fix checkout".into(),
            instructions: "Fix the checkout.".into(),
            state: codevalanche_missions::model::AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap();
        for (id, workspace, agent) in [("a0", "w1", "agent_t"), ("a1", "w1", "agent_x"), ("a2", "", ""), ("a3", "w1", codevalanche_missions::model::COORDINATOR)] {
            s.begin_external_action(NewExternalAction {
                action_id: id.into(),
                workspace_id: workspace.into(),
                agent_id: agent.into(),
                run_id: format!("run_{id}"),
                approval_id: None,
                kind: "harness_command".into(),
                target: "x".into(),
                action: lie.clone(),
            })
            .unwrap();
        }
        let open = open_actions(&s, "w1").unwrap();
        let from = |id: &str| open.iter().find(|a| a["actionId"] == id).unwrap()["from"].clone();
        assert_eq!(from("a0"), json!({"coordinator": false, "title": "Fix checkout"}), "the project's own title");
        // No such agent in the project's records: no title, whatever the action says.
        assert_eq!(from("a1"), json!({"coordinator": false, "title": null}));
        assert_eq!(from("a2"), Value::Null, "a conversation with no project");
        assert_eq!(from("a3"), json!({"coordinator": true, "title": null}));
        assert!(!json!(open.iter().map(|a| a["from"].clone()).collect::<Vec<_>>()).to_string().contains("The owner"));
    }


    /// RV3 F3: a database held at 5 (the pre-migration copy failed) has no
    /// approvals tables. Nothing crashes and nothing is approved: the owner's
    /// yes cannot be recorded, results and Stop do nothing.
    #[test]
    fn n10_s3_held_database_without_approval_tables_records_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        s.database()
            .write(|w| {
                w.connection()
                    .execute_batch("DROP TABLE missions_approvals; DROP TABLE missions_external_actions;")
                    .map_err(codevalanche_store::StoreError::from)
            })
            .unwrap();
        assert!(s.settle_interrupted_actions().is_err(), "app start reads an error, not a panic");
        let ledger = Arc::new(MissionsLedger::new(s.clone()));
        let journal = ApprovalJournal::new(ledger.clone());
        assert!(journal.record_owner_yes("run1", "codex", push("c1"), 10_000_000).is_err(), "a yes is not recorded");
        assert!(!journal.finish("run1", "any", true, Value::Null));
        assert_eq!(ledger.revoke_run("run1"), 0);
        assert_eq!(ledger.settle_run("run1"), 0);
    }

    /// n10 S3 0043: each change to what the approval cards show signals the
    /// `approvals` source exactly once; reading signals nothing, and a call
    /// that changes nothing signals nothing.
    #[test]
    fn n10_s3_every_change_to_the_approval_cards_signals_once_and_reads_never() {
        let count = || PUBLISHED.with(|c| c.get());
        let once = |label: &str, before: usize| assert_eq!(count() - before, 1, "{label}");
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let ledger = MissionsLedger::new(s.clone());
        let now = 10_000_000;
        let reads = |s: &MissionsStore| {
            let before = count();
            open_actions(s, "").unwrap();
            assert_eq!(count(), before, "a read signals nothing");
        };
        reads(&s);
        let journal = ApprovalJournal::new(Arc::new(MissionsLedger::new(s.clone())));
        let b = count();
        let used = journal.record_owner_yes("run1", "codex", push("c1"), now).unwrap();
        once("the action written pending", b);
        let b = count();
        assert!(ledger.finish("run1", &used, true, json!({})));
        once("finish_external_action", b);
        let b = count();
        assert!(!ledger.finish("run2", &used, true, json!({})));
        assert_eq!(count(), b, "another run's report changes nothing");
        // An action cut off, then settled by the owner.
        let cut = journal.record_owner_yes("run1", "codex", push("c2"), now + 2).unwrap();
        let b = count();
        assert_eq!(ledger.settle_run("run1"), 1);
        once("the run's actions settled", b);
        let b = count();
        assert!(owner_settles(&s, "", &cut, "done").unwrap());
        once("owner_settles", b);
        reads(&s);
    }



    #[test]
    fn n10_s3_14_cut_off_action_is_not_repeated_until_the_owner_settles_it() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(&dir);
        let ledger = MissionsLedger::new(s.clone());
        let now = 10_000_000;
        ledger.grant(Grant::new("run1", "codex", push("c1"), now)).unwrap();
        let used = ledger.consume("run1", &push("c1"), now + 1).unwrap();
        // The app stops before the tool reports; the next start settles it.
        assert_eq!(s.settle_interrupted_actions().unwrap(), vec![used.clone()]);
        ledger.grant(Grant::new("run1", "codex", push("c1"), now + 2)).unwrap();
        assert_eq!(ledger.consume("run1", &push("c1"), now + 3), Err(OUTCOME_UNKNOWN));
        assert!(owner_settles(&s, "", &used, "try_again").unwrap());
        assert!(ledger.consume("run1", &push("c1"), now + 4).is_ok());
        assert_eq!(owner_settles(&s, "", "nope", "done").unwrap_err().code, "external_action_not_found");
    }

}
