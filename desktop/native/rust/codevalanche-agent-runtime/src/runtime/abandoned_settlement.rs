//! H97 / #83: runs the app lost long ago are closed, once per process per
//! tenant, by the startup path (`runCodevalancheStartupAbandonedRunSettlement`,
//! `scheduleCodevalancheStartupAbandonedRunSettlement`,
//! `settleCodevalancheAgentApiRuntimeAbandonedRun` and
//! `codevalancheAgentAbandonedRunKeep.ts`).
//!
//! `GET /agent/running` offers the stale rows the tenant was just shown, after
//! its answer is built, and never waits. The first settlement of the process
//! also sweeps every other non-terminal run that is 48 hours silent and closes
//! those in the JOURNAL ONLY (no workspace is written). A run is closed when its
//! last event is older than 48 hours, its worker is provably gone and nothing
//! keeps it (a usage-limit pause; a tool nobody can account for); it is then
//! stopped like a person's Stop with `stopped_when_codevalanche_closed`.
//!
//! Native differences, by construction: a run whose log cannot be opened is
//! kept (`keptUnsettleable`) because the native store has no writer for the
//! signed retired-runs ledger (Node retires it next to the journal); the native
//! runtime has no phone notifications to quiet; the native transcript writer is
//! `publish_terminal_projection`.
use super::{
    startup_reconciliation::{disabled, parse_ms, terminal},
    transitions::text,
    NativeRuntime,
};
use crate::{kernel::RunStatus, AgentContext, AgentResult};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc, time::Instant};

pub const SETTLE_AFTER_MS: i64 = 48 * 60 * 60 * 1000;
pub const RUN_BUDGET: usize = 64;
pub const DEADLINE_MS: f64 = 10_000.0;
pub const START_DELAY_MS: u64 = 20_000;
pub const STOPPED_WHEN_APP_CLOSED_REASON: &str = "stopped_when_codevalanche_closed";
const STOPPED_WHEN_APP_CLOSED_SILENT_OUTCOME: &str = "Stopped when Codevalanche closed, before it produced an answer.";

#[derive(Default)]
pub struct SettlementState {
    tenants: HashSet<String>,
    orphan_sweep_scheduled: bool,
    last: Option<Value>,
    /// Test seam: replaces `START_DELAY_MS`.
    pub start_delay_ms: Option<u64>,
}

#[derive(Clone, Default)]
pub struct Options {
    pub run_budget: Option<usize>,
    pub deadline_ms: Option<f64>,
    pub now: Option<super::startup_reconciliation::Elapsed>,
    pub now_ms: Option<i64>,
    /// Test seam (S40-03, RV2 R1): runs with the run id and the step:
    /// `"after_reconcile"` and `"after_takeover"` right after the settlement's
    /// own write, `"before_effect"` right before its Stop.
    pub pause_at: Option<Arc<dyn Fn(&str, &str) + Send + Sync>>,
    pub settle_after_ms: Option<i64>,
}

/// `settleCodevalancheAgentApiRuntimeAbandonedRun`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Settlement {
    Settled(String),
    AlreadyTerminal,
    Kept(&'static str),
}

fn has_pending_question(state: &Value) -> bool {
    matches!(text(&state["pendingUserQuestion"]["status"]), "waiting" | "answered")
}
fn tools(state: &Value) -> impl Iterator<Item = &Value> {
    state["toolCalls"].as_array().into_iter().flatten()
}
/// `readCodevalancheAgentSubscriptionQuotaDetails(output) !== null`.
fn quota_details(output: &Value) -> bool {
    let quota = &output["codevalancheSubscriptionQuota"];
    quota.is_object()
        && matches!(text(&quota["format"]), "codevalanche-agent-subscription-quota/v1" | "creator-agent-subscription-quota/v1")
        && quota["details"].is_object()
        && ["provider", "modelId", "authRoute"].iter().all(|key| quota["details"][*key].is_string())
}
/// `keepCodevalancheAgentAbandonedRunBeforeSettling`.
pub fn keep_before_settling(state: &Value, close_waiting_on_user: bool) -> Option<&'static str> {
    if has_pending_question(state) && !close_waiting_on_user {
        return Some("waiting_on_user");
    }
    if RunStatus::read(state) == Some(RunStatus::Running)
        && tools(state).any(|t| t["status"] == "resolved" && quota_details(&t["output"]))
    {
        return Some("waiting_for_limit_reset");
    }
    None
}
/// `keepCodevalancheAgentAbandonedRunAfterReconcile`.
pub fn keep_after_reconcile(state: &Value, close_waiting_on_user: bool) -> Option<&'static str> {
    if state["pendingApprovalIds"].as_array().is_some_and(|a| !a.is_empty()) && !close_waiting_on_user {
        return Some("waiting_on_user");
    }
    let question_to_withdraw = close_waiting_on_user && has_pending_question(state);
    if !question_to_withdraw && tools(state).any(|t| t["status"] == "running") {
        return Some("tool_still_running");
    }
    if question_to_withdraw && (RunStatus::read(state) == Some(RunStatus::Failed) || state["cancelRequested"] == true) {
        return Some("waiting_on_user");
    }
    None
}
/// `hasCodevalancheAgentRunEnded`: a terminal EVENT, not a reduced `failed`.
fn run_ended(state: &Value) -> bool {
    let status = RunStatus::read(state);
    matches!(status, Some(RunStatus::Finished | RunStatus::Cancelled))
        || (status == Some(RunStatus::Failed) && state["finishedAt"].as_str().is_some_and(|s| !s.is_empty()))
}

