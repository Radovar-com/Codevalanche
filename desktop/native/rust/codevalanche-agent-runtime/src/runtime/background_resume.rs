//! Resuming runs parked on a subscription usage limit, with no window open
//! (`lib/desktop/codevalancheDesktopBackgroundRunResumer.ts`, resume 0002).
//!
//! A run whose tool call resolved into a usage-limit result stays `running`
//! with a `paused_quota` checkpoint. Node's background beat re-drives such runs
//! through the same self-gating executor a window would use; nothing else
//! resumes them. Once this runtime owns the journal, Node's beat stands down
//! (`codevalancheDesktopBackgroundSchedulerBootstrap.ts`) and this sweep is the
//! only driver.
//!
//! WHAT IS PORTED AS IS. The classification (a non-terminal, non-retired run
//! whose replayed status is `running` and one of whose `resolved` tool calls
//! carries `codevalancheSubscriptionQuota` details), the candidate order (the
//! journal's first-seen order), the fail-closed ownership check before the
//! per-beat cap (a run with no `local:` root is never this tenant's), the
//! active-run skip (a run another driver holds, or whose last resume has not
//! landed), the cap of three provider attempts per beat (a readiness decline
//! does not count), the cap of three detached resumes in flight, and the
//! per-tenant cursor that rotates the start of the next beat. The executor
//! is [`NativeRuntime::execute`]: a run whose reset has not come declines in
//! `quota_prepare` with no provider call, exactly like
//! `executeCodevalancheDesktopAgentRunWithSubscriptionQuota`.
//!
//! WHO IT RUNS AS. Node visits every tenant under the scheduler identity
//! (`local-user`), and only in local-owner mode; so does this sweep: the shell's
//! own beat (`native_composition::agents_upkeep`, L3b) calls
//! [`NativeRuntime::sweep_scheduler_tenants`] with the profile's roots, and it
//! visits `local-dev` and every account tenant whose folder holds a workspace
//! still in the registry ([`scheduler_tenants`]). The ownership answer is the
//! runtime's own `authorize_state`, the check every run route applies; any
//! refusal is "another tenant's run", left untouched.
//!
//! WHEN. Once per beat of the shell (Node's cadence: 15 s after the start,
//! then every 60 s), never while the previous sweep of this process is still
//! dispatching, and never in the first 15 s of the process (Node:
//! `isCodevalancheStartupWorkObservationOpen`). It no longer rides the
//! prompt-queue wake, which a settled run also sends.
use super::{transitions::text, NativeRuntime};
use crate::{kernel::RunStatus, AgentContext, AgentResult};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

/// `CODEVALANCHE_DESKTOP_RESUME_MAX_RUNS_PER_BEAT`.
pub const MAX_RUNS_PER_BEAT: usize = 3;
/// The startup observation window the tenant passes wait out.
pub const STARTUP_WINDOW: Duration = Duration::from_millis(15_000);
pub const REASON: &str = "subscription_quota_pause";
/// The readiness refusals Node's executor reports through `onDeclined`.
pub const READINESS_DECLINES: [&str; 3] = [
    "workspace_subscription_quota_readiness_reset_not_reached",
    "workspace_subscription_quota_readiness_reset_unknown",
    "workspace_subscription_quota_readiness_subscription_unavailable",
];

/// `readCodevalancheAgentSubscriptionQuotaDetails(output) !== null`.
pub fn subscription_quota_details(output: &Value) -> Option<&Value> {
    let quota = output.as_object()?.get("codevalancheSubscriptionQuota")?;
    let record = quota.as_object()?;
    let format = record.get("format").and_then(Value::as_str)?;
    if format != "codevalanche-agent-subscription-quota/v1" && format != "creator-agent-subscription-quota/v1" {
        return None;
    }
    let details = record.get("details")?;
    let fields = details.as_object()?;
    ["provider", "modelId", "authRoute"]
        .iter()
        .all(|key| fields.get(*key).is_some_and(Value::is_string))
        .then_some(details)
}
/// `hasCodevalancheAgentSubscriptionQuotaPause(state.toolCalls)`.
pub fn has_subscription_quota_pause(tool_calls: &Value) -> bool {
    tool_calls.as_array().is_some_and(|calls| {
        calls
            .iter()
            .any(|call| call["status"] == "resolved" && subscription_quota_details(&call["output"]).is_some())
    })
}
/// The `local:` root-ref contract (`readCodevalancheDesktopResumeWorkspaceRoot`).
pub fn local_workspace_root(root_ref: &Value) -> Option<String> {
    let rest = root_ref.as_str()?.strip_prefix("local:")?;
    let trimmed = crate::projection::js_trim(rest);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}
