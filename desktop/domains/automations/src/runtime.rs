use crate::*;
mod answers;
mod idle;
mod parked;
mod pause;
mod changes;
mod projection;
mod receipts;
mod retries;
mod retire_missing;

pub use answers::AnswerFate;
pub(crate) use receipts::receipt;
use receipts::valid_effect_proof;
use codevalanche_automation_delivery::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
};

/// Which project defines each automation (ui-1141, 9 Nov 2026). Several
/// projects may share ONE folder and each works by its own id, but a delivery
/// authority is keyed `adv1:{folder digest}:{automation id}`: the folder alone
/// named the first project registered on it, so a second project's runs were
/// projected into the first one's ledgers and its automations were retired by
/// the first one's tick. The automation id is unique (`atm_` + random), so the
/// project that defines it is the key; the persisted authority ids are unchanged.
#[derive(Default)]
pub(crate) struct AutomationOwners {
    /// automation id -> project id.
    by_automation: HashMap<String, String>,
    /// Folder digests where some project's definitions could not be read: no
    /// project on such a folder may conclude an automation is gone.
    unreadable: HashSet<String>,
}

/// Constructed only after the ingress has authenticated, authorized `agent.run`
/// and established the tenant resource. This crate never mints a session.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AdmittedContext {
    pub tenant_id: String,
    pub session_id: String,
    /// The admitted principal; the native agent-run owner starts the run as it.
    #[serde(default)]
    pub user_id: String,
}
pub trait ProjectsAuthority: Send + Sync {
    fn resolve(&self, context: &AdmittedContext, requested_root: &str) -> Result<Workspace>;
    /// [`Self::resolve`] for the project the caller names (ui-1141): several
    /// projects may share a folder, and the one named is the key. `None` keeps
    /// the folder-only answer.
    fn resolve_named(
        &self,
        context: &AdmittedContext,
        requested_root: &str,
        workspace_id: Option<&str>,
    ) -> Result<Workspace> {
        let _ = workspace_id;
        self.resolve(context, requested_root)
    }
    fn enumerate(&self, context: &AdmittedContext) -> Result<Vec<Workspace>>;
}
#[derive(Clone, Debug)]
pub struct ExecutionRequest {
    pub context: AdmittedContext,
    pub workspace: Workspace,
    pub lease: DeliveryLeaseV1,
    pub definition: Value,
    pub run: Value,
}
#[derive(Clone, Debug)]
pub struct ExecutionAccepted {
    pub conversation_id: Option<String>,
    pub agent_run_id: String,
    pub run_metadata: serde_json::Map<String, Value>,
}
#[derive(Clone, Debug)]
pub struct ExecutionTerminal {
    pub run_id: String,
    pub delivery_id: String,
    pub outcome: CompletionOutcomeV1,
    pub effect_proof_id: String,
    /// The exact requested selection, including Auto or an opaque native alias.
    pub selected_model_id: String,
    pub run_metadata: serde_json::Map<String, Value>,
    pub summary: Option<String>,
    pub findings: Vec<Value>,
    pub changed_paths: Vec<String>,
    pub pending_diff_approval_id: Option<String>,
}
#[derive(Clone, Debug)]
pub enum ExecutionObservation {
    Running {
        agent_run_id: String,
        conversation_id: Option<String>,
    },
    Terminal(Box<ExecutionTerminal>),
    /// Native custody proves that no execution for this delivery survives.
    Absent {
        proof_id: String,
    },
    Unknown,
}
/// The native agent-run owner must implement this. Start is idempotent by
/// delivery_id; errors may be ambiguous and never imply that effects failed.
/// Observe must consult durable terminal/effect receipts, including after restart.
pub trait AgentExecution: Send + Sync {
    fn start(&self, request: &ExecutionRequest) -> Result<ExecutionAccepted>;
    /// Durable exact-delivery receipt plus native custody prove this delivery
    /// has never been admitted. Only that proof permits pending-start replay.
    fn pending_admission(&self, _context: &AdmittedContext, _workspace: &Workspace, _lease: &DeliveryLeaseV1) -> Result<Option<String>> { Ok(None) }
    /// Effective selection frozen by the native owner before admission. None
    /// retains the ordinary automation's captured definition binding.
    fn mission_selected_model(&self, _workspace: &Workspace, _lease: &DeliveryLeaseV1) -> Result<Option<String>> { Ok(None) }
    /// Whether what the project has scheduled waits: the owner put the project on pause (`runtime/pause.rs`).
    fn routines_held(&self, _workspace: &Workspace) -> bool { false }
    /// Whether this delivery, observed as running, waits for something outside the
    /// machine: an answer only the owner can give, or a usage limit's reset. It then
    /// leaves the working place to the other automations (`runtime/parked.rs`).
    fn waits_outside(&self, _context: &AdmittedContext, _workspace: &Workspace, _lease: &DeliveryLeaseV1) -> Result<bool> { Ok(false) }
    /// What an answer that has not been given yet still finds (`runtime/answers.rs`).
    fn answer_fate(&self, _context: &AdmittedContext, _workspace: &Workspace, _lease: &DeliveryLeaseV1) -> Result<AnswerFate> { Ok(AnswerFate::Ended) }
    /// Gives a kept answer to the agent that waits for it, or carries it into a new turn
    /// when the app closed under that agent. An error keeps the answer for the next beat;
    /// `false`: it is being given, and `answer_done` tells when it was.
    fn give_answer(&self, _context: &AdmittedContext, _workspace: &Workspace, _lease: &DeliveryLeaseV1, _answer: &UndeliveredAnswerV1, _fate: AnswerFate) -> Result<bool> { Ok(true) }
    /// Idempotent for the exact run/native delivery identity. A successful
    /// acknowledgment may be replayed after the domain process restarts.
    fn cancel(&self, context: &AdmittedContext, workspace: &Workspace, run: &Value) -> Result<()>;
    fn observe(
        &self,
        context: &AdmittedContext,
        workspace: &Workspace,
        lease: &DeliveryLeaseV1,
    ) -> Result<ExecutionObservation>;
    /// The leased delivery's project is no longer registered (deleted while
    /// the delivery was starting, or its tenant left the scheduler), so there
    /// is no workspace to observe it in. `Absent` proves that no execution of
    /// this delivery survives. The default knows nothing, which keeps the
    /// delivery leased.
    fn observe_unregistered(
        &self,
        _context: &AdmittedContext,
        _lease: &DeliveryLeaseV1,
    ) -> Result<ExecutionObservation> {
        Ok(ExecutionObservation::Unknown)
    }
}
/// Archive policy and chat/wake effects belong to their native owner. No
/// default implementation returns an empty archive reconciliation.
pub trait BeatCollaborator: Send + Sync {
    fn housekeeping(&self, context: &AdmittedContext) -> Result<()>;
    fn reconcile_archive(&self, context: &AdmittedContext, now_ms: i64) -> Result<Value>;
    fn background_health(&self) -> Value;
}
struct StagedProjection {
    projection: AuthorityProjectionV1,
    idle: bool,
}