impl NativeRuntime {
    /// What the last settlement of this process found, once it has.
    pub fn abandoned_run_settlement_report(&self) -> Option<Value> {
        self.startup.settlement.lock().unwrap_or_else(|p| p.into_inner()).last.clone()
    }
    /// Test seam (`setCodevalancheStartupAbandonedRunSettlementStartDelayForTests`).
    pub fn set_abandoned_run_settlement_start_delay(&self, delay_ms: Option<u64>) {
        self.startup.settlement.lock().unwrap_or_else(|p| p.into_inner()).start_delay_ms = delay_ms;
    }

    /// `offerCodevalancheRunningAbandonedRunSettlement` +
    /// `scheduleCodevalancheStartupAbandonedRunSettlement`: never throws and
    /// never makes its caller wait, not for the latch and not for the work.
    pub fn offer_abandoned_run_settlement(
        self: &Arc<Self>,
        ctx: &AgentContext,
        candidate_run_ids: Vec<String>,
        env: Option<&str>,
        ceiling_ms: u64,
        options: Options,
    ) -> &'static str {
        if disabled(env) {
            return "disabled_by_env";
        }
        let tenant = format!("{}\u{0}{}", ctx.projects.tenant_id, ctx.projects.owner_id);
        let (sweep_orphans, delay) = {
            let mut state = self.startup.settlement.lock().unwrap_or_else(|p| p.into_inner());
            if !state.tenants.insert(tenant) {
                return "already-scheduled";
            }
            let sweep_orphans = !state.orphan_sweep_scheduled;
            if candidate_run_ids.is_empty() && !sweep_orphans {
                return "nothing-offered";
            }
            state.orphan_sweep_scheduled = true;
            (sweep_orphans, state.start_delay_ms.unwrap_or(START_DELAY_MS))
        };
        let runtime = Arc::clone(self);
        let ctx = ctx.clone();
        let interactive = self.studio_interactive();
        std::thread::spawn(move || {
            let started_by = if interactive { "interactive" } else { runtime.wait_studio_interactive(ceiling_ms) };
            let _turn = runtime.startup.settlement_turn.lock().unwrap_or_else(|p| p.into_inner());
            // Never inside the caller's turn, and never inside the boot.
            std::thread::sleep(std::time::Duration::from_millis(delay));
            let offered = candidate_run_ids.len();
            let report = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                runtime.run_abandoned_run_settlement(started_by, Some(&ctx), &candidate_run_ids, sweep_orphans, &options)
            }))
            .unwrap_or_else(|_| {
                json!({"startedBy":started_by,"durationMs":0,"offered":offered,"orphaned":0,"examined":0,"settled":0,
                    "settledJournalOnly":0,"retired":0,"alreadyTerminal":0,"keptRecent":0,"keptAlive":0,
                    "keptWaitingOnUser":0,"keptUnsettleable":0,"failed":0,"truncatedByBudget":false,
                    "truncatedByDeadline":false,"skipped":true})
            });
            runtime.startup.settlement.lock().unwrap_or_else(|p| p.into_inner()).last = Some(report);
        });
        "scheduled"
    }

    /// `runCodevalancheStartupAbandonedRunSettlement`. `ctx` is the offering
    /// tenant's: its offered runs are closed in full (conversation included);
    /// orphans, and every run when `ctx` is None, in the journal only.
    pub fn run_abandoned_run_settlement(
        &self,
        started_by: &str,
        ctx: Option<&AgentContext>,
        candidate_run_ids: &[String],
        sweep_orphans: bool,
        options: &Options,
    ) -> Value {
        let origin = Instant::now();
        let now = options.now.clone().unwrap_or_else(|| Arc::new(move || origin.elapsed().as_secs_f64() * 1000.0));
        let started_at = now();
        let run_budget = options.run_budget.unwrap_or(RUN_BUDGET);
        let deadline_ms = options.deadline_ms.unwrap_or(DEADLINE_MS);
        let now_ms = options.now_ms.unwrap_or(self.clock.unix_ms() as i64);
        let settle_after_ms = options.settle_after_ms.unwrap_or(SETTLE_AFTER_MS);
        let mut offered_ids: Vec<String> = vec![];
        for id in candidate_run_ids {
            let id = crate::projection::js_trim(id);
            if !id.is_empty() && !offered_ids.iter().any(|known| known == id) {
                offered_ids.push(id.to_owned());
            }
        }
        let mut counts = json!({"orphaned":0,"examined":0,"settled":0,"settledJournalOnly":0,"retired":0,
            "alreadyTerminal":0,"keptRecent":0,"keptAlive":0,"keptWaitingOnUser":0,"keptUnsettleable":0,"failed":0});
        let bump = |counts: &mut Value, key: &str| counts[key] = json!(counts[key].as_u64().unwrap_or(0) + 1);
        let (mut truncated_by_budget, mut truncated_by_deadline) = (false, false);
        let finish = |counts: &Value, skipped: bool, budget: bool, deadline: bool| {
            let mut report = json!({"startedBy":started_by,"durationMs":(now() - started_at).max(0.0),"offered":offered_ids.len()});
            for (key, value) in counts.as_object().unwrap() {
                report[key] = value.clone();
            }
            report["truncatedByBudget"] = json!(budget);
            report["truncatedByDeadline"] = json!(deadline);
            report["skipped"] = json!(skipped);
            report
        };
        if self.store.runtime_truth().map_or(true, |truth| truth["truthMode"] != "durable") {
            return finish(&counts, true, false, false);
        }
        // The non-terminal runs and their last event, in journal order.
        let mut active: Vec<(String, Option<i64>)> = vec![];
        let listed = (|| -> AgentResult<()> {
            // Ended runs are known from their summaries; only the others'
            // histories are read (owner, 9 Nov 2026: this read every run).
            let ended = self.store.ended_run_ids()?;
            // 28 Nov 2026: only the ids are needed here; no projection is copied.
            let ids = self.store.listed_run_ids()?;
            let open: std::collections::HashSet<String> =
                ids.iter().filter(|id| !ended.contains(*id)).cloned().collect();
            // One walk for all of them, not one per run.
            self.store.hold_runs(&open)?;
            for id in ids {
                if ended.contains(&id) {
                    continue;
                }
                let events = self.store.read_run_for_wire(&id)?;
                if events.is_empty() || terminal(&events) {
                    continue;
                }
                let last = events.last().and_then(|e| parse_ms(text(&e.value["ts"])));
                active.push((id, last));
            }
            Ok(())
        })();
        if listed.is_err() {
            return finish(&counts, true, false, false);
        }
        // (run id, last event ms, journal only)
        let mut ordered: Vec<(String, i64, bool)> = vec![];
        for id in &offered_ids {
            let Some((_, last)) = active.iter().find(|(known, _)| known == id) else {
                bump(&mut counts, "alreadyTerminal");
                continue;
            };
            let Some(last) = *last else {
                bump(&mut counts, "keptUnsettleable");
                continue;
            };
            if (now_ms - last).max(0) < settle_after_ms {
                bump(&mut counts, "keptRecent");
                continue;
            }
            ordered.push((id.clone(), last, false));
        }
        if sweep_orphans {
            for (id, last) in &active {
                if offered_ids.contains(id) {
                    continue;
                }
                let Some(last) = *last else { continue };
                if (now_ms - last).max(0) < settle_after_ms {
                    continue;
                }
                bump(&mut counts, "orphaned");
                ordered.push((id.clone(), last, true));
            }
        }
        // OLDEST FIRST: a budget that cuts must cut the ones closest to the window.
        ordered.sort_by(|left, right| left.1.cmp(&right.1));
        for (id, _, journal_only) in &ordered {
            if counts["examined"].as_u64().unwrap_or(0) as usize >= run_budget {
                truncated_by_budget = true;
                break;
            }
            if now() - started_at > deadline_ms {
                truncated_by_deadline = true;
                break;
            }
            // Only an explicit false: "cannot tell" folds into true.
            if self.run_worker_active(id) {
                bump(&mut counts, "keptAlive");
                continue;
            }
            bump(&mut counts, "examined");
            let owner_ctx = if *journal_only { None } else { ctx };
            match self.settle_abandoned_run_with(owner_ctx, id, STOPPED_WHEN_APP_CLOSED_REASON, true, options.pause_at.as_deref()) {
                Ok(Settlement::Settled(_)) => {
                    bump(&mut counts, "settled");
                    if *journal_only {
                        bump(&mut counts, "settledJournalOnly");
                    }
                }
                Ok(Settlement::AlreadyTerminal) => bump(&mut counts, "alreadyTerminal"),
                Ok(Settlement::Kept("waiting_on_user" | "waiting_for_limit_reset")) => bump(&mut counts, "keptWaitingOnUser"),
                // S40-03: someone used the run while it was being closed.
                Ok(Settlement::Kept("changed")) => bump(&mut counts, "keptRecent"),
                Ok(Settlement::Kept(_)) => bump(&mut counts, "keptUnsettleable"),
                Err(_) => bump(&mut counts, "failed"),
            }
        }
        finish(&counts, false, truncated_by_budget, truncated_by_deadline)
    }

    /// `settleCodevalancheAgentApiRuntimeAbandonedRun`. With `ctx`, the
    /// conversation gets the turn; without it, nothing is written into any
    /// workspace.
    pub fn settle_abandoned_run(
        &self,
        ctx: Option<&AgentContext>,
        id: &str,
        reason: &str,
        close_waiting_on_user: bool,
    ) -> AgentResult<Settlement> {
        self.settle_abandoned_run_with(ctx, id, reason, close_waiting_on_user, None)
    }

    fn settle_abandoned_run_with(
        &self,
        ctx: Option<&AgentContext>,
        id: &str,
        reason: &str,
        close_waiting_on_user: bool,
        pause_at: Option<&(dyn Fn(&str, &str) + Send + Sync)>,
    ) -> AgentResult<Settlement> {
        let terminal_on_disk = || self.store.read_run_for_wire(id).is_ok_and(|events| terminal(&events));
        let events = self.store.read_run_for_wire(id)?;
        if events.is_empty() {
            return Ok(Settlement::Kept("missing"));
        }
        if terminal(&events) {
            return Ok(Settlement::AlreadyTerminal);
        }
        let opened = crate::kernel::replay_wire_events(&events).and_then(|state| {
            state.assert_policy_known()?;
            Ok(state)
        });
        let mut state = match opened {
            Ok(state) => state.logic_view().clone(),
            Err(error) if error.code == "invalid_codevalanche_agent_event_log" => return Ok(Settlement::Kept("unreadable")),
            Err(error) => return Err(error),
        };
        if reason == STOPPED_WHEN_APP_CLOSED_REASON && state["cancelRequested"] != true
            && events.first().is_some_and(|e| e.value["payload"]["sendAdmissionKey"].is_string())
            && !events.iter().any(|e| e.value["kind"] == "run.checkpointed" && e.value["payload"]["sendDelivery"] == "claimed") {
            return Ok(Settlement::Kept("send_awaiting_dispatch"));
        }
        if let Some(why) = keep_before_settling(&state, close_waiting_on_user) {
            return Ok(Settlement::Kept(why));
        }
        let mut stopped_here = false;
        // S40-03: the journal this decision was made on. The Stop is written
        // only if, under the run owner's lock, nothing was added since and no
        // worker holds the run: an owner who answered meanwhile keeps the run.
        let mut seen = events.len();
        let pause = |step: &str| if let Some(pause) = pause_at { pause(id, step) };
        let settled = (|| -> AgentResult<Value> {
            // A turn cut off mid-way: the run-owner rule records the interruption first.
            if matches!(RunStatus::read(&state), Some(RunStatus::Running | RunStatus::WaitingApproval | RunStatus::CancelRequested))
                && tools(&state).any(|t| t["status"] == "running")
            {
                self.reconcile_unattended(id)?;
                pause("after_reconcile");
                // RV2 R1: the length and the state of ONE read, so nothing
                // added after the reconcile is counted without being seen.
                (state, seen) = self.decided_on(id)?;
            }
            if !run_ended(&state) {
                if let Some(why) = keep_after_reconcile(&state, close_waiting_on_user) {
                    return Err(crate::AgentError::new(200, "kept", why));
                }
                let at = self.clock.now();
                pause("before_effect");
                if RunStatus::read(&state) == Some(RunStatus::Failed) || state["cancelRequested"] == true {
                    let transition = self.transition_for_run(id)?;
                    let _serial = transition.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
                    self.unchanged_since(id, seen)?;
                    self.settle_cancel_terminal(id, &at)?;
                } else {
                    // `requestCodevalancheRunCancelWithLeaseTakeover`.
                    match self.request_cancel_unattended(id, reason, &at, seen) {
                        Err(error) if error.message.contains("run_lease_expired_requires_takeover")
                            || error.code == "run_lease_expired_requires_takeover" =>
                        {
                            self.take_over_expired_run_lease(id, &at)?;
                            pause("after_takeover");
                            // The takeover is this settlement's own write; what
                            // came after it is read with it and judged again.
                            (state, seen) = self.decided_on(id)?;
                            if run_ended(&state) || RunStatus::read(&state) == Some(RunStatus::Failed) || state["cancelRequested"] == true {
                                return Err(crate::AgentError::new(200, "kept", "changed"));
                            }
                            if let Some(why) = keep_after_reconcile(&state, close_waiting_on_user) {
                                return Err(crate::AgentError::new(200, "kept", why));
                            }
                            self.request_cancel_unattended(id, reason, &at, seen)?;
                        }
                        other => other?,
                    }
                    stopped_here = true;
                }
                state = self.state_unchecked(id)?.logic_view().clone();
            }
            Ok(state.clone())
        })();
        let state = match settled {
            Ok(state) => state,
            Err(error) if error.code == "kept" => {
                let why = match error.message.as_str() {
                    "waiting_on_user" => "waiting_on_user",
                    "changed" => "changed",
                    _ => "tool_still_running",
                };
                return Ok(Settlement::Kept(why));
            }
            // Somebody else closed it between our read and our write.
            Err(_) if terminal_on_disk() => return Ok(Settlement::AlreadyTerminal),
            Err(error) => return Err(error),
        };
        if !run_ended(&state) {
            return Ok(Settlement::Kept("tool_still_running"));
        }
        if let Some(ctx) = ctx {
            // The terminal event is authoritative; a later read retries the transcript.
            let mut current = ctx.clone();
            current.now = self.clock.now();
            current.projects.now = current.now.clone();
            if let Ok(scope) = self.authorize_state(&current, &state) {
                let recorded = tools(&state)
                    .filter_map(|t| t["output"]["assistantMessage"].as_str())
                    .any(|s| !s.trim().is_empty());
                let closed = stopped_here && RunStatus::read(&state) == Some(RunStatus::Cancelled) && !recorded;
                self.publish_terminal_projection(&current, &scope, id, &state, closed.then_some(STOPPED_WHEN_APP_CLOSED_SILENT_OUTCOME));
            }
        }
        Ok(Settlement::Settled(text(&state["status"]).to_owned()))
    }

    /// The run's state and the journal length it was built from, from one
    /// read (RV2 R1).
    fn decided_on(&self, id: &str) -> AgentResult<(Value, usize)> {
        let events = self.store.read_run_for_wire(id)?;
        let state = crate::kernel::replay_wire_events(&events)?.logic_view().clone();
        Ok((state, events.len()))
    }

    /// The run owner's `requestCancel`, for a run no worker of any process
    /// holds: no live question can be withdrawn, so a waiting turn ends its own
    /// tool (#56), then `settleRunTerminalIfNeeded`.
    fn request_cancel_unattended(&self, id: &str, reason: &str, at: &str, seen: usize) -> AgentResult<()> {
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
        self.unchanged_since(id, seen)?;
        self.commit(id, "run.cancel.requested", &json!({"reason":if reason.is_empty(){"user"}else{reason}}), at)?;
        let state = self.state_unchecked(id)?.logic_view().clone();
        let pending = state["pendingUserQuestion"].clone();
        if matches!(text(&pending["status"]), "waiting" | "answered") {
            self.commit(id,"user_question.cancelled",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),at)?;
            let tool = self.state_unchecked(id)?.logic_view()["toolCalls"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|tool| tool["toolCallId"] == pending["toolCallId"])
                .cloned();
            if let Some(tool) = tool.filter(|tool| !matches!(text(&tool["status"]), "failed" | "resolved")) {
                self.commit_tool(id,"tool.failed",&json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"ask_user_question_cancelled","message":"The user cancelled the pending question."}}),at)?;
            }
        }
        self.settle_cancel_terminal(id, at)
    }

    /// S40-03, called under the run owner's lock: the run's journal still has
    /// the `seen` events the settlement decided on, and no worker holds it.
    fn unchanged_since(&self, id: &str, seen: usize) -> AgentResult<()> {
        if self.store.read_run_for_wire(id)?.len() != seen || self.run_worker_active(id) {
            return Err(crate::AgentError::new(200, "kept", "changed"));
        }
        Ok(())
    }
}