/// `isEligible` over one run's replayed state.
pub fn resume_eligible(state: &Value) -> bool {
    RunStatus::read(state) == Some(RunStatus::Running) && has_subscription_quota_pause(&state["toolCalls"])
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub run_id: String,
    pub workspace_root: Option<String>,
}
impl Candidate {
    pub fn to_json(&self) -> Value {
        json!({"runId":self.run_id,"reason":REASON,"workspaceRoot":self.workspace_root})
    }
}
#[derive(Debug, Clone, Default)]
pub struct Survey {
    pub candidates: Vec<Candidate>,
    pub total_runs: usize,
    pub considered: usize,
}

/// What one resume answered (`resumeRun`'s result).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resumed {
    /// The executor admitted execution; the provider work goes on detached.
    Claimed,
    /// Settled before any claim: `ok`, with the run's status.
    Settled { ok: bool, status: Option<String>, error: Option<String>, declined: bool },
}
/// The sweep's view of the world, injected so the policy is testable alone.
pub trait ResumePorts {
    /// Ok, or the refusal detail when the run is not this tenant's. Only asked
    /// for a candidate that declares a `local:` root.
    fn ownership(&self, candidate: &Candidate) -> Result<(), String>;
    fn active(&self, run_id: &str) -> bool;
    /// F04: the project is paused or its owner stopped the agent: the run keeps
    /// its checkpoint, and a sweep after that takes it up.
    fn held(&self, _: &Candidate) -> bool {
        false
    }
    /// A resume that throws is `Err(detail)`.
    fn resume(&self, run_id: &str) -> Result<Resumed, String>;
}

