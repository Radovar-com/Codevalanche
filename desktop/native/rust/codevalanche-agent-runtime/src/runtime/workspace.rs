use super::transitions::{fail, text};
use super::*;
use crate::kernel::RunStatus;
use crate::workspace::ports::{
    self, ClaimRecoveryEvidence, DroppedWork, HarnessTurn, HarnessTurnOwner, QueueRunOwner,
    QueueRunStatus,
};
use codevalanche_projects::{ProjectsError, ProjectsResult};
fn project_error(error: crate::AgentError) -> ProjectsError {
    ProjectsError::new(error.status, error.code, error.message)
}
fn context(scope: &ports::Scope<'_>) -> AgentContext {
    AgentContext {
        projects: scope.ctx.clone(),
        request_id: "native-queue-owner".into(),
        now: scope.ctx.now.clone(),
    }
}
impl NativeRuntime {
    pub(super) fn workspace_scope(&self, scope: &ports::Scope<'_>) -> ProjectsResult<RunScope> {
        let ctx = context(scope);
        let resolved = self
            .services
            .conversations
            .read_scope(
                &ctx,
                text(&scope.manifest["id"]),
                Some(scope.conversation_id),
                None,
            )
            .map_err(project_error)?;
        self.check_scope(&ctx, &resolved).map_err(project_error)?;
        // `root()` is canonical (on Windows `\\?\C:\...`, true case, long
        // names); the scope's root is the registered spelling. Compare the
        // directories they name, not their spellings.
        let physical = scope.ctx.root(scope.manifest)?;
        if resolved.workspace_root.canonicalize().ok().as_deref() != Some(physical.as_path()) {
            return Err(project_error(fail(
                "codevalanche_agent_run_workspace_root_mismatch",
            )));
        }
        Ok(resolved)
    }
}
struct QueueGuard {
    _guard: Box<dyn AdmissionGuard>,
}
impl ports::QueueAdmissionGuard for QueueGuard {}
impl QueueRunOwner for NativeRuntime {
    fn admission_guard<'a>(
        &'a self,
        scope: &ports::Scope<'_>,
    ) -> ProjectsResult<Box<dyn ports::QueueAdmissionGuard + 'a>> {
        let run = self.workspace_scope(scope)?;
        let guard = self
            .services
            .host
            .lock_admission(&context(scope), &run)
            .map_err(project_error)?;
        Ok(Box::new(QueueGuard { _guard: guard }))
    }
    fn occupied(&self, scope: &ports::Scope<'_>) -> ProjectsResult<bool> {
        NativeRuntime::occupied(self, &self.workspace_scope(scope)?).map_err(project_error)
    }
    fn conversation_deleted(&self, scope: &ports::Scope<'_>) -> ProjectsResult<bool> {
        let run = self.workspace_scope(scope)?;
        self.services
            .conversations
            .conversation_gone(&context(scope), &run)
            .map_err(project_error)
    }
    fn current_wake_template(&self, scope: &ports::Scope<'_>, saved: &Value) -> Option<Value> {
        use super::restart_resume::no_wider;
        use crate::http::runs::edge::permission_mode;
        let target = self.workspace_scope(scope).ok()?;
        // Journal order includes ties and survives a restart. Never fall back
        // to an older choice if the latest turn cannot be authorized or read.
        let id = self.store.listed_header_ids(|s| {
            s["workspace"]["id"] == target.workspace_id
                && s["workspace"]["conversationId"] == target.conversation_id
        }).ok()?.pop()?;
        let state = self.state(&context(scope), &id).ok()?;
        state.assert_policy_known().ok()?;
        let view = state.logic_view();
        if !same_scope(view, &target) || !view["degradedEvents"].as_array()?.is_empty() {
            return None;
        }
        let mut current = crate::peers::service::wake_template(view)?;
        let harness = current["modelChoice"]["harnessId"].as_str()?;
        if saved["modelChoice"]["harnessId"] != harness {
            return None;
        }
        let live = crate::actors::parked::process_ledger()
            .map(|ledger| ledger.live_permission(&id)).transpose().ok()?.flatten();
        let mut level = &current["nativePermission"];
        if level.is_null() && saved["nativePermission"].is_null() && live.is_none() {
            return (!crate::workspace::queue_authority::requires_native_permission_selection(Some(harness)))
                .then_some(current);
        }
        permission_mode(level, harness)?;
        for bound in live.iter().chain(std::iter::once(&saved["nativePermission"])) {
            permission_mode(bound, harness)?;
            if !no_wider(bound, level) {
                if !no_wider(level, bound) {
                    return None;
                }
                level = bound;
            }
        }
        let permission = level.clone();
        current["nativePermission"] = permission;
        Some(current)
    }
    fn holds_automatic(&self, scope: &ports::Scope<'_>) -> bool {
        self.holds_automatic_turn(scope.manifest["id"].as_str().unwrap_or(""), scope.conversation_id)
    }
    fn take_ended_hold(&self, scope: &ports::Scope<'_>) -> bool {
        NativeRuntime::take_ended_hold(self, scope.manifest["id"].as_str().unwrap_or(""), scope.conversation_id)
    }
    fn run_status(
        &self,
        scope: &ports::Scope<'_>,
        id: &str,
        kind: &str,
    ) -> ProjectsResult<QueueRunStatus> {
        if kind != "desktop_agent" {
            return Ok(QueueRunStatus::Unknown);
        }
        let ctx = context(scope);
        let target = self.workspace_scope(scope)?;
        let state = match self.state(&ctx, id) {
            Ok(s) => s,
            Err(e) if e.code == "run_not_found" => return Ok(QueueRunStatus::Unknown),
            Err(e) => return Err(project_error(e)),
        };
        let s = state.logic_view();
        if state.assert_policy_known().is_err()
            || s["degradedEvents"]
                .as_array()
                .is_some_and(|events| !events.is_empty())
        {
            return Ok(QueueRunStatus::Unknown);
        }
        if !same_scope(s, &target) {
            return Ok(QueueRunStatus::Unknown);
        }
        let runs = self
            .owned
            .lock()
            .map_err(|_| project_error(fail("run_owner_poisoned")))?;
        if let Some(run) = runs.get(id) {
            if run.quota_pause.is_some() {
                return Ok(QueueRunStatus::Paused);
            }
            // COR-X (execuție 36): a worker that ends after a Stop already
            // settled the run (the kept CLI still holds the agent's background
            // work, so its process tree is unconfirmed) leaves a publication
            // error on a journal that is final. The journal answers then:
            // `Unknown` here kept the queue claim of a stopped run forever, and
            // every later direct start was refused `queue_claim_active`.
            if run.publication_error.is_some() && !journal_final(s) {
                return Ok(QueueRunStatus::Unknown);
            }
            if run.executing {
                return Ok(QueueRunStatus::Running);
            }
        }
        Ok(match RunStatus::read(s) {
            Some(RunStatus::Finished) => QueueRunStatus::Completed,
            Some(RunStatus::Failed) => QueueRunStatus::Failed,
            Some(RunStatus::Interrupted) => QueueRunStatus::Interrupted,
            Some(RunStatus::CancelRequested) => QueueRunStatus::CancelRequested,
            Some(RunStatus::Cancelled) => QueueRunStatus::Cancelled,
            Some(RunStatus::Running | RunStatus::WaitingApproval) => QueueRunStatus::Running,
            _ => QueueRunStatus::Unknown,
        })
    }
    fn recovery_evidence(
        &self,
        scope: &ports::Scope<'_>,
        _row: &Value,
    ) -> ProjectsResult<ClaimRecoveryEvidence> {
        let target = self.workspace_scope(scope)?;
        if self
            .owned
            .lock()
            .map_err(|_| project_error(fail("run_owner_poisoned")))?
            .values()
            .any(|r| r.scope == target && r.actor.is_some())
        {
            return Ok(ClaimRecoveryEvidence::LiveRun);
        }
        Ok(if QueueRunOwner::occupied(self, scope)? {
            ClaimRecoveryEvidence::LiveRun
        } else {
            ClaimRecoveryEvidence::NoLiveRun
        })
    }
    fn verify_start_binding(
        &self,
        scope: &ports::Scope<'_>,
        row: &Value,
        id: &str,
        kind: &str,
    ) -> ProjectsResult<bool> {
        if kind != "desktop_agent" {
            return Ok(false);
        }
        let run_scope = self.workspace_scope(scope)?;
        let events = self.store.read_run(id).map_err(project_error)?;
        let Some(first) = events.first().filter(|e| e["kind"] == "run.started") else {
            return Ok(false);
        };
        let start = &first["payload"];
        if !same_scope(
            &json!({"actor":start["actor"],"workspace":start["workspace"]}),
            &run_scope,
        ) {
            return Ok(false);
        }
        let claim = &start["workspace"]["queueClaim"];
        Ok(claim["rowId"] == row["rowId"]
            && claim["snapshotSha256"] == row["snapshotSha256"]
            && claim["claimId"] == row["delivery"]["claimId"]
            && claim["claimantId"] == row["delivery"]["claimantId"]
            && row["actor"] == run_scope.actor_id
            && !claim["claimId"].is_null()
            && crate::workspace::queue::verify_run_request_against_payload(
                &row["payload"],
                &start["workspace"]["queueRequest"],
            ))
    }
    fn wake(&self, scope: &ports::Scope<'_>) {
        if let Ok(scope) = self.workspace_scope(scope) {
            self.services.queue.wake(&scope)
        }
    }
}
/// The journal holds the run's last word: finished, failed, interrupted or cancelled.
fn journal_final(state: &Value) -> bool {
    matches!(
        RunStatus::read(state),
        Some(RunStatus::Finished | RunStatus::Failed | RunStatus::Interrupted | RunStatus::Cancelled)
    )
}
pub(super) fn same_scope(state: &Value, scope: &RunScope) -> bool {
    state["actor"]["id"] == scope.actor_id
        && state["workspace"]["id"] == scope.workspace_id
        && state["workspace"]["conversationId"] == scope.conversation_id
        && state["workspace"]["rootRef"] == scope.workspace()["rootRef"]
}
impl HarnessTurnOwner for NativeRuntime {
    fn retained(&self, scope: &ports::Scope<'_>) -> ProjectsResult<HarnessTurn> {
        let target = self.workspace_scope(scope)?;
        let runs = self
            .owned
            .lock()
            .map_err(|_| project_error(fail("run_owner_poisoned")))?;
        let found = runs
            .iter()
            .find(|(id, r)| r.scope == target && super::retained::kept_by(r.actor.as_ref(), r.physical.as_ref(), id));
        Ok(match found {
            Some((id, r)) => HarnessTurn {
                kept: true,
                run_id: Some(id.clone()),
                running: r.executing,
            },
            None => HarnessTurn {
                kept: false,
                run_id: None,
                running: false,
            },
        })
    }
    /// S37-04 (R13 A): a read never stops anything. This used to retire a
    /// kept actor it found here, so a GET racing the hand-over of a turn's
    /// answer (the actor becomes kept between `retained` and this read)
    /// closed the whole Job and reported a closure nobody had confirmed. A
    /// kept actor found now means the work is kept, not dropped: nothing is
    /// reported and the caller reads `retained` again. "Kept" is the same
    /// test as in `retained` (`kept_by`, S37-05).
    fn dropped(&self, scope: &ports::Scope<'_>) -> ProjectsResult<Option<DroppedWork>> {
        let target = self.workspace_scope(scope)?;
        let kept_now = self
            .owned
            .lock()
            .map_err(|_| project_error(fail("run_owner_poisoned")))?
            .iter()
            .any(|(id, r)| r.scope == target && super::retained::kept_by(r.actor.as_ref(), r.physical.as_ref(), id));
        if kept_now {
            return Ok(None);
        }
        // #171: background work a kept process still carried when the app
        // last went away (`readClaudeCliConversationDroppedWork`).
        let Some(ledger) = crate::actors::parked::process_ledger() else {
            return Ok(None);
        };
        let workspace = scope.manifest["id"].as_str().unwrap_or("");
        Ok(ledger
            .conversation_dropped_work(workspace, scope.conversation_id)
            .map_err(project_error)?
            .map(|work| DroppedWork { run_id: work.run_id, task_count: work.task_count, reason: work.reason, closure_confirmed: work.closure_confirmed, closure_assumed: work.closure_assumed, resumed: work.resumed }))
    }
}