#[derive(Clone, Copy)]
enum StageIntent<'a> {
    Synchronize,
    Tick(&'a [Value], Option<&'a idle::IdleSnapshot>),
    Manual,
    Resume,
}

pub struct AutomationDomain {
    pub(crate) delivery: AuthorityStore,
    pub(crate) projects: Arc<dyn ProjectsAuthority>,
    pub(crate) agent: Arc<dyn AgentExecution>,
    pub(crate) beat: Arc<dyn BeatCollaborator>,
    owner: String,
    accepted: Mutex<HashSet<String>>,
    cancel_accepted: Mutex<HashSet<(String, String, String)>>,
    tick_gate: Mutex<()>,
    pub(crate) health: Mutex<Value>,
    owners: Mutex<AutomationOwners>,
}
impl AutomationDomain {
    pub fn open(
        profile: PathBuf,
        projects: Arc<dyn ProjectsAuthority>,
        agent: Arc<dyn AgentExecution>,
        beat: Arc<dyn BeatCollaborator>,
    ) -> Result<Self> {
        if !profile.is_absolute() {
            return Err(DomainError::new(503, "state_root_unavailable"));
        }
        let delivery = AuthorityStore::open(&profile.join("automation-delivery"))?;
        Ok(Self {
            delivery,
            projects,
            agent,
            beat,
            owner: format!("native-automation-{}", uuid::Uuid::new_v4()),
            accepted: Mutex::new(HashSet::new()),
            cancel_accepted: Mutex::new(HashSet::new()),
            tick_gate: Mutex::new(()),
            owners: Mutex::new(AutomationOwners::default()),
            health: Mutex::new(
                json!({"schedulerAlive":false,"lastTickAt":null,"lastTickFired":0,"lastTickSkipped":0,"lastTickError":null,"evidenceErrors":[],"automationErrors":[],"runningCount":0,"runningRunIds":[]}),
            ),
        })
    }
    pub(crate) fn mutate<T>(
        &self,
        f: impl FnOnce(&mut AutomationDeliveryAuthority) -> AuthorityResult<T>,
    ) -> Result<T> {
        Ok(self.delivery.transact_authority(f)?)
    }
    pub fn custody_snapshot(&self) -> Result<AuthorityStateV1> {
        Ok(self.delivery.read()?)
    }
    pub fn scheduler_health(&self) -> Result<Value> {
        let mut health = self
            .health
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
            .clone();
        let state = self.delivery.read()?;
        health["runningCount"] = json!(state.leases().count());
        health["runningRunIds"] = json!(state.leases().map(|lease| &lease.run_id).collect::<Vec<_>>());
        health["schedulerAlive"] = json!(!health["lastTickAt"].is_null());
        Ok(health)
    }
    pub(crate) fn store(&self, w: &Workspace) -> Result<WorkspaceStore> {
        WorkspaceStore::open(w)
    }
    fn owners(&self) -> Result<std::sync::MutexGuard<'_, AutomationOwners>> {
        self.owners
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))
    }
    /// Rebuilds [`AutomationOwners`] from every project's own definitions.
    pub(crate) fn scan_owners(&self, workspaces: &[Workspace]) -> Result<()> {
        let mut scanned = AutomationOwners::default();
        for w in workspaces {
            let definitions = self.store(w).and_then(|store| store.lock()?.definitions());
            match definitions {
                Ok(definitions) => {
                    for a in definitions {
                        scanned.by_automation.insert(a.id, w.id.clone());
                    }
                }
                Err(_) => {
                    scanned.unreadable.insert(workspace_digest(&w.root));
                }
            }
        }
        *self.owners()? = scanned;
        Ok(())
    }
    /// Whether `automation_id` on `w`'s folder is `w`'s own: it defines it, or
    /// no other project is known to (a deleted automation's last events keep
    /// draining where they always did).
    fn owns(&self, w: &Workspace, defined: &HashSet<String>, automation_id: &str) -> Result<bool> {
        if defined.contains(automation_id) {
            return Ok(true);
        }
        Ok(self
            .owners()?
            .by_automation
            .get(automation_id)
            .is_none_or(|owner| owner == &w.id))
    }
    pub(crate) fn stage(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        a: &Automation,
        definition: &Value,
        manual: bool,
        now: i64,
    ) -> Result<AuthorityProjectionV1> {
        let intent = if manual { StageIntent::Manual } else { StageIntent::Synchronize };
        Ok(self.stage_with_intent(w, g, a, definition, intent, now)?.projection)
    }

    /// Publish the schedule boundary under the same workspace lock as the
    /// definition. A late beat cannot reconstruct the time of an edit or resume.
    pub(crate) fn stage_resume(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        before: &Automation,
        after: &Automation,
        now: i64,
    ) -> Result<()> {
        if after.enabled && after.trigger["type"] == "schedule" {
            if before.enabled && before.revision == after.revision {
                return Ok(());
            }
            let definition = capture_definition(after)?;
            // A replacement schedule, like a resume, starts strictly after save.
            // With the same schedule, keep any owed slot and let the next beat
            // apply the ordinary misfire policy to work due after the edit.
            let intent = if before.enabled && schedule_spec(&before.trigger)? == schedule_spec(&after.trigger)? {
                StageIntent::Synchronize
            } else {
                StageIntent::Resume
            };
            let projection = self.stage_with_intent(w, g, after, &definition, intent, now)?.projection;
            if before.enabled {
                return Ok(());
            }
            // A pause may follow a crashed claim, with no beat before resume.
            // Retire only an automatic claim that has not crossed dispatch.
            // Already running agents and explicit manual runs keep custody.
            if !is_mission_routine_id(&after.id) {
                if let Some(lease) = self.delivery.read()?.active.filter(|lease| {
                    lease.authority_id == projection.authority_id
                        && !matches!(lease.identity, DeliveryIdentityV1::Manual { .. })
                }) {
                    self.drain(w, g, now)?;
                    if g.runs()?.iter().any(|row| {
                        row["runId"] == lease.run_id
                            && row["nativeDelivery"]["deliveryId"] == lease.delivery_id
                            && row["admissionState"] == "pending"
                            && row.get("agentRunId").is_none()
                            && row["outcome"] == "running"
                    }) {
                        self.cancel_before_dispatch(w, g, &lease, now)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn stage_with_intent(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        a: &Automation,
        definition: &Value,
        intent: StageIntent<'_>,
        now: i64,
    ) -> Result<StagedProjection> {
        let manual = matches!(intent, StageIntent::Manual);
        if (a.enabled || manual)
            && a.kind != "thread_retention"
            && !is_mission_routine_id(&a.id)
            && !permission_valid(
                definition["harnessId"].as_str(),
                definition.get("nativePermission"),
            )
        {
            return Err(DomainError::new(
                400,
                "automation_native_permission_required",
            ));
        }
        let owned;
        let runs = if let StageIntent::Tick(history, _) = intent {
            history
        } else {
            owned = g.runs()?;
            &owned
        };
        if runs.iter().any(|r| {
            r["automationId"] == a.id
                && r["outcome"] == "running"
                && r["nativeAuthority"]["authorityId"].as_str().is_none()
        }) {
            return Err(DomainError::new(409, "legacy_reconciliation_required"));
        }
        let p = projection(a, w, definition, cooldown_until(a, runs)?, manual)?;
        self.owners()?.by_automation.insert(a.id.clone(), w.id.clone());
        if let StageIntent::Tick(_, Some(pass)) = intent {
            if pass.idle(&p, definition, now) {
                return Ok(StagedProjection { projection: p, idle: true });
            }
        }
        let snapshot = self.delivery.read()?;
        let rejected = if matches!(intent, StageIntent::Synchronize | StageIntent::Tick(..))
            && !is_mission_routine_id(&a.id)
        {
            retries::unverified(g, &snapshot, &p.authority_id, runs)?
        } else {
            Vec::new()
        };
        let mut refs = BTreeSet::new();
        for r in snapshot.authorities.values() {
            refs.insert(r.projection.definition_fingerprint.clone());
            for retry in &r.retry_sources {
                refs.insert(retry.definition_fingerprint.clone());
            }
        }
        refs.extend(snapshot.leases().map(|l| l.definition_fingerprint.clone()));
        for e in snapshot.projections {
            if let Some(l) = e.lease {
                refs.insert(l.definition_fingerprint);
            }
        }
        refs.insert(p.definition_fingerprint.clone());
        g.cache_definition(
            &self.delivery.identity(),
            p.authority_id.as_str(),
            &p.definition_fingerprint,
            definition,
            &refs,
        )?;
        self.mutate(|authority| {
            let changed = authority.upsert_authority(p.clone(), UpsertModeV1::Disabled, now)?;
            authority.set_legacy_running_run_ids(&p.authority_id, vec![])?;
            for source in &rejected {
                authority.discard_pending_retry(&p.authority_id, source)?;
            }
            if matches!(intent, StageIntent::Resume) {
                authority.disable_authority(&p.authority_id, &p.fingerprint, now)?;
            }
            let activation_required = changed
                || !authority
                    .state()
                    .authorities
                    .get(p.authority_id.as_str())
                    .is_some_and(|record| record.active);
            if p.enabled && activation_required {
                authority.activate_authority(&p.authority_id, p.fingerprint.clone(), &[], now)?;
            } else if !p.enabled {
                authority.disable_authority(&p.authority_id, &p.fingerprint, now)?;
            }
            Ok(())
        })?;
        Ok(StagedProjection { projection: p, idle: false })
    }
    pub(crate) fn manual(
        &self,
        c: &AdmittedContext,
        w: &Workspace,
        id: &str,
        source: Option<&str>,
        latest: bool,
        now: i64,
    ) -> Result<Value> {
        self.poll_and_maintain(c, now)?;
        let store = self.store(w)?;
        let g = store.lock()?;
        self.drain(w, &g, now)?;
        let a = g
            .definitions()?
            .into_iter()
            .find(|a| a.id == id)
            .ok_or_else(|| DomainError::new(404, "automation_not_found"))?;
        let mut definition = capture_definition(&a)?;
        let mut source_row = None;
        if let Some(source) = source {
            let row = g
                .runs()?
                .into_iter()
                .find(|r| r["automationId"] == id && r["runId"] == source)
                .ok_or_else(|| DomainError::new(404, "run_not_found"))?;
            if row["outcome"] == "running" {
                return Err(DomainError::new(409, "run_still_running"));
            }
            // Manual retry can arrive before the first tick has checked the
            // queue. A conflict is still a conflict during that interval.
            let evidence: Vec<Value> = g.read("native-success-evidence.json")?;
            if a.watch.is_some() || row["definition"].get("watchFile").is_some()
                || evidence.iter().filter(|r| r["runId"] == source).nth(1).is_some()
                || row["recoveryUnconfirmed"] == true
                || (row["outcome"] != "failed" && row["outcome"] != "canceled")
            {
                return Err(DomainError::new(409, "outcome_not_retryable"));
            }
            if !latest {
                definition = row
                    .get("definition")
                    .filter(|d| d.is_object())
                    .cloned()
                    .ok_or_else(|| DomainError::new(409, "captured_definition_unavailable"))?
            }
            source_row = Some(row);
        }
        let p = self.stage(w, &g, &a, &definition, true, now)?;
        let lease = self.mutate(|a| {
            // Automatic children still queue under the original root. A
            // manual retry of that child must atomically replace its pending
            // successor, while retaining the selected child as the parent.
            if let Some(row) = &source_row {
                if let Some(pending) = a.state().authorities.get(p.authority_id.as_str())
                    .and_then(|record| record.retry_sources.iter().find(|source| {
                        row["nativeRoot"]["rootOccurrenceId"] == source.root_occurrence_id
                            && row["retryOfRunId"] == source.source_run_id
                            && row["manualRetry"] != true
                            && row["attempt"].as_u64() == Some(u64::from(source.next_attempt) - 1)
                    })).cloned()
                {
                    a.discard_pending_retry(&p.authority_id, &pending)?;
                }
            }
            a.claim_manual(
                &p.authority_id,
                &p.fingerprint,
                &self.owner,
                source.map(str::to_owned),
                now,
            )
        })?;
        self.drain(w, &g, now)?;
        if let Some(row) = source_row {
            let mut run = g
                .runs()?
                .into_iter()
                .find(|r| r["runId"] == lease.run_id)
                .ok_or_else(|| DomainError::new(500, "automation_run_projection_missing"))?;
            run["attempt"] = json!(row["attempt"].as_u64().unwrap_or(1) + 1);
            run["rootRunId"] = row
                .get("rootRunId")
                .cloned()
                .unwrap_or(row["runId"].clone());
            run["retryOfRunId"] = row["runId"].clone();
            run["manualRetry"] = json!(true);
            run["triggerFired"] = json!("retry");
            g.upsert_run(run)?;
        }
        self.start_lease(c, w, &g, &lease, now)
    }
    fn start_lease(
        &self,
        c: &AdmittedContext,
        w: &Workspace,
        g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1,
        now: i64,
    ) -> Result<Value> {
        let mut run = g
            .runs()?
            .into_iter()
            .find(|r| r["runId"] == lease.run_id)
            .ok_or_else(|| DomainError::new(500, "automation_run_projection_missing"))?;
        // A successful source whose response was lost must never execute again.
        let proof: Vec<Value> = g.read("native-success-evidence.json")?;
        if let DeliveryIdentityV1::Retry { source_run_id, .. } = &lease.identity {
            if let Some(source) = proof
                .iter()
                .find(|p| p["runId"] == *source_run_id && settled(p["outcome"].as_str()))
            {
                run["outcome"] = source["outcome"].clone();
                run["summary"] = source.get("summary").cloned().unwrap_or(Value::Null);
                run["deliveryResolution"] = json!(if source["outcome"] == "waiting_review" {
                    "source_waiting_review"
                } else {
                    "source_succeeded"
                });
                run["finishedAt"] = json!(iso(now)?);
                g.upsert_run(run.clone())?;
                let outcome: CompletionOutcomeV1 =
                    serde_json::from_value(source["outcome"].clone())?;
                self.mutate(|a| {
                    a.complete(
                        &lease.authority_id,
                        &lease.claim_id,
                        &lease.lease_owner_id,
                        outcome,
                        now,
                    )
                })?;
                self.drain(w, g, now)?;
                return Ok(
                    json!({"ok":true,"runId":lease.run_id,"conversationId":source.get("conversationId").unwrap_or(&Value::Null),"attempt":run["attempt"]}),
                );
            }
        }
        if run["definition"].get("watchFile").is_some()
            || (lease.kind == DeliveryKindV1::Retry
                && g.definitions()?.iter().any(|a| a.watch.is_some() && run["automationId"] == a.id))
        {
            return self.check_change(w, g, lease, run, now);
        }
        self.dispatch_agent(c, w, g, lease, run)
    }
    fn dispatch_agent(
        &self, c: &AdmittedContext, w: &Workspace, g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1, mut run: Value,
    ) -> Result<Value> {
        let mission = is_mission_routine_id(run["automationId"].as_str().unwrap_or_default());
        if mission {
            // Write before host preparation: a crash before the first native
            // payload exists must still leave a visible, recoverable delivery.
            run["admissionState"] = json!("pending");
            g.upsert_run(run.clone())?;
        }
        // Consume the pre-dispatch proof under the cross-process workspace
        // lock, BEFORE the first possible effect. An error or lost ack from
        // start is ambiguous and must never restore this permission.
        if !mission && run["admissionState"] == "pending" {
            if let Some(fields) = run.as_object_mut() {
                fields.remove("admissionState");
            }
            g.upsert_run(run.clone())?;
        }
        let accepted = self.agent.start(&ExecutionRequest {
            context: c.clone(),
            workspace: w.clone(),
            lease: lease.clone(),
            definition: run["definition"].clone(),
            run: run.clone(),
        })?;
        if accepted.agent_run_id.trim().is_empty() {
            return Err(DomainError::new(
                503,
                "native_agent_execution_receipt_invalid",
            ));
        }
        run["agentRunId"] = json!(accepted.agent_run_id);
        if let Some(id) = &accepted.conversation_id {
            run["conversationId"] = json!(id)
        }
        apply_execution_metadata(&mut run, &accepted.run_metadata)?;
        if mission {
            if let Some(model) = self.agent.mission_selected_model(w, lease)? {
                run["definition"]["modelId"] = json!(model);
            }
            let pending = self.agent.pending_admission(c, w, lease)?.is_some();
            run["admissionState"] = json!(if pending { "pending" } else { "admitted" });
        }
        g.upsert_run(run.clone())?;
        self.accepted
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
            .insert(lease.run_id.clone());
        Ok(
            json!({"ok":true,"runId":lease.run_id,"conversationId":accepted.conversation_id,"attempt":run["attempt"]}),
        )
    }
    pub(crate) fn cancel(
        &self,
        c: &AdmittedContext,
        w: &Workspace,
        id: &str,
        run_id: &str,
        now: i64,
    ) -> Result<Value> {
        let store = self.store(w)?;
        let g = store.lock()?;
        self.drain(w, &g, now)?;
        let runs = g.runs()?;
        let mut run = match runs
            .iter()
            .find(|r| r["automationId"] == id && r["runId"] == run_id)
        {
            Some(row) if row["outcome"] == "running" => row.clone(),
            _ if changes::stop_pending(&g, w, id, run_id)? => {
                return Ok(json!({"ok":true,"runId":run_id}));
            }
            Some(_) => return Err(DomainError::new(409, "run_already_finished")),
            None => return Err(DomainError::new(
                409,
                if runs
                    .iter()
                    .any(|r| r["automationId"] == id && r["outcome"] == "running")
                {
                    "stale_run_id"
                } else {
                    "run_not_running"
                },
            )),
        };
        let authority = format!("adv1:{}:{id}", workspace_digest(&w.root));
        let state = self.delivery.read()?;
        let active = state
            .leases()
            .find(|lease| lease.run_id == run_id && lease.authority_id.as_str() == authority)
            .ok_or_else(|| DomainError::new(409, "run_not_running"))?;
        let already = run.get("cancelRequestedAt").is_some();
        if !already {
            run["cancelRequestedAt"] = json!(iso(now)?);
            g.upsert_run(run.clone())?;
        }
        // A durable request is retried until the native owner accepts it. A
        // request alone never changes the outcome to canceled.
        self.deliver_pending_cancel(c, w, &run, active)?;
        Ok(json!({"ok":true,"runId":run_id,"alreadyRequested":already}))
    }
    fn deliver_pending_cancel(
        &self,
        c: &AdmittedContext,
        w: &Workspace,
        run: &Value,
        lease: &DeliveryLeaseV1,
    ) -> Result<()> {
        if run["outcome"] != "running"
            || run["cancelRequestedAt"]
                .as_str()
                .is_none_or(|value| value.is_empty())
        {
            return Ok(());
        }
        if run["runId"] != lease.run_id
            || run["automationId"].as_str() != lease.authority_id.as_str().rsplit(':').next()
            || run["nativeAuthority"]["authorityId"] != lease.authority_id.as_str()
            || run["nativeDelivery"]["deliveryId"] != lease.delivery_id
        {
            return Err(DomainError::new(
                503,
                "native_agent_cancel_identity_mismatch",
            ));
        }
        let key = (
            lease.authority_id.as_str().to_owned(),
            lease.delivery_id.clone(),
            lease.run_id.clone(),
        );
        if self
            .cancel_accepted
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
            .contains(&key)
        {
            return Ok(());
        }
        self.agent.cancel(c, w, run)?;
        self.cancel_accepted
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
            .insert(key);
        Ok(())
    }
    fn pending_mission_admission(&self, c: &AdmittedContext, w: &Workspace, lease: &DeliveryLeaseV1) -> Result<Option<String>> {
        if is_mission_routine_id(lease.authority_id.as_str().rsplit(':').next().unwrap_or_default()) {
            self.agent.pending_admission(c, w, lease)
        } else {
            Ok(None)
        }
    }
    fn recover_before_dispatch(
        &self,
        c: &AdmittedContext,
        w: &Workspace,
        g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1,
        evidence: &[Value],
        now: i64,
    ) -> Result<Option<usize>> {
        if matches!(lease.identity, DeliveryIdentityV1::Manual { .. }) {
            return Ok(None);
        }
        let slot = lease.identity.scheduled_for_ms();
        let id = lease.authority_id.as_str().rsplit(':').next().unwrap_or_default();
        if is_mission_routine_id(id) {
            return Ok(None);
        }
        let Some(mut row) = g.runs()?.into_iter().find(|r| r["runId"] == lease.run_id
            && r["admissionState"] == "pending") else {
            return Ok(None);
        };
        if row["nativeAuthority"]["authorityId"] != lease.authority_id.as_str()
            || row["nativeDelivery"]["deliveryId"] != lease.delivery_id
            || row["automationId"] != id
            || row["nativeRoot"]["rootOccurrenceId"] != lease.root_occurrence_id
            || row["attempt"] != lease.identity.attempt()
            || row["scheduledFor"].as_str() != slot.map(iso).transpose()?.as_deref()
            || row.get("agentRunId").is_some()
            || row["outcome"] != "running"
        {
            return Err(DomainError::new(503, "native_agent_execution_identity_mismatch"));
        }
        let proof = format!("before-dispatch:{}", lease.delivery_id);
        let definition = g.definitions()?.into_iter().find(|a| a.id == id);
        let eligible = match definition {
            Some(a) if a.enabled && slot.is_some() => capture_definition(&a)? == row["definition"],
            Some(a) if a.enabled => {
                // A retry follows the frozen source, including across edits.
                retries::recoverable(lease, evidence, now)
                    && (a.kind == "thread_retention"
                        || permission_valid(a.harness_id.as_deref(), a.native_permission.as_ref()))
                    && g.cached_definition(
                        &self.delivery.identity(),
                        lease.authority_id.as_str(),
                        &lease.definition_fingerprint,
                    )? == row["definition"]
            }
            _ => false,
        };
        if !eligible || row.get("cancelRequestedAt").is_some() || slot.is_some_and(|at| missed(&row, at, now))
            || self.no_longer_wanted(w, g, lease, &row)?
        {
            // The terminal projection also clears the marker on recovery if
            // this process stops between the transaction and drain.
            self.cancel_before_dispatch(w, g, lease, now)?;
            return Ok(Some(1));
        }
        let renewed = self.mutate(|a| a.renew_unadmitted_claim(
            &lease.authority_id, &lease.claim_id, &lease.lease_owner_id, &proof, now,
        ))?;
        if slot.is_some() {
            row["triggerFired"] = json!("catch_up");
            g.upsert_run(row)?;
        }
        self.start_lease(c, w, g, &renewed, now)?;
        Ok(Some(0))
    }

    pub fn poll(&self, c: &AdmittedContext, now: i64) -> Result<usize> {
        // The short lease heartbeat has no owner to find in a brand new
        // delivery store. Advance the clock under the same lock as the check.
        // Full beats and manual starts still scan and prune even here.
        if self.mutate(|a| {
            let state = a.state();
            if state.leases().next().is_some() || !state.projections.is_empty() || !state.authorities.is_empty() {
                return Ok(false);
            }
            a.reconcile_observed(None, now)?;
            Ok(true)
        })? {
            return Ok(0);
        }
        let (completed, _, unreadable) = self.maintain_for_tick(c, now)?;
        unreadable.map_or(Ok(completed), Err)
    }

    /// Before the owner's own start in one project: what cannot be read in
    /// another one is that one's, and the next beat reports it.
    fn poll_and_maintain(&self, c: &AdmittedContext, now: i64) -> Result<usize> {
        self.maintain_for_tick(c, now).map(|(completed, ..)| completed)
    }

    // The survey can rule out work only for this tick. Any definition,
    // authority or pending delivery requires the ordinary fresh enumeration.
    // The last answer is the first project whose own files refused: it is
    // passed over, the others go on.
    fn maintain_for_tick(&self, c: &AdmittedContext, now: i64) -> Result<(usize, Option<usize>, Option<DomainError>)> {
        let workspaces = self.projects.enumerate(c)?;
        self.scan_owners(&workspaces)?;
        let kept = self.give_answers(c, &workspaces, now)?;
        let mut completed = self.maintain_parked(c, &workspaces, &kept, now)?;
        let mut absent = None;
        if let Some(lease) = self.delivery.read()?.active {
            let automation_id = lease.authority_id.as_str().rsplit(':').next().unwrap_or_default();
            if let Some(w) = self.workspace_of(&workspaces, &lease)? {
                let store = self.store(w)?;
                let g = store.lock()?;
                self.drain(w, &g, now)?;
                let durable: Vec<Value> = g.read("native-success-evidence.json")?;
                if self.settle_receipt(&g, &durable, &lease, now)? {
                    completed += 1;
                } else if let Some(count) = self.recover_before_dispatch(c, w, &g, &lease, &durable, now)? {
                    completed += count;
                } else if let Some(proof) = self.pending_mission_admission(c, w, &lease)? {
                    // The exact never-admitted proof recovers expired custody;
                    // only then may Stop settle or the SAME admission retry.
                    let renewed = self.mutate(|authority| authority.renew_unadmitted_claim(
                        &lease.authority_id, &lease.claim_id, &lease.lease_owner_id, &proof, now))?;
                    let mut row = g.runs()?.into_iter().find(|r| r["runId"] == lease.run_id)
                        .ok_or_else(|| DomainError::new(503, "automation_run_projection_missing"))?;
                    row["admissionState"] = json!("pending");
                    if matches!(lease.identity, DeliveryIdentityV1::Schedule { .. }) {
                        row["triggerFired"] = json!("catch_up");
                    }
                    g.upsert_run(row.clone())?;
                    if row.get("cancelRequestedAt").is_some() || self.no_longer_wanted(w, &g, &lease, &row)? {
                        let terminal = ExecutionTerminal {
                            run_id: lease.run_id.clone(), delivery_id: lease.delivery_id.clone(),
                            outcome: CompletionOutcomeV1::Canceled, effect_proof_id: proof,
                            selected_model_id: row["definition"]["modelId"].as_str().unwrap_or_default().into(),
                            run_metadata: Default::default(), summary: None, findings: vec![],
                            changed_paths: vec![], pending_diff_approval_id: None,
                        };
                        self.finish_verified(w, &g, &renewed, &terminal, now, None)?;
                        completed += 1;
                    } else {
                        self.start_lease(c, w, &g, &renewed, now)?;
                    }
                } else {
                    let observation = self.agent.observe(c, w, &lease)?;
                    let mut running_row = None;
                    let cancel_result = if matches!(
                        &observation,
                        ExecutionObservation::Running { .. } | ExecutionObservation::Unknown
                    ) {
                        let row = g
                            .runs()?
                            .into_iter()
                            .find(|row| row["runId"] == lease.run_id)
                            .ok_or_else(|| {
                                DomainError::new(503, "automation_run_projection_missing")
                            })?;
                        let result = self.deliver_pending_cancel(c, w, &row, &lease);
                        running_row = Some(row);
                        result
                    } else {
                        Ok(())
                    };
                    match observation {
                        ExecutionObservation::Terminal(terminal) => {
                            self.finish(w, &g, &lease, &terminal, now)?;
                            completed += 1;
                        }
                        ExecutionObservation::Running {
                            agent_run_id,
                            conversation_id,
                        } => {
                            let waits = self.agent.waits_outside(c, w, &lease)?;
                            if now > lease.lease_expires_at_ms && !waits {
                                cancel_result?;
                                return Err(DomainError::new(
                                    409,
                                    "native_agent_running_after_lease_expiry",
                                ));
                            }
                            if agent_run_id.trim().is_empty() {
                                return Err(DomainError::new(
                                    503,
                                    "native_agent_execution_receipt_invalid",
                                ));
                            }
                            let mut row = running_row.ok_or_else(|| {
                                DomainError::new(503, "automation_run_projection_missing")
                            })?;
                            if row.get("agentRunId").is_some_and(|id| id != &agent_run_id) {
                                return Err(DomainError::new(
                                    503,
                                    "native_agent_execution_identity_mismatch",
                                ));
                            }
                            let mut changed = row["agentRunId"] != agent_run_id
                                || conversation_id.as_ref().is_some_and(|id| row["conversationId"] != *id);
                            row["agentRunId"] = json!(agent_run_id);
                            if let Some(id) = conversation_id {
                                row["conversationId"] = json!(id)
                            }
                            if is_mission_routine_id(automation_id) {
                                if let Some(model) = self.agent.mission_selected_model(w, &lease)? {
                                    changed |= row["definition"]["modelId"] != model;
                                    row["definition"]["modelId"] = json!(model);
                                }
                                changed |= row["admissionState"] != "admitted";
                                row["admissionState"] = json!("admitted");
                            }
                            if changed {
                                g.upsert_run(row)?;
                            }
                            // The others need not wait for the owner's answer to this one. Asked
                            // again under the lock an answer takes, so none is overlooked.
                            if !waits || !self.mutate(|a| Ok(self.agent.waits_outside(c, w, &lease).unwrap_or(false) && a.park(&lease, now)?))? {
                                self.mutate(|a| {
                                    a.heartbeat(&lease.authority_id, &lease.claim_id, &lease.lease_owner_id, now)
                                })?;
                            }
                            cancel_result?;
                        }
                        ExecutionObservation::Absent { proof_id } => {
                            if proof_id.trim().is_empty() {
                                return Err(DomainError::new(
                                    503,
                                    "native_agent_absence_proof_invalid",
                                ));
                            }
                            self.accepted
                                .lock()
                                .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
                                .remove(&lease.run_id);
                            absent = Some(lease);
                        }
                        ExecutionObservation::Unknown => {
                            if now > lease.lease_expires_at_ms {
                                cancel_result?;
                                return Err(DomainError::new(
                                    503,
                                    "native_agent_execution_reconciliation_required",
                                ));
                            }
                            if self
                                .accepted
                                .lock()
                                .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
                                .contains(&lease.run_id)
                            {
                                self.mutate(|a| {
                                    a.heartbeat(
                                        &lease.authority_id,
                                        &lease.claim_id,
                                        &lease.lease_owner_id,
                                        now,
                                    )
                                })?;
                            }
                            cancel_result?;
                        }
                    }
                }
            } else if now > lease.lease_expires_at_ms {
                // No registered project names the lease's folder any more
                // (deleted while the delivery was starting). Refusing here on
                // every beat kept the one global lease forever. Only a proof
                // that no execution survives lets the expiry below end it.
                match self.agent.observe_unregistered(c, &lease)? {
                    ExecutionObservation::Absent { proof_id } if !proof_id.trim().is_empty() => {
                        self.accepted
                            .lock()
                            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
                            .remove(&lease.run_id);
                        absent = Some(lease);
                    }
                    _ => {
                        return Err(DomainError::new(
                            503,
                            "automation_active_workspace_reconciliation_required",
                        ))
                    }
                }
            }
        }
        self.mutate(|a| a.reconcile_observed(absent.as_ref(), now))?;
        // What ended in this beat may be what an answer waited for.
        self.give_answers(c, &workspaces, now)?;
        let mut empty = !workspaces.is_empty();
        let mut unreadable = None;
        for w in &workspaces {
            // Never short-circuit the remaining stores or their evidence pruning.
            match self.store(w).and_then(|store| self.drain_and_check_empty(w, &store.lock()?, now)) {
                Ok(nothing) => empty &= nothing,
                Err(error) => {
                    empty = false;
                    unreadable.get_or_insert(error);
                }
            }
        }
        Ok((completed, empty.then_some(workspaces.len()), unreadable))
    }
    fn finish(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1,
        t: &ExecutionTerminal,
        now: i64,
    ) -> Result<()> {
        let selected = self.agent.mission_selected_model(w, lease)?;
        self.finish_verified(w, g, lease, t, now, selected.as_deref())
    }
    fn finish_verified(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1,
        t: &ExecutionTerminal,
        now: i64,
        selected: Option<&str>,
    ) -> Result<()> {
        let mut row = g
            .runs()?
            .into_iter()
            .find(|r| r["runId"] == lease.run_id)
            .ok_or_else(|| DomainError::new(500, "automation_run_projection_missing"))?;
        if t.run_id != lease.run_id
            || t.delivery_id != lease.delivery_id
            || !valid_effect_proof(&row, lease, &t.effect_proof_id)
            || selected.or(row["definition"]["modelId"].as_str()) != Some(t.selected_model_id.as_str())
        {
            return Err(DomainError::new(503, "native_agent_effect_proof_invalid"));
        }
        row["outcome"] = serde_json::to_value(&t.outcome)?;
        if let Some(model) = selected { row["definition"]["modelId"] = json!(model); }
        if let Some(object) = row.as_object_mut() { object.remove("admissionState"); }
        row["finishedAt"] = json!(iso(now)?);
        apply_execution_metadata(&mut row, &t.run_metadata)?;
        row["effectProofId"] = json!(t.effect_proof_id);
        row["findings"] = json!(t.findings);
        row["changedPaths"] = json!(t.changed_paths);
        if let Some(s) = &t.summary {
            row["summary"] = json!(s)
        }
        if let Some(id) = &t.pending_diff_approval_id {
            row["pendingDiffApprovalId"] = json!(id)
        }
        if t.outcome == CompletionOutcomeV1::Canceled {
            row["canceledAt"] = json!(iso(now)?)
        }
        if matches!(t.outcome, CompletionOutcomeV1::Success | CompletionOutcomeV1::NoFindings)
            && row.get("changeCheck").is_none()
            && row.get("cancelRequestedAt").is_none()
            && row["definition"]["stopCondition"].is_string()
            && row["definition"]["trigger"]["type"] == "schedule"
            && g.definitions()?.iter().any(|definition| owns_stop_decision(definition, &row))
        {
            row["stopDecision"] = model_stop_decision(t.summary.as_deref());
        }
        // The independent durable witness is written and read back before the
        // authority can complete or a bounded UI history can forget the run.
        let mut evidence: Vec<Value> = g.read("native-success-evidence.json")?;
        evidence.retain(|r| r["runId"] != lease.run_id);
        if evidence.len() >= 1538 {
            return Err(DomainError::new(
                503,
                "codevalanche_desktop_automation_success_evidence_capacity_exhausted",
            ));
        }
        evidence.push(row.clone());
        g.write("native-success-evidence.json", &evidence)?;
        let suppress_retry = retries::suppress_automatic_retry(&row);
        if !apply_model_stop(g, &row, now)? {
            g.upsert_run(row)?;
        }
        self.mutate(|a| a.on_lease(lease, |a| a.complete_observed(
            lease, &t.effect_proof_id, t.outcome.clone(), suppress_retry, now,
        )))?;
        self.accepted
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
            .remove(&lease.run_id);
        self.drain(w, g, now)
    }
    pub fn tick(&self, c: &AdmittedContext, now: i64) -> Result<Value> {
        let _gate = match self.tick_gate.try_lock() {
            Ok(gate) => gate,
            Err(std::sync::TryLockError::WouldBlock) => {
                return Ok(
                    json!({"ok":true,"tickAt":iso(now)?,"workspacesScanned":0,"automationsConsidered":0,"fired":[],"skipped":[],"retried":[],"interruptedReconciled":0,"runningCount":self.delivery.read()?.leases().count(),"alreadyTicking":true}),
                )
            }
            Err(_) => return Err(DomainError::new(500, "automation_state_poisoned")),
        };
        let (interrupted, empty_survey, mut unreadable) = self.maintain_for_tick(c, now)?;
        let workspaces = if empty_survey.is_some() { Vec::new() } else { self.projects.enumerate(c)? };
        let mut fired = vec![];
        let mut skipped = vec![];
        let mut retried = vec![];
        let mut considered = 0;
        let mut errors = vec![];
        for w in &workspaces {
            let opened = self.store(w).and_then(|store| {
                let g = store.lock()?;
                let definitions = g.definitions()?;
                Ok((g, definitions))
            });
            let (g, definitions) = match opened {
                Ok(opened) => opened,
                Err(error) => {
                    unreadable.get_or_insert(error);
                    continue;
                }
            };
            // The workspace lock spans this pass. Reuse its bounded history
            // until a claim or projection can change the set of runs.
            let pass = idle::IdleSnapshot::load(&self.delivery, &g, &definitions, now);
            let mut history: Option<Vec<Value>> = None;
            considered += definitions.len();
            for mut a in self.without_held(w, definitions) {
                if !permission_valid(a.harness_id.as_deref(), a.native_permission.as_ref())
                    && a.kind != "thread_retention"
                    && !is_mission_routine_id(&a.id)
                {
                    a.enabled = false;
                }
                let result: Result<()> = (|| {
                    let definition = capture_definition(&a)?;
                    let runs = match &history {
                        Some(runs) => runs,
                        None => history.insert(g.runs()?),
                    };
                    let StagedProjection { projection: p, idle } = self.stage_with_intent(
                        w, &g, &a, &definition, StageIntent::Tick(runs, pass.as_ref()), now,
                    )?;
                    if idle || !a.enabled {
                        return Ok(());
                    }
                    match self.mutate(|authority| {
                        if is_mission_routine_id(&a.id) {
                            authority.claim_due_with_catch_up_context(&p.authority_id, &p.fingerprint, &self.owner, now)
                        } else {
                            authority.claim_due(&p.authority_id, &p.fingerprint, &self.owner, now)
                        }
                    })? {
                        AuthorityDecisionV1::Leased(lease) => {
                            history = None;
                            self.drain(w, &g, now)?;
                            let result = self.start_lease(c, w, &g, &lease, now)?;
                            if lease.kind == DeliveryKindV1::Retry {
                                let source = match &lease.identity {
                                    DeliveryIdentityV1::Retry { source_run_id, .. } => {
                                        source_run_id.as_str()
                                    }
                                    _ => {
                                        return Err(DomainError::new(
                                            503,
                                            "automation_retry_identity_invalid",
                                        ))
                                    }
                                };
                                retried.push(json!({"automationId":a.id,"workspaceRoot":w.root,"runId":result["runId"],"retryOfRunId":source,"attempt":lease.identity.attempt()}));
                            } else {
                                fired.push(json!({"automationId":a.id,"workspaceRoot":w.root,"runId":result["runId"],"scheduledFor":iso(lease.identity.scheduled_for_ms().unwrap_or(lease.claimed_at_ms))?}));
                            }
                        }
                        AuthorityDecisionV1::Skipped(note) => {
                            history = None;
                            skipped.push(json!({"automationId":a.id,"workspaceRoot":w.root,"scheduledFor":iso(note.scheduled_for_ms)?,"skipReason":note.skip_reason}));
                            self.drain(w, &g, now)?;
                        }
                        AuthorityDecisionV1::NoDue => {}
                    }
                    Ok(())
                })();
                if let Err(e) = result {
                    errors.push(json!({"automationId":a.id,"workspaceRoot":w.root,"code":e.code,"at":iso(now)?}));
                }
            }
            if let Err(error) = self.retire_missing(w, &g, now) {
                unreadable.get_or_insert(error);
            }
        }
        {
            let mut health = self
                .health
                .lock()
                .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?;
            health["schedulerAlive"] = json!(true);
            health["lastTickAt"] = json!(iso(now)?);
            health["lastTickFired"] = json!(fired.len());
            health["lastTickSkipped"] = json!(skipped.len());
            health["lastTickError"] = Value::Null;
            health["automationErrors"] = json!(errors);
        }
        // Every readable project had its turn; the beat still reports the other.
        if let Some(error) = unreadable {
            return Err(error);
        }
        Ok(
            json!({"ok":true,"tickAt":iso(now)?,"workspacesScanned":empty_survey.unwrap_or(workspaces.len()),"automationsConsidered":considered,"fired":fired,"skipped":skipped,"retried":retried,"interruptedReconciled":interrupted,"runningCount":self.delivery.read()?.leases().count(),"automationErrors":errors}),
        )
    }
    /// What a failed beat leaves in the scheduler health: its code and, for a
    /// clock step back, when the authority accepts work again (D-R11-1).
    pub fn record_tick_error(&self, error: &DomainError, now: i64) {
        let mut row = json!({"code": error.code, "at": iso(now).unwrap_or_default()});
        if error.code == "clock_regressed" {
            if let Some(at) = self
                .delivery
                .read()
                .ok()
                .and_then(|state| iso(state.clock_high_water_ms).ok())
            {
                row["resumeAt"] = json!(at);
            }
        }
        if let Ok(mut health) = self.health.lock() {
            health["lastTickError"] = row;
        }
    }
    pub fn run_beat(&self, c: &AdmittedContext, now: i64) -> Result<Value> {
        let mut result = self.tick(c, now).inspect_err(|error| self.record_tick_error(error, now))?;
        let _ = self.beat.housekeeping(c);
        result["archive"] = self.beat.reconcile_archive(c, now)?;
        Ok(result)
    }
}
fn owns_stop_decision(definition: &Automation, row: &Value) -> bool {
    definition.enabled
        && definition.kind == "agent"
        && !is_mission_routine_id(&definition.id)
        && row["automationId"] == definition.id
        && row["definition"]["revision"].as_u64() == Some(definition.revision)
}

fn model_stop_decision(summary: Option<&str>) -> Value {
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(rename_all = "snake_case")]
    enum Decision {
        Continue,
        Stop,
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Reply {
        decision: Decision,
        reason: String,
    }

    let parse = || {
        let mut lines = summary?.trim_end().lines();
        let body = lines
            .next_back()?
            .strip_prefix(crate::model::STOP_DECISION_PREFIX)?;
        if body.len() > 4_096
            || lines.any(|line| line.starts_with(crate::model::STOP_DECISION_PREFIX))
        {
            return None;
        }
        let reply: Reply = serde_json::from_str(body).ok()?;
        let reason = reply.reason.trim();
        (!reason.is_empty()
            && reason.chars().count() <= 500
            && !reason.chars().any(char::is_control))
        .then(|| json!({"decision":reply.decision,"reason":reason}))
    };
    parse().unwrap_or_else(|| json!({"decision":"invalid"}))
}

fn apply_model_stop(g: &WorkspaceGuard, row: &Value, now: i64) -> Result<bool> {
    if row["stopDecision"]["decision"] != "stop" {
        return Ok(false);
    }
    let previous = g.runs()?.into_iter().find(|run| run["runId"] == row["runId"]);
    // A cancel can have been accepted after the proof, before terminal history.
    if previous
        .as_ref()
        .is_some_and(|run| run.get("cancelRequestedAt").is_some())
    {
        return Ok(false);
    }
    let mut definitions = g.definitions()?;
    let Some(current) = definitions.iter_mut().find(|a| owns_stop_decision(a, row)) else {
        return Ok(false);
    };
    *current = patch_definition(current, &json!({"enabled":false}), now)?;
    // Once the schedule is durably disabled, Cancel must see a terminal run.
    if previous.as_ref().is_none_or(|run| run["outcome"] == "running") {
        g.upsert_run(row.clone())?;
    }
    g.write_definitions(&definitions)?;
    Ok(true)
}

fn apply_execution_metadata(
    row: &mut Value,
    metadata: &serde_json::Map<String, Value>,
) -> Result<()> {
    for (key, value) in metadata {
        let valid = match key.as_str() {
            "worktreePath" => value.as_str().is_some_and(|s| !s.is_empty()),
            "error" => value.as_str().is_some_and(|s| s.chars().count() <= 2000),
            "cancelEscalated" | "interruptedByRestart" => value.is_boolean(),
            "retentionUndoReceipt" => {
                value.is_object()
                    && value["expiresAt"]
                        .as_str()
                        .is_some_and(|s| millis(s).is_ok())
                    && value["archived"].as_array().is_some_and(|entries| {
                        entries.iter().all(|e| {
                            e["threadId"].as_str().is_some_and(|s| !s.is_empty())
                                && e["updatedAt"].as_str().is_some_and(|s| millis(s).is_ok())
                        })
                    })
            }
            "resolvedModelId" => value.as_str().is_some_and(|s| {
                !s.is_empty()
                    && s.trim() == s
                    && !s.chars().any(|c| c.is_whitespace() || c.is_control())
            }),
            "modelRouting" => value.is_object(),
            _ => false,
        };
        if !valid {
            return Err(DomainError::new(503, "native_agent_run_metadata_invalid"));
        }
        row[key] = value.clone();
    }
    if let Some(routing) = row.get("modelRouting") {
        let truth = row["resolvedModelId"]
            .as_str()
            .or(row["definition"]["modelId"].as_str())
            .unwrap_or_default();
        fn verify(value: &Value, truth: &str) -> bool {
            match value {
                Value::Object(object) => object.iter().all(|(key, value)| {
                    let own = match key.as_str() {
                        "fallbackChain" => value.as_array().is_some_and(|a| a.is_empty()),
                        "modelId" | "executedModelId" => value.as_str() == Some(truth),
                        _ => true,
                    };
                    own && verify(value, truth)
                }),
                Value::Array(values) => values.iter().all(|value| verify(value, truth)),
                _ => true,
            }
        }
        if !verify(routing, truth) {
            return Err(DomainError::new(503, "automation_model_routing_overclaim"));
        }
    }
    Ok(())
}

fn missed(row: &Value, slot: i64, now: i64) -> bool {
    row["definition"]["misfirePolicy"] == "skip"
        && now.saturating_sub(slot) > FRESH_SCHEDULE_WINDOW_MS
}

pub fn settled(outcome: Option<&str>) -> bool {
    matches!(outcome, Some("success" | "no_findings" | "waiting_review"))
}
pub fn cooldown_until(a: &Automation, runs: &[Value]) -> Result<Option<i64>> {
    if !a.cooldown.enabled {
        return Ok(None);
    }
    let own: Vec<_> = runs
        .iter()
        .filter(|r| {
            r["automationId"] == a.id && r["outcome"] != "running" && r["outcome"] != "skipped"
        })
        .collect();
    let failures: Vec<_> = own
        .iter()
        .take_while(|r| r["outcome"] == "failed" || r["outcome"] == "canceled")
        .collect();
    if failures.len() < a.cooldown.after_consecutive_failures as usize {
        return Ok(None);
    }
    let first = failures[0];
    Ok(Some(
        millis(
            first["finishedAt"]
                .as_str()
                .or(first["startedAt"].as_str())
                .unwrap_or_default(),
        )?
        .saturating_add(a.cooldown.cooldown_ms),
    ))
}