/// The policy state Node keeps per store and tenant (`resumeFlights`,
/// `resumeCursors`): detached resumes not yet landed, and the next start.
#[derive(Debug, Default, Clone)]
pub struct TenantResumeState {
    pub flights: HashSet<String>,
    pub cursor: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Attempt {
    pub run_id: String,
    pub resumed: bool,
    pub status: Option<String>,
    pub error: Option<String>,
    pub pending: bool,
}
#[derive(Debug, Clone, PartialEq)]
pub struct SweepEvent {
    pub kind: &'static str,
    pub run_id: String,
    pub detail: Option<String>,
}
#[derive(Debug, Clone, Default)]
pub struct SweepReport {
    pub scanned: usize,
    pub candidates: usize,
    pub skipped_active: usize,
    pub skipped_foreign_tenant: usize,
    pub skipped_held: usize,
    pub attempts: Vec<Attempt>,
    pub deferred: usize,
    pub refusal: Option<&'static str>,
    pub considered: usize,
    pub events: Vec<SweepEvent>,
}
impl SweepReport {
    /// The report's policy fields, shaped as Node's report (the cache metrics
    /// Node adds, `reused` and `reconciled`, have no native counterpart: the
    /// native index is resident and never rebuilt by a beat).
    pub fn to_json(&self) -> Value {
        json!({
            "scanned": self.scanned,
            "candidates": self.candidates,
            "skippedActive": self.skipped_active,
            "skippedForeignTenant": self.skipped_foreign_tenant,
            "skippedHeld": self.skipped_held,
            "attempts": self.attempts.iter().map(|a| {
                let mut row = json!({"runId":a.run_id,"reason":REASON,"resumed":a.resumed,"status":a.status,"error":a.error});
                row["pending"] = json!(a.pending);
                row
            }).collect::<Vec<_>>(),
            "deferred": self.deferred,
            "refusal": self.refusal,
        })
    }
    pub fn events_json(&self) -> Value {
        Value::Array(
            self.events
                .iter()
                .map(|e| {
                    let mut row = json!({"type":e.kind,"runId":e.run_id});
                    if let Some(detail) = &e.detail {
                        row["detail"] = json!(detail);
                    }
                    row
                })
                .collect(),
        )
    }
}

/// `sweepCodevalancheDesktopResumableRuns` with `detachResumes: true`, the
/// production mode, after the tenant check. Pure over its ports.
pub fn sweep(
    survey: &Survey,
    ports: &dyn ResumePorts,
    state: &mut TenantResumeState,
    max_runs: usize,
) -> SweepReport {
    let max_runs = if max_runs == 0 { MAX_RUNS_PER_BEAT } else { max_runs };
    let candidates = &survey.candidates;
    let mut report = SweepReport {
        scanned: survey.total_runs,
        candidates: candidates.len(),
        considered: survey.considered,
        ..SweepReport::default()
    };
    let mut readiness_declines = 0usize;
    let start = if candidates.is_empty() { 0 } else { state.cursor % candidates.len() };
    let ordered = candidates[start..].iter().chain(candidates[..start].iter());
    for (offset, candidate) in ordered.enumerate() {
        let ownership = match &candidate.workspace_root {
            None => Err("workspace_root_missing".to_owned()),
            Some(_) => ports.ownership(candidate),
        };
        if let Err(detail) = ownership {
            report.skipped_foreign_tenant += 1;
            report.events.push(SweepEvent {
                kind: "run_skipped_foreign_tenant",
                run_id: candidate.run_id.clone(),
                detail: (!detail.is_empty()).then_some(detail),
            });
            continue;
        }
        if state.flights.contains(&candidate.run_id) || ports.active(&candidate.run_id) {
            report.skipped_active += 1;
            continue;
        }
        if report.attempts.len() - readiness_declines >= max_runs || state.flights.len() >= max_runs {
            report.deferred += 1;
            continue;
        }
        // Asked last: a run that is not held is resumed.
        if ports.held(candidate) {
            report.skipped_held += 1;
            continue;
        }
        // Reserved before the executor is asked, as Node does.
        state.flights.insert(candidate.run_id.clone());
        state.cursor = (start + offset + 1) % candidates.len();
        let mut attempt = Attempt {
            run_id: candidate.run_id.clone(),
            resumed: false,
            status: None,
            error: None,
            pending: true,
        };
        match ports.resume(&candidate.run_id) {
            Ok(Resumed::Claimed) => {}
            Ok(Resumed::Settled { ok, status, error, declined }) => {
                attempt.resumed = ok;
                attempt.status = status;
                attempt.error = error;
                attempt.pending = false;
                let declined = declined
                    || attempt.error.as_deref() == Some("workspace_subscription_quota_readiness_reset_not_reached");
                if declined {
                    readiness_declines += 1;
                }
                report.events.push(SweepEvent {
                    kind: if attempt.resumed { "run_resumed" } else if declined { "run_declined" } else { "run_failed" },
                    run_id: candidate.run_id.clone(),
                    detail: attempt.error.clone(),
                });
                state.flights.remove(&candidate.run_id);
            }
            Err(detail) => {
                attempt.error = Some(detail.clone());
                attempt.pending = false;
                report.events.push(SweepEvent {
                    kind: "run_failed",
                    run_id: candidate.run_id.clone(),
                    detail: Some(detail),
                });
                state.flights.remove(&candidate.run_id);
            }
        }
        report.attempts.push(attempt);
    }
    report
}

/// `CODEVALANCHE_DESKTOP_SCHEDULER_GUEST_TENANT_ID` and the scheduler's user.
pub const SCHEDULER_GUEST_TENANT: &str = "local-dev";
pub const SCHEDULER_USER: &str = "local-user";

/// `listCodevalancheDesktopSchedulerTenantIdsWithRegistryEntries`: the guest
/// tenant and every account tenant (`acct-` + 16 hex) in sorted order, kept
/// when its folder holds a `cws_` workspace without `registry-removed.json`
/// (or cannot be read for a reason other than its absence).
pub fn scheduler_tenants(storage_root: &Path) -> Vec<String> {
    let mut accounts: Vec<String> = std::fs::read_dir(storage_root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .filter(|name| {
            name.strip_prefix("acct-")
                .is_some_and(|hash| hash.len() == 16 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        })
        .collect();
    // JavaScript's default sort: UTF-16 code units; these names are ASCII.
    accounts.sort();
    std::iter::once(SCHEDULER_GUEST_TENANT.to_owned())
        .chain(accounts)
        .filter(|tenant| {
            let entries = match std::fs::read_dir(storage_root.join(tenant)) {
                Ok(entries) => entries,
                Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
            };
            entries.flatten().any(|entry| {
                entry.file_type().is_ok_and(|t| t.is_dir())
                    && entry.file_name().to_str().is_some_and(|n| n.starts_with("cws_"))
                    && !entry.path().join("registry-removed.json").exists()
            })
        })
        .collect()
}

/// Per process: the policy state per tenant and the one sweep in flight.
pub struct ResumeSlot {
    states: Mutex<HashMap<String, TenantResumeState>>,
    sweeping: AtomicBool,
    created: Instant,
    last: Mutex<Option<Value>>,
}
impl Default for ResumeSlot {
    fn default() -> Self {
        Self {
            states: Mutex::default(),
            sweeping: AtomicBool::new(false),
            created: Instant::now(),
            last: Mutex::default(),
        }
    }
}

struct RuntimePorts<'a> {
    runtime: &'a Arc<NativeRuntime>,
    ctx: &'a AgentContext,
    states: HashMap<String, Value>,
}
impl ResumePorts for RuntimePorts<'_> {
    /// The runtime's ownership answer: the run's own state through the same
    /// `authorize_state` every run route applies.
    fn ownership(&self, candidate: &Candidate) -> Result<(), String> {
        let state = self
            .states
            .get(&candidate.run_id)
            .ok_or_else(|| "workspace_ownership_unresolved".to_owned())?;
        self.runtime.authorize_state(self.ctx, state).map(|_| ()).map_err(|error| error.code)
    }
    fn active(&self, run_id: &str) -> bool {
        self.runtime.run_worker_active(run_id)
    }
    fn held(&self, candidate: &Candidate) -> bool {
        self.states.get(&candidate.run_id).is_some_and(|state| {
            let workspace = &state["workspace"];
            self.runtime.holds_automatic_turn(text(&workspace["id"]), text(&workspace["conversationId"]))
        }) || !self.runtime.limit_may_resume(&candidate.run_id)
    }
    fn resume(&self, run_id: &str) -> Result<Resumed, String> {
        let ctx = AgentContext {
            projects: self.ctx.projects.clone(),
            request_id: crate::http::runs::completion::generated_request_id("req_bg_resume"),
            now: self.runtime.clock.now(),
        };
        let went_on = self.runtime.execute(&ctx, run_id).and_then(|projection| Ok((projection, self.runtime.execution_observation(run_id)?)));
        self.runtime.limit_resumed(run_id, went_on.as_ref().is_ok_and(|(_, status)| status.running));
        let (projection, status) = went_on.map_err(|error| error.code)?;
        if status.running {
            return Ok(Resumed::Claimed);
        }
        // Not running after the executor returned: no provider attempt was
        // made (a checkpoint or readiness decision, or nothing left to do).
        Ok(match status.quota_pause_error {
            Some(code) => Resumed::Settled { ok: false, status: None, error: Some(code), declined: true },
            None => Resumed::Settled {
                ok: true,
                status: projection.logic_view()["status"].as_str().map(str::to_owned),
                error: None,
                declined: true,
            },
        })
    }
}

/// `surveyCodevalancheDesktopResumableRuns`: the parked runs, in journal
/// first-seen order, read from the resident index (retired runs are not
/// listed), with each candidate's replayed state for its ownership check.
pub fn survey(store: &crate::RuntimeStore) -> AgentResult<(Survey, HashMap<String, Value>)> {
    // n10 H3-a: an ended run is never a candidate. 28 Nov 2026: it is now left out before its
    // projection is copied at all (the beat surveys every minute; a real profile has thousands
    // of ended runs, and each was cloned only to be skipped). Same answer as before: a terminal
    // status is plain text, never an exact UTF-16 tail, and `total_runs` still counts every run.
    let (runs, total_runs) = store.list_runs_matching_header(|state| !super::transitions::ended(state))?;
    let mut survey = Survey { total_runs, ..Survey::default() };
    let mut states = HashMap::new();
    for run in runs {
        // An unreadable history is not a resume candidate.
        let Ok(state) = run.try_value() else { continue };
        survey.considered += 1;
        if !resume_eligible(&state) {
            continue;
        }
        let run_id = text(&state["runId"]).to_owned();
        survey.candidates.push(Candidate {
            run_id: run_id.clone(),
            workspace_root: local_workspace_root(&state["workspace"]["rootRef"]),
        });
        states.insert(run_id, state);
    }
    Ok((survey, states))
}

impl NativeRuntime {
    /// [`survey`] over this runtime's journal.
    pub fn survey_resumable_runs(&self) -> AgentResult<(Survey, HashMap<String, Value>)> {
        survey(&self.store)
    }

