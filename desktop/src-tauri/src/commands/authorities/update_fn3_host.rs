//! Admission and retained handoff use the same UpdateAuthority as helper launch.
use super::super::super::update_backend_operations::{
    ContainedSettlementRequest, OperationCommand, OperationOrigin, OperationPhase,
    OperationRequest, OperationScope,
};
use super::*;
use codevalanche_agent_runtime::{
    actors::parked::RetainedHandoffAuthority,
    runtime::{AdmissionGuard, AdmissionRequest, ExecutionFolderProof, NativeRunHost, RunReservation, RunScope, SendReservationError},
    AgentContext,
};
use sha2::{Digest, Sha256};

/// FN4 must supply its actual shared admission/deletion/queue reservation.
/// Node's former Promise-map lock is process-local and cannot serve native work.
pub trait NativeAdmissionOwner: Send + Sync {
    fn lock(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>>;
    fn assert_current(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()>;
    fn grant(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn NativeRunGrant>>;
    fn origin(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<String>;
}
/// Journal/projection/cleanup facts must come from native verified readers.
/// The host adds the exact private binding itself; request JSON cannot supply it.
pub struct NativeSettlementEvidence {
    pub terminal_sequence: u64,
    pub terminal_event_sha256: String,
    pub committed_head_mac: String,
    pub committed_event_count: u64,
    pub projection_message_sha256: String,
    pub cleanup_readback_sha256: String,
}
pub trait NativeRunEvidence: Send + Sync {
    fn verified_log_id(&self) -> AgentResult<String>;
    fn settlement(&self, binding: &Value) -> AgentResult<NativeSettlementEvidence>;
    /// Whether the run of this folder turn has its terminal event in the journal.
    fn turn_ended(&self, _turn_id: &str) -> bool {
        false
    }
}

fn execution_folder_digest(
    domain: &str,
    scope: &OperationScope,
    folder: &impl serde::Serialize,
) -> AgentResult<String> {
    let material = serde_json::to_vec(&(
        domain, &scope.tenant_id, &scope.user_id, &scope.workspace_id, &scope.conversation_id, folder,
    )).map_err(|_| missions::checkout_unavailable())?;
    Ok(format!("{:x}", Sha256::digest(material)))
}

pub struct DesktopRunHost {
    pub(super) authority: Arc<UpdateAuthorityImpl>,
    admission: Arc<dyn NativeAdmissionOwner>,
    evidence: Arc<dyn NativeRunEvidence>,
    pub(super) issued: Mutex<BTreeMap<String, Arc<DesktopRunReservation>>>,
}
impl DesktopRunHost {
    pub fn new(
        authority: Arc<UpdateAuthorityImpl>,
        admission: Arc<dyn NativeAdmissionOwner>,
        evidence: Arc<dyn NativeRunEvidence>,
    ) -> Self {
        Self {
            authority,
            admission,
            evidence,
            issued: Mutex::new(BTreeMap::new()),
        }
    }
    fn owned_reservation(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<Arc<DesktopRunReservation>> {
        self.check(ctx, scope)?;
        self
            .issued
            .lock()
            .map_err(|_| unavailable("fn3_reservation_registry_unavailable"))?
            .values()
            .find(|r| {
                r.inner.binding.run_id == run_id
                    && r.inner.scope.tenant_id == scope.tenant_id
                    && r.inner.scope.user_id == scope.actor_id
                    && r.inner.scope.workspace_id == scope.workspace_id
                    && r.inner.scope.conversation_id == scope.conversation_id
            })
            .cloned()
            .ok_or_else(|| unavailable("fn3_reservation_not_owned"))
    }
    pub(crate) fn snapshot_root(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) -> AgentResult<PathBuf> {
        Ok(self.owned_reservation(ctx, scope, run_id)?.inner.snapshot_root().to_owned())
    }
    pub fn close_write_safety(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<Value> {
        self.owned_reservation(ctx, scope, run_id)?.close_turn()
    }
    /// Returns a TurnRecord after verified physical closure, or None only when
    /// the exact captured retained Job is observed nonempty. Artifact owners
    /// keep their existing write-safety response schema; this is custody data.
    pub fn observe_retained_turn(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<Option<Value>> {
        let reservation = self.owned_reservation(ctx, scope, run_id)?;
        let writer = reservation.physical_writer()?;
        if !writer.inner.captured_process.load(Ordering::Acquire) {
            return Err(unavailable("fn3_retained_capture_unverified"));
        }
        if writer.inner.closure_confirmed.load(Ordering::Acquire) {
            return reservation.close_turn().map(Some);
        }
        let identity = writer
            .inner
            .process
            .lock()
            .map_err(|_| unavailable("fn3_process_unavailable"))?
            .ok_or_else(|| unavailable("fn3_retained_process_missing"))?;
        let b = &writer.inner.binding;
        let child = {
            let state = self
                .authority
                .activity
                .lock()
                .map_err(|_| unavailable("update_activity_unavailable"))?;
            state
                .backend
                .native_process_for_io(&NativeIoRequest {
                    generation: b.generation.clone(),
                    operation_id: b.operation_id.clone(),
                    permit_nonce: writer.inner.nonce.clone(),
                    process_identity: identity,
                    sequence: 0,
                    command: NativeIoCommand::Poll { wait_ms: 0 },
                    lane: NativeIoLane::Output,
                })
                .map_err(|_| unavailable("fn3_retained_scope_stale"))?
        };
        let pid = child
            .pid()
            .ok_or_else(|| unavailable("fn3_retained_process_missing"))?;
        match crate::contained_process::verify_named_containment_empty(
            identity,
            pid,
            Duration::ZERO,
        ) {
            Err(crate::contained_process::ContainmentVerificationError::Unconfirmed) => Ok(None),
            Ok(_) => Err(unavailable("fn3_retained_output_pending")),
            Err(_) => Err(unavailable("fn3_retained_containment_unavailable")),
        }
    }
    fn check(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        if ctx.projects.authorization.is_none()
            || ctx.projects.tenant_id != scope.tenant_id
            || ctx.projects.owner_id != scope.actor_id
            || scope.conversation_id.trim().is_empty()
            || dunce::canonicalize(&ctx.projects.profile_dir)?
                != dunce::canonicalize(&self.authority.config.user_data_path)?
        {
            return Err(unavailable("backend_admission_durable_context_required"));
        }
        let hint =
            codevalanche_projects::registry::read_manifest_raw(&ctx.projects, &scope.workspace_id)?;
        ctx.projects.authorize_workspace(&hint, "agent.run")?;
        let manifest = codevalanche_projects::registry::read_manifest_for_run(&ctx.projects, &scope.workspace_id)?;
        ctx.projects.authorize_workspace(&manifest, "agent.run")?;
        if dunce::canonicalize(ctx.projects.root(&manifest)?)?
            != dunce::canonicalize(&scope.workspace_root)?
        {
            return Err(unavailable("backend_admission_workspace_mismatch"));
        }
        self.admission.assert_current(ctx, scope)
    }
    pub(super) fn issued(&self, binding: &Value) -> AgentResult<Arc<DesktopRunReservation>> {
        self.issued
            .lock()
            .map_err(|_| unavailable("fn3_reservation_registry_unavailable"))?
            .get(binding["operationId"].as_str().unwrap_or(""))
            .filter(|r| r.inner.public_binding == *binding)
            .cloned()
            .ok_or_else(|| unavailable("fn3_reservation_not_owned"))
    }
}
impl DesktopRunHost {
    fn issue_run_reservation(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
        original_queue_binding: Option<&Value>,
        before_issue: &dyn Fn() -> AgentResult<()>,
        may_be_issued: &mut bool,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        self.check(ctx, &request.scope)?;
        let scope = &request.scope;
        let canonical_root = dunce::canonicalize(&scope.workspace_root)?;
        let project_root_identity = project_folder_identity(&scope.workspace_root)?;
        let origin: OperationOrigin =
            serde_json::from_value(json!(self.admission.origin(ctx, request)?))
                .map_err(|_| unavailable("backend_admission_origin_invalid"))?;
        let grant = self.admission.grant(ctx, request)?;
        grant.assert_current()?;
        let journal_log_id = self.evidence.verified_log_id()?;
        if journal_log_id.is_empty() {
            return Err(unavailable("backend_admission_journal_unverified"));
        }
        let generation = self
            .authority
            .activity
            .lock()
            .map_err(|_| unavailable("update_activity_unavailable"))?
            .backend
            .generation
            .clone()
            .ok_or_else(|| unavailable("backend_lifecycle_not_ready"))?;
        let identity = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&json!([
                    "native-run-reservation/v1",
                    generation,
                    journal_log_id,
                    scope.tenant_id,
                    scope.actor_id,
                    scope.workspace_id,
                    scope.conversation_id,
                    origin,
                    request.admission_request_id
                ]))
                .map_err(|_| unavailable("fn3_identity_invalid"))?
            )
        );
        let operation_id = format!("op_{identity}");
        let run_id = request
            .requested_run_id
            .clone()
            .unwrap_or_else(|| format!("run_{identity}"));
        let execution_folder = missions::recorded_execution_folder(scope)?;
        let native_scope = OperationScope {
            tenant_id: scope.tenant_id.clone(),
            user_id: scope.actor_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            conversation_id: scope.conversation_id.clone(),
            origin,
            admission_request_id: request.admission_request_id.clone(),
            request_sha256: request.request_sha256.clone(),
        };
        let binding = json!({"generation":generation,"operationId":operation_id,"runId":run_id,"journalLogId":journal_log_id,"tenantId":scope.tenant_id,"userId":scope.actor_id,"workspaceId":scope.workspace_id,"conversationId":scope.conversation_id,"origin":origin,"admissionRequestId":request.admission_request_id,"requestSha256":request.request_sha256});
        let (journal_binding, issued_key) = match original_queue_binding {
            Some(original) => {
                let mut expected = binding.clone();
                expected["generation"] = original["generation"].clone();
                expected["operationId"] = original["operationId"].clone();
                if original["origin"] != "queue" || original["generation"] == binding["generation"]
                    || !original["generation"].is_string() || request.requested_run_id.as_deref() != Some(run_id.as_str())
                    || *original != expected
                {
                    return Err(unavailable("fn3_reservation_scope_mismatch"));
                }
                let original_operation = original["operationId"].as_str()
                    .filter(|id| !id.is_empty()).ok_or_else(|| unavailable("fn3_identity_invalid"))?;
                // Journal and settlement still use the original admission. Writer
                // custody and the permit are installed under this process's generation.
                (original.clone(), original_operation.to_owned())
            }
            None => (binding, operation_id.clone()),
        };
        // Registry lock serializes exact replays; backend rejects a different body
        // under the stable operation before a second reservation is installed.
        let mut issued = self
            .issued
            .lock()
            .map_err(|_| unavailable("fn3_reservation_registry_unavailable"))?;
        // Everything above is native preflight. Only ReserveRun may insert a
        // reservation. A replay conflict or a rejected readback after insertion
        // leaves the outcome unknown to the caller.
        before_issue()?;
        *may_be_issued = true;
        let response = self.authority.apply_backend_operation(&OperationRequest {
            protocol_version: 1,
            generation: generation.clone(),
            operation_id: operation_id.clone(),
            sequence: 0,
            command: OperationCommand::ReserveRun {
                scope: native_scope.clone(),
                run_id: run_id.clone(),
                journal_log_id: journal_log_id.clone(),
            },
        });
        if matches!(response["error"].as_str(), Some("update_restart_quiescing" | "backend_operation_capacity"
            | "backend_operation_scope_invalid" | "backend_operation_run_binding_invalid")) {
            // These ReserveRun refusals occur only before the backend inserts its record.
            *may_be_issued = false;
        }
        let reply = checked(response)?;
        if let Some(previous) = issued.get(&issued_key) {
            if previous.inner.public_binding != journal_binding
                || previous.inner.binding.generation != generation
                || previous.inner.binding.operation_id != operation_id
                || previous.inner.project_root_identity != project_root_identity
                || previous.inner.execution_folder() != execution_folder.as_ref()
            {
                return Err(unavailable("backend_admission_replay_conflict"));
            }
            return Ok(previous.clone());
        }
        if reply["phase"] != "admitted" {
            return Err(unavailable("backend_admission_unknown"));
        }
        let nonce = reply["permitNonce"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| unavailable("backend_admission_unknown"))?
            .to_owned();
        let wake = crate::native_composition::missions::is_wake_run(&run_id, &scope.workspace_id, &scope.conversation_id);
        if !wake && original_queue_binding.is_none() {
            grant.on_reserved(request, &run_id);
            crate::real_browser::bind_owner(&scope.workspace_id, &scope.conversation_id, &run_id, ctx);
        }
        let reservation = Arc::new(DesktopRunReservation {
            inner: Arc::new(Reservation {
                authority: self.authority.clone(),
                binding: CustodyBinding {
                    generation,
                    operation_id: operation_id.clone(),
                    run_id: run_id.clone(),
                    request_sha256: request.request_sha256.clone(),
                },
                nonce,
                root: scope.workspace_root.clone(),
                snapshot_root: canonical_root.clone(),
                canonical_root,
                project_root_identity,
                execution_folder: execution_folder.map_or_else(OnceLock::new, |folder| OnceLock::from(Some(folder))),
                turn_id: codevalanche_agent_runtime::workspace::turns::turn_id(&run_id),
                custody: Mutex::new(None),
                process: Mutex::new(None),
                grant,
                phase_sequence: Mutex::new(0),
                public_binding: journal_binding,
                scope: native_scope,
                journal_log_id,
                evidence: self.evidence.clone(),
                foreground_stopped: AtomicBool::new(false),
                settlement: Mutex::new(None),
                activity_held: AtomicUsize::new(0),
                captured_process: AtomicBool::new(false),
                closure_confirmed: AtomicBool::new(false),
                never_started: AtomicBool::new(false),
                writers: Mutex::new(Vec::new()),
                turnless: AtomicBool::new(wake),
                wake,
            }),
        });
        issued.insert(issued_key, reservation.clone());
        Ok(reservation)
    }
}
impl NativeRunHost for DesktopRunHost {
    fn lock_admission(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        struct Guard {
            _native: WorkspaceGateGuard,
            _owner: Box<dyn AdmissionGuard>,
        }
        impl AdmissionGuard for Guard {}
        let native = NativeWorkspaceGate::shared().admission_for(&scope.workspace_root, &scope.workspace_id)?;
        let guard = self.admission.lock(ctx, scope)?;
        self.check(ctx, scope)?;
        if self
            .authority
            .activity
            .lock()
            .map_err(|_| unavailable("update_activity_unavailable"))?
            .quiescing
        {
            return Err(unavailable("update_restart_quiescing"));
        }
        Ok(Box::new(Guard {
            _native: native,
            _owner: guard,
        }))
    }
    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        self.issue_run_reservation(ctx, request, None, &|| Ok(()), &mut false)
    }
    fn reserve_send(&self, ctx: &AgentContext, request: &AdmissionRequest, before_issue: &dyn Fn() -> AgentResult<()>)
        -> Result<Arc<dyn RunReservation>, SendReservationError> {
        let mut may_be_issued = false;
        self.issue_run_reservation(ctx, request, None, before_issue, &mut may_be_issued).map_err(|error| {
            if may_be_issued { SendReservationError::Unconfirmed(error) } else { SendReservationError::Unissued(error) }
        })
    }
    fn recover(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        self.check(ctx, scope)?;
        let reservation = self.issued(binding)?;
        if !same_root(&reservation.inner.root, &scope.workspace_root)?
            || reservation.inner.scope.tenant_id != scope.tenant_id
            || reservation.inner.scope.user_id != scope.actor_id
            || reservation.inner.scope.workspace_id != scope.workspace_id
            || reservation.inner.scope.conversation_id != scope.conversation_id
        {
            return Err(unavailable("fn3_reservation_scope_mismatch"));
        }
        reservation.inner.validate_project_root()?;
        reservation.inner.grant.assert_current()?;
        let admitted = {
            let state = self
                .authority
                .activity
                .lock()
                .map_err(|_| unavailable("update_activity_unavailable"))?;
            let b = &reservation.inner.binding;
            if state.backend.generation.as_deref() != Some(b.generation.as_str()) {
                return Err(unavailable("backend_generation_stale"));
            }
            state
                .backend
                .records
                .get(&(b.generation.clone(), b.operation_id.clone()))
                .is_some_and(|r| {
                    r.phase == OperationPhase::Admitted
                        && r.scope == reservation.inner.scope
                        && r.run_id.as_deref() == Some(b.run_id.as_str())
                })
        };
        if !admitted && !reservation.producer_live() {
            return Err(unavailable("fn3_reservation_not_owned"));
        }
        Ok(reservation)
    }
    fn renew_unstarted_queue_reservation(
        &self, ctx: &AgentContext, request: &AdmissionRequest, journal_binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        self.issue_run_reservation(ctx, request, Some(journal_binding), &|| Ok(()), &mut false)
    }
    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
        let previous = self.issued(&previous.binding())?;
        let next = self.issued(&next.binding())?;
        if next
            .inner
            .process
            .lock()
            .map_err(|_| unavailable("fn3_process_unavailable"))?
            .is_some()
            || !next
                .inner
                .writers
                .lock()
                .map_err(|_| unavailable("fn3_writer_registry_unavailable"))?
                .is_empty()
        {
            return Err(unavailable("fn3_handoff_target_already_owned"));
        }
        let a = &previous.inner;
        let b = &next.inner;
        if a.binding == b.binding
            || !same_root(&a.root, &b.root)?
            || a.project_root_identity != b.project_root_identity
            || !super::same_execution_place(a.execution_folder(), b.execution_folder())
            || a.scope.tenant_id != b.scope.tenant_id
            || a.scope.user_id != b.scope.user_id
            || a.scope.workspace_id != b.scope.workspace_id
            || a.scope.conversation_id != b.scope.conversation_id
            || ctx.projects.tenant_id != b.scope.tenant_id
            || ctx.projects.owner_id != b.scope.user_id
        {
            return Err(unavailable("turn_custody_writer_scope_mismatch"));
        }
        Ok(Box::new(DesktopHandoff { previous, next }))
    }
}
impl DesktopRunReservation {
    fn phase(&self, phase: OperationPhase) -> AgentResult<()> {
        let mut sequence = self
            .inner
            .phase_sequence
            .lock()
            .map_err(|_| unavailable("fn3_phase_unavailable"))?;
        if self
            .inner
            .authority
            .activity
            .lock()
            .map_err(|_| unavailable("update_activity_unavailable"))?
            .backend
            .records
            .get(&(
                self.inner.binding.generation.clone(),
                self.inner.binding.operation_id.clone(),
            ))
            .is_some_and(|r| r.phase == phase)
        {
            return Ok(());
        }
        let next = sequence
            .checked_add(1)
            .ok_or_else(|| unavailable("fn3_sequence_exhausted"))?;
        checked(
            self.inner
                .authority
                .apply_backend_operation(&OperationRequest {
                    protocol_version: 1,
                    generation: self.inner.binding.generation.clone(),
                    operation_id: self.inner.binding.operation_id.clone(),
                    sequence: next,
                    command: OperationCommand::Phase {
                        permit_nonce: self.inner.nonce.clone(),
                        phase,
                    },
                }),
        )?;
        *sequence = next;
        Ok(())
    }
    pub(super) fn ensure_executing(&self) -> AgentResult<()> {
        if self.live() {
            return Ok(());
        }
        let state = self
            .inner
            .authority
            .activity
            .lock()
            .map_err(|_| unavailable("update_activity_unavailable"))?;
        let phase = state
            .backend
            .records
            .get(&(
                self.inner.binding.generation.clone(),
                self.inner.binding.operation_id.clone(),
            ))
            .map(|r| r.phase);
        drop(state);
        if phase == Some(OperationPhase::Admitted) {
            self.phase(OperationPhase::Executing)?;
        }
        if !self.live() {
            return Err(unavailable("backend_execution_permit_not_live"));
        }
        Ok(())
    }
}
impl RunReservation for DesktopRunReservation {
    fn binding(&self) -> Value {
        self.inner.public_binding.clone()
    }
    fn initial_policy(&self) -> AgentResult<Value> {
        self.inner.grant.initial_policy()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.grant.assert_current()?;
        self.ensure_executing()
    }
    fn request_stop(&self, answered_at_stop: bool) -> AgentResult<()> {
        self.inner.grant.stop(answered_at_stop)?;
        let _state = self
            .inner
            .authority
            .activity
            .lock()
            .map_err(|_| unavailable("update_activity_unavailable"))?;
        self.inner.foreground_stopped.store(true, Ordering::Release);
        // Existing retained descendants remain owned. Actor StopRunner decides
        // whether urgent foreground Stop also closes that physical producer.
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        self.inner.grant.revoke()?;
        let writers = self
            .inner
            .writers
            .lock()
            .map_err(|_| unavailable("fn3_writer_registry_unavailable"))?
            .clone();
        for writer in writers {
            writer.revoke()?;
        }
        if self.inner.closure_confirmed.load(Ordering::Acquire) {
            Ok(())
        } else {
            self.cancel(true)
        }
    }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> {
        Arc::new(self.clone())
    }
    fn helper_runner(&self) -> Arc<dyn HelperRunner> {
        Arc::new(self.clone())
    }
    fn bind_execution_folder(&self, input: &Value) -> AgentResult<Option<ExecutionFolderProof>> {
        self.inner.bind_tool_folder(input)?;
        let scope = &self.inner.scope;
        let proof = if let Some(folder) = self.inner.execution_folder() {
            ExecutionFolderProof::Worker {
                digest: execution_folder_digest("worker-execution-folder/v1", scope, folder)?,
                // V1 used the exact object ID in detached mode. It can still
                // attest the old turn while that object is at HEAD.
                legacy_detached_digest: folder.legacy_detached_proof_input()
                    .map(|old| execution_folder_digest("worker-execution-folder/v1", scope, &old))
                    .transpose()?,
            }
        } else {
            ExecutionFolderProof::Project(execution_folder_digest(
                "project-execution-folder/v1", scope, &self.inner.project_root_identity,
            )?)
        };
        Ok(Some(proof))
    }
    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()> {
        RunReservation::assert_current(self)?;
        if self.inner.foreground_stopped.load(Ordering::Acquire) {
            return Err(unavailable("fn3_foreground_stopped"));
        }
        self.inner.grant.authorize_effect(capability, input)?;
        if capability == "external_agent.run" {
            self.inner.bind_tool_folder(input)?;
        }
        Ok(())
    }
    fn keeps_process(&self, left: codevalanche_agent_runtime::actors::controls::LeftRunning) {
        super::turn_limit::TurnlessWriters::shared().keep(Arc::as_ptr(&self.inner) as usize, left);
    }
    fn never_started(&self) -> bool {
        self.inner.never_started.load(Ordering::Acquire)
    }
    fn settle(&self, closure_confirmed: bool, retained: bool) -> AgentResult<()> {
        if !closure_confirmed && !retained {
            return Err(unavailable("fn3_native_closure_unconfirmed"));
        }
        let mut cached = self
            .inner
            .settlement
            .lock()
            .map_err(|_| unavailable("fn3_settlement_unavailable"))?;
        if let Some(request) = cached.as_ref() {
            let reply = checked(
                self.inner
                    .authority
                    .settle_current_backend_operation(request),
            )?;
            if !retained && reply["phase"] != "released" {
                return Err(unavailable("fn3_native_closure_unconfirmed"));
            }
            if retained { self.checkpoint_retained_turn()?; }
            return Ok(());
        }
        let evidence = self.inner.evidence.settlement(&self.inner.public_binding)?;
        let captured = self
            .inner
            .custody
            .lock()
            .map_err(|_| unavailable("fn3_custody_unavailable"))?
            .is_some();
        if !retained && captured {
            self.prove_closed()?;
        }
        let phase = self
            .inner
            .authority
            .activity
            .lock()
            .map_err(|_| unavailable("update_activity_unavailable"))?
            .backend
            .records
            .get(&(
                self.inner.binding.generation.clone(),
                self.inner.binding.operation_id.clone(),
            ))
            .map(|r| r.phase);
        if phase == Some(OperationPhase::Executing) {
            self.phase(OperationPhase::Persisting)?;
        }
        if matches!(
            phase,
            Some(OperationPhase::Admitted | OperationPhase::Executing | OperationPhase::Persisting)
        ) {
            self.phase(OperationPhase::Releasing)?;
        }
        let b = &self.inner.binding;
        let request = ContainedSettlementRequest {
            generation: b.generation.clone(),
            target_generation: b.generation.clone(),
            operation_id: b.operation_id.clone(),
            run_id: b.run_id.clone(),
            journal_log_id: self.inner.journal_log_id.clone(),
            scope: self.inner.scope.clone(),
            terminal_sequence: evidence.terminal_sequence,
            terminal_event_sha256: evidence.terminal_event_sha256,
            committed_head_mac: evidence.committed_head_mac,
            committed_event_count: evidence.committed_event_count,
            projection_message_sha256: evidence.projection_message_sha256,
            cleanup_readback_sha256: evidence.cleanup_readback_sha256,
        };
        let reply = checked(
            self.inner
                .authority
                .settle_current_backend_operation(&request),
        )?;
        // Terminal log/projection evidence and the native settlement have now
        // been verified. Seal only this logical interval; its captured process,
        // custody, cancellation and physical-closure obligations remain live.
        if retained { self.checkpoint_retained_turn()?; }
        *cached = Some(request);
        if !retained && reply["phase"] != "released" {
            return Err(unavailable("fn3_native_closure_unconfirmed"));
        }
        Ok(())
    }
}
pub(super) struct DesktopHandoff {
    pub(super) previous: Arc<DesktopRunReservation>,
    pub(super) next: Arc<DesktopRunReservation>,
}
impl RetainedHandoffAuthority for DesktopHandoff {
    fn transfer(&self) -> AgentResult<Box<dyn SetupGuard>> {
        self.transfer_with_baseline(true)
    }

    fn transfer_started_turn(&self) -> AgentResult<Box<dyn SetupGuard>> {
        self.transfer_with_baseline(false)
    }
}
impl DesktopHandoff {
    fn transfer_with_baseline(&self, before_first_write: bool) -> AgentResult<Box<dyn SetupGuard>> {
        let writer = self.previous.physical_writer()?;
        let old = &writer.inner;
        old.validate_execution_folder()?;
        self.next.inner.validate_execution_folder()?;
        if !super::same_execution_place(old.execution_folder(), self.next.inner.execution_folder()) {
            return Err(missions::checkout_unavailable());
        }
        self.next.ensure_executing()?;
        let run_id = &self.next.inner.binding.run_id;
        if before_first_write {
            use crate::native_composition::agents_owners_write_safety as safety;

            self.next.start_write_safety_baseline();
            // The retained writer still belongs to the current interval.
            // Stop can cancel this capture before any custody or Undo changes.
            if !safety::wait_before_first_write(run_id, || self.next.inner.foreground_stopped.load(Ordering::Acquire)) {
                safety::discard_failed_launch(run_id);
                return Err(unavailable("fn3_foreground_stopped"));
            }
            // The workspace and project assignment may have changed during
            // the scan, which does not hold a workspace or update lock.
            self.next.let_ended_turn_close();
            old.validate_execution_folder()?;
            self.next.inner.validate_execution_folder()?;
        } else {
            crate::native_composition::agents_owners_write_safety::keep_unobserved_for_started_turn(run_id);
        }
        let next_custody = self.next.prepare_custody()?;
        let process = old
            .process
            .lock()
            .map_err(|_| unavailable("fn3_process_unavailable"))?
            .ok_or_else(|| unavailable("fn3_retained_process_missing"))?;
        let b = &self.next.inner.binding;
        checked(self.next.inner.authority.attach_turn_custody(
            &super::super::agent_turn_custody_control::AttachRequest {
                generation: b.generation.clone(),
                operation_id: b.operation_id.clone(),
                permit_nonce: self.next.inner.nonce.clone(),
                run_id: b.run_id.clone(),
                request_sha256: b.request_sha256.clone(),
                workspace_root: self.next.inner.root.clone(),
                turn_id: next_custody.turn_id.clone(),
                writer_binding: super::super::agent_turn_custody_control::WriterBinding {
                    generation: old.binding.generation.clone(),
                    operation_id: old.binding.operation_id.clone(),
                    run_id: old.binding.run_id.clone(),
                    request_sha256: old.binding.request_sha256.clone(),
                    process_identity: process,
                },
            },
        ))?;
        let _workspace = NativeWorkspaceGate::shared().admission_for(&self.next.inner.root, &self.next.inner.scope.workspace_id)?;
        if self.previous.inner.wake && !self.next.inner.wake && self.previous.inner.turnless.load(Ordering::Acquire) {
            // The writer was kept alive by a wake, which took no turn: the
            // owner's prompt that adopts it begins its own, so it keeps Undo.
            // The writer is now this prompt's, not a run beside it.
            super::turn_limit::TurnlessWriters::shared()
                .leave(std::sync::Arc::as_ptr(&self.previous.inner) as usize);
            self.begin_adopted_turn()?;
        } else if self.previous.inner.turnless.load(Ordering::Acquire) {
            // The adopted writer runs without a turn (`turn_limit.rs`): there
            // is no snapshot to hand over, so this prompt runs without undo
            // too, as Node's failed handoff leaves it (`unavailable("handoff")`).
            // Its custody chain above is complete all the same.
            self.next.inner.turnless.store(true, Ordering::Release);
            super::turn_limit::trace_unavailable(&self.next.inner.binding.run_id, "handoff");
            self.next.write_without_turn();
            // The CLI and what it left running are the next run's from here on.
            super::turn_limit::TurnlessWriters::shared()
                .leave(std::sync::Arc::as_ptr(&self.previous.inner) as usize);
        } else {
            self.handoff_turn()?;
        }
        let mut writers = self
            .next
            .inner
            .writers
            .lock()
            .map_err(|_| unavailable("fn3_writer_registry_unavailable"))?;
        if !writers.iter().any(|r| r.inner.binding == old.binding) {
            writers.push(writer.clone());
        }
        drop(writers);
        self.next.setup_guard().map_err(AgentError::from)
    }

    fn begin_adopted_turn(&self) -> AgentResult<()> {
        self.next.begin_interval_with_limit("handoff", || {
            let turns = codevalanche_fs_journal::turn::TurnStore::open(
                self.next.inner.snapshot_root(),
                &self.next.inner.authority.config.user_data_path,
            )
            .map_err(|e| unavailable(e.code.as_str()))?;
            let zone = crate::native_composition::missions_zones::zone_for(&self.next.inner.binding.run_id);
            let begun = if zone.is_empty() {
                turns.begin_with_owner(&self.next.inner.turn_id, now_ms()?, std::process::id())
            } else {
                turns.begin_scoped(&self.next.inner.turn_id, now_ms()?, std::process::id(), &zone)
            };
            begun.map_err(|e| unavailable(e.code.as_str()))?;
            Ok(())
        })
    }
    /// Under the workspace gate `transfer` holds until the writer is registered.
    fn handoff_turn(&self) -> AgentResult<()> {
        let turns = codevalanche_fs_journal::turn::TurnStore::open(
            self.next.inner.snapshot_root(),
            &self.next.inner.authority.config.user_data_path,
        )
        .map_err(|e| unavailable(e.code.as_str()))?;
        let prior = turns.list().map_err(|e| unavailable(e.code.as_str()))?
            .into_iter().find(|turn| turn.id == self.previous.inner.turn_id)
            .ok_or_else(|| unavailable("turn_missing"))?;
        if prior.status == codevalanche_fs_journal::turn::TurnStatus::Active {
            turns.handoff(
                &self.previous.inner.turn_id,
                &self.next.inner.turn_id,
                now_ms()?,
                std::process::id(),
            ).map_err(|e| unavailable(e.code.as_str()))?;
        } else if self.next.inner.wake {
            // A wake adopting a settled writer starts no interval: the folder
            // stays free for the owner's conversations (`Reservation::wake`).
            super::turn_limit::trace_unavailable(&self.next.inner.binding.run_id, "wake");
            self.next.write_without_turn();
        } else {
            // Settlement already sealed the previous foreground interval.
            // A new interval still refuses any other genuinely active writer.
            self.begin_adopted_turn()?;
        }
        Ok(())
    }
}