    /// One sweep for the tenant of `ctx`, the current native session.
    pub fn sweep_resumable_runs(self: &Arc<Self>, ctx: &AgentContext) -> SweepReport {
        if ctx.projects.owner_id.trim().is_empty() || ctx.projects.tenant_id.trim().is_empty() {
            return SweepReport { refusal: Some("tenant_session_missing"), ..SweepReport::default() };
        }
        let (survey, states) = match self.survey_resumable_runs() {
            Ok(survey) => survey,
            Err(_) => return SweepReport::default(),
        };
        let ports = RuntimePorts { runtime: self, ctx, states };
        let tenant = ctx.projects.tenant_id.clone();
        let mut state = {
            let mut states = self.resume.states.lock().unwrap_or_else(|p| p.into_inner());
            let state = states.entry(tenant.clone()).or_default();
            // A detached resume lands when its run's worker is no longer active.
            state.flights.retain(|run| self.run_worker_active(run));
            state.clone()
        };
        let report = sweep(&survey, &ports, &mut state, MAX_RUNS_PER_BEAT);
        self.resume.states.lock().unwrap_or_else(|p| p.into_inner()).insert(tenant, state);
        for event in report.events.iter().filter(|e| e.kind == "run_failed") {
            super::run_trace::trace(
                &event.run_id,
                "background_resume_failed",
                json!({"error": event.detail.as_deref().unwrap_or("resume_failed")}),
            );
        }
        *self.resume.last.lock().unwrap_or_else(|p| p.into_inner()) = Some(report.to_json());
        report
    }

    /// L3b, the shell's beat: one sweep per local tenant as the scheduler
    /// identity (`runResumeSweep(tenantId)` for each of [`scheduler_tenants`]),
    /// in order. `base` carries the profile's roots and the authorization; its
    /// identity is replaced per tenant. Nothing in the startup window or while
    /// another sweep of this process runs; a tenant that fails is skipped.
    pub fn sweep_scheduler_tenants(
        self: &Arc<Self>,
        base: &codevalanche_projects::ProjectsContext,
    ) -> Vec<(String, SweepReport)> {
        if self.resume.created.elapsed() < STARTUP_WINDOW || self.resume.sweeping.swap(true, Ordering::AcqRel) {
            return Vec::new();
        }
        struct Done<'a>(&'a AtomicBool);
        impl Drop for Done<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let _done = Done(&self.resume.sweeping);
        self.sweep_tenants(base, &scheduler_tenants(&base.storage_root))
    }
    /// The tenant pass itself, unguarded: each tenant's sweep as the scheduler
    /// identity, in the order given.
    pub fn sweep_tenants(
        self: &Arc<Self>,
        base: &codevalanche_projects::ProjectsContext,
        tenants: &[String],
    ) -> Vec<(String, SweepReport)> {
        let mut reports = Vec::new();
        for tenant in tenants {
            let now = self.clock.now();
            let mut projects = base.clone();
            projects.tenant_id = tenant.clone();
            projects.owner_id = SCHEDULER_USER.to_owned();
            projects.now = now.clone();
            let ctx = AgentContext {
                projects,
                request_id: crate::http::runs::completion::generated_request_id("req_bg_resume"),
                now,
            };
            if let Ok(report) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.sweep_resumable_runs(&ctx))) {
                reports.push((tenant.clone(), report));
            }
        }
        reports
    }

    /// Starts one sweep on its own thread, unless one is already running or
    /// the process is still inside its startup window. Returns whether it
    /// started.
    pub fn request_background_resume(self: &Arc<Self>, ctx: &AgentContext) -> bool {
        if self.resume.created.elapsed() < STARTUP_WINDOW {
            return false;
        }
        if self.resume.sweeping.swap(true, Ordering::AcqRel) {
            return false;
        }
        let runtime = self.clone();
        let ctx = ctx.clone();
        let spawned = std::thread::Builder::new().name("fn3-background-resume".into()).spawn(move || {
            struct Done<'a>(&'a AtomicBool);
            impl Drop for Done<'_> {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::Release);
                }
            }
            let _done = Done(&runtime.resume.sweeping);
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| runtime.sweep_resumable_runs(&ctx)));
        });
        if spawned.is_err() {
            self.resume.sweeping.store(false, Ordering::Release);
            return false;
        }
        true
    }
    /// The last sweep's report, for the health surface.
    pub fn last_background_resume(&self) -> Option<Value> {
        self.resume.last.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}


#[cfg(test)]
mod survey_work_tests {
    use crate::{JournalConfig, RuntimeStore};
    use serde_json::json;

    /// n10 H3-a (idle CPU, STARE-97 #98): the shell's beat surveys the journal
    /// every minute. An ended run is never a resume candidate, so the survey
    /// must not copy its whole state out to find that out (a real profile has
    /// thousands of ended runs, about 0.5 GB of state). Counts copies, not time.
    #[test]
    fn n10_h3a_the_resume_survey_copies_only_runs_that_have_not_ended() {
        let base = std::env::var_os("FN3_TEST_ROOT").expect("owned FN3_TEST_ROOT required");
        let tmp = tempfile::tempdir_in(base).unwrap();
        let store = RuntimeStore::open(JournalConfig {
            root_dir: tmp.path().join("journal"),
            owner_id: "h3a-survey".into(),
            external_key: None,
            created_at: "2026-11-14T21:00:00.000Z".into(),
        })
        .unwrap();
        let started = |id: &str| {
            store.append(id, "run.started", &json!({
                "actor":{"id":"fixture","kind":"local_user"},
                "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
                "permissionSnapshot":[], "goal":"fixture"
            }), "2026-11-14T21:00:01.000Z").unwrap();
        };
        let ended = ["run.finished", "run.failed", "run.cancelled"];
        for n in 0..60 {
            let id = format!("run_ended_{n}");
            started(&id);
            if ended[n % 3] == "run.cancelled" {
                store.append(&id, "run.cancel.requested", &json!({}), "2026-11-14T21:00:02.000Z").unwrap();
            }
            store.append(&id, ended[n % 3], &json!({}), "2026-11-14T21:00:03.000Z").unwrap();
        }
        started("run_open");
        crate::projection_wire::TRY_VALUE_COPIES.with(|copies| copies.set(0));
        let (survey, _) = super::survey(&store).unwrap();
        let copies = crate::projection_wire::TRY_VALUE_COPIES.with(|copies| copies.get());
        assert_eq!(survey.total_runs, 61);
        assert_eq!(survey.considered, 1, "only the run that has not ended is considered");
        assert_eq!(copies, 1, "the survey copied {copies} run states for 1 run that has not ended");
    }
}
