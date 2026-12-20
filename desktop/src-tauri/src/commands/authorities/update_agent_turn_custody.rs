//! Agent turn custody enters only on the existing authenticated native control lane.
use super::*;
use crate::commands::authorities::agent_turn_custody::{
    CustodyBinding, CustodyOwner, CustodyRef, CustodyStore,
};
use serde::Deserialize;
#[path = "agent_turn_supervisor_package.rs"]
mod supervisor_package;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PrepareRequest {
    pub generation: String,
    pub operation_id: String,
    pub permit_nonce: String,
    pub run_id: String,
    pub request_sha256: String,
    pub workspace_root: PathBuf,
    pub turn_id: String,
    pub owner_pid: u32,
}
impl PrepareRequest {
    fn binding(&self) -> CustodyBinding {
        CustodyBinding {
            generation: self.generation.clone(),
            operation_id: self.operation_id.clone(),
            run_id: self.run_id.clone(),
            request_sha256: self.request_sha256.clone(),
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WriterBinding {
    pub generation: String,
    pub operation_id: String,
    pub run_id: String,
    pub request_sha256: String,
    pub process_identity: uuid::Uuid,
}
impl WriterBinding {
    fn binding(&self) -> CustodyBinding {
        CustodyBinding {
            generation: self.generation.clone(),
            operation_id: self.operation_id.clone(),
            run_id: self.run_id.clone(),
            request_sha256: self.request_sha256.clone(),
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AttachRequest {
    pub generation: String,
    pub operation_id: String,
    pub permit_nonce: String,
    pub run_id: String,
    pub request_sha256: String,
    pub workspace_root: PathBuf,
    pub turn_id: String,
    pub writer_binding: WriterBinding,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProveRequest {
    pub workspace_root: PathBuf,
    pub turn_id: String,
    pub binding: CustodyBinding,
    #[serde(default)]
    pub seal_current: bool,
    #[serde(default)]
    pub permit_nonce: Option<String>,
}
pub(super) struct TurnNativeCreation {
    pub process: std::sync::Arc<super::super::backend_owned_process::BackendOwnedProcess>,
    pub custody: Option<CustodyRef>,
    // After arming, this holds the workspace custody lock through resume.
    #[allow(dead_code)]
    pub lease: Option<crate::commands::authorities::agent_turn_custody::AttemptLease>,
}
impl UpdateAuthorityImpl {
    pub(super) fn create_turn_owned_process(
        &self,
        request: &super::super::backend_owned_process::NativeSpawnRequest,
        cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<TurnNativeCreation, String> {
        let identity = uuid::Uuid::new_v4();
        let custody = request.agent_turn_custody.clone();
        #[cfg(unix)]
        let mut record = None;
        #[cfg(unix)]
        let mut store = None;
        if let Some(reference) = &custody {
            let binding = CustodyBinding {
                generation: request.generation.clone(),
                operation_id: request.operation_id.clone(),
                run_id: request.run_id.clone(),
                request_sha256: request.request_sha256.clone(),
            };
            if reference.binding != binding {
                return Err("turn_custody_binding_mismatch".into());
            }
            let opened = CustodyStore::open(&self.config.user_data_path, &custody_root(request))?;
            let current = opened.read(&reference.turn_id)?;
            if current.binding != binding
                || current.ticket != reference.ticket
                || current.kind != reference.kind
                || !matches!(current.phase.as_str(), "prepared" | "armed")
            {
                return Err("turn_custody_ticket_mismatch".into());
            }
            #[cfg(unix)]
            {
                record = Some(current);
                store = Some(opened);
            }
        }
        #[cfg(windows)]
        {
            // The Windows Job atomically receives the suspended child and
            // terminates its members if the owning handle closes. Until the
            // baseline is ready, no custody attempt or workspace lock is held.
            let piped = if custody.is_some() {
                crate::platform::process_tree::create_contained_suspended_piped_with_identity(
                    std::path::Path::new(&request.executable),
                    &request.args,
                    std::path::Path::new(&request.cwd),
                    &request.env,
                    identity,
                )
            } else {
                crate::platform::process_tree::create_contained_suspended_piped(
                    std::path::Path::new(&request.executable),
                    &request.args,
                    std::path::Path::new(&request.cwd),
                    &request.env,
                )
            }
            .map_err(|e| e.to_string())?;

            Ok(TurnNativeCreation {
                process: super::super::backend_owned_process::BackendOwnedProcess::new(
                    piped, cancel,
                ),
                custody,
                lease: None,
            })
        }
        #[cfg(unix)]
        {
            if let (Some(reference), Some(store)) = (&custody, &store) {
                if store.bind_writer(reference, identity).is_err() {
                    store.invalidate_before_untracked_launch(reference)?;
                    return self.create_without_turn_capture(request, cancel);
                }
            }
            let owner_pid = record
                .as_ref()
                .map(|r| r.owner.pid)
                .or(request.agent_turn_owner_pid)
                .ok_or("turn_guardian_owner_missing")?;
            let launch = json!({"format":"codevalanche.agent-turn-guardian-launch/v1","workspaceRoot":custody_root(request),"stateBase":self.config.user_data_path,"custody":custody,"attemptId":request.attempt_id,"processIdentity":identity,"ownerPid":owner_pid,"controllerPid":std::process::id(),"resumeRequired":true,"executable":request.executable,"args":request.args,"cwd":request.cwd});
            let piped = crate::platform::process_tree::create_contained_guardian_piped(
                &self.turn_guardian_path()?,
                &launch,
                &request.env,
            )
            .map_err(|e| e.to_string())?;
            Ok(TurnNativeCreation {
                process: super::super::backend_owned_process::BackendOwnedProcess::new(
                    piped, cancel,
                ),
                custody,
                lease: None,
            })
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (identity, cancel, custody);
            Err("backend_process_platform_unsupported".into())
        }
    }
    #[cfg(windows)]
    pub(super) fn arm_turn_owned_process(
        &self,
        request: &super::super::backend_owned_process::NativeSpawnRequest,
        creation: &mut TurnNativeCreation,
    ) -> Result<(), String> {
        let Some(reference) = creation.custody.as_ref() else { return Ok(()) };
        let pid = creation.process.pid().ok_or("turn_custody_pid_invalid")?;
        let store = CustodyStore::open(&self.config.user_data_path, &custody_root(request))?;
        let mut lease = store.prepare_attempt(reference, request.attempt_id, creation.process.identity())?;
        let result = lease.arm(pid);
        creation.lease = Some(lease);
        result
    }

    pub(super) fn create_without_turn_capture(
        &self,
        request: &super::super::backend_owned_process::NativeSpawnRequest,
        cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<TurnNativeCreation, String> {
        let mut fallback = request.clone();
        fallback.agent_turn_custody = None;
        self.create_turn_owned_process(&fallback, cancel)
    }
    pub(super) fn invalidate_failed_turn_capture(
        &self,
        request: &super::super::backend_owned_process::NativeSpawnRequest,
    ) -> Result<(), String> {
        let reference = request
            .agent_turn_custody
            .as_ref()
            .ok_or("turn_custody_missing")?;
        CustodyStore::open(&self.config.user_data_path, &custody_root(request))?
        .invalidate_before_untracked_launch(reference)
    }
    pub(crate) fn prepare_turn_custody(&self, r: &PrepareRequest) -> Value {
        if !self.validate_backend_execution(
            &r.generation,
            &r.operation_id,
            &r.permit_nonce,
            &r.run_id,
            &r.request_sha256,
        ) {
            return failure("backend_execution_permit_not_live");
        }
        let result: Result<CustodyRef, String> = (|| {
            let owner = CustodyOwner::observe(r.owner_pid)?;
            let store = CustodyStore::open(&self.config.user_data_path, &r.workspace_root)?;
            store.acquire(&r.turn_id, &r.binding(), owner)
        })();
        match result {
            Ok(custody) => json!({"ok":true,"custody":custody}),
            Err(error) => failure(&error),
        }
    }
    pub(crate) fn attach_turn_custody(&self, r: &AttachRequest) -> Value {
        if !self.validate_backend_execution(
            &r.generation,
            &r.operation_id,
            &r.permit_nonce,
            &r.run_id,
            &r.request_sha256,
        ) {
            return failure("backend_execution_permit_not_live");
        }
        let same_scope=self.activity.lock().is_ok_and(|state|{
   let current=state.backend.records.get(&(r.generation.clone(),r.operation_id.clone()));
   let old=state.backend.records.get(&(r.writer_binding.generation.clone(),r.writer_binding.operation_id.clone()));
   matches!((current,old),(Some(a),Some(b))if a.scope.tenant_id==b.scope.tenant_id&&a.scope.user_id==b.scope.user_id&&a.scope.workspace_id==b.scope.workspace_id&&a.scope.conversation_id==b.scope.conversation_id)
  });
        if !same_scope {
            return failure("turn_custody_writer_scope_mismatch");
        }
        let result: Result<CustodyRef, String> = (|| {
            let store = CustodyStore::open(&self.config.user_data_path, &r.workspace_root)?;
            let current = store.read(&r.turn_id)?;
            let binding = CustodyBinding {
                generation: r.generation.clone(),
                operation_id: r.operation_id.clone(),
                run_id: r.run_id.clone(),
                request_sha256: r.request_sha256.clone(),
            };
            if current.binding != binding {
                return Err("turn_custody_binding_mismatch".into());
            }
            let next = CustodyRef {
                turn_id: current.turn_id,
                binding: current.binding,
                ticket: current.ticket,
                kind: current.kind,
            };
            let writer = store.find_writer(
                &r.writer_binding.binding(),
                r.writer_binding.process_identity,
            )?;
            store.transfer_writer(&writer, &next)?;
            Ok(writer)
        })();
        match result {
            Ok(custody) => json!({"ok":true,"custody":custody}),
            Err(error) => failure(&error),
        }
    }
    pub(crate) fn prove_turn_custody(&self, r: &ProveRequest) -> Value {
        let result: Result<Value, String> = (|| {
            let store = CustodyStore::open(&self.config.user_data_path, &r.workspace_root)?;
            let record = store.read(&r.turn_id)?;
            if record.binding != r.binding {
                return Err("turn_custody_binding_mismatch".into());
            }
            let owner_dead = !record.owner.is_current()?;
            // An alive producer can have closed one retry and still legitimately launch
            // another. Only its explicit finish or a terminal native operation seals it.
            let terminal = self
                .activity
                .lock()
                .is_ok_and(|state| state.backend.custody_can_seal(&r.binding, None));
            let current_finish = r.seal_current
                && self.activity.lock().is_ok_and(|state| {
                    state
                        .backend
                        .custody_can_seal(&r.binding, r.permit_nonce.as_deref())
                });
            if !owner_dead && !terminal && !current_finish && record.phase != "closed" {
                return Err("turn_custody_producer_active".into());
            }
            if record.kind == "guardian" {
                self.observe_turn_guardian(&record, &r.workspace_root, current_finish || terminal)?;
                let proof = store.closed_proof(&r.turn_id, &r.binding)?;
                return Ok(
                    json!({"ok":true,"ownerDead":owner_dead,"ownerPid":record.owner.pid,"proof":proof}),
                );
            }
            if record.kind != "native" {
                return Err("turn_custody_kind_invalid".into());
            }
            let proof = store.prove(&r.turn_id, &r.binding, |attempt, owner| {
                match crate::platform::process_tree::verify_named_containment_empty(
                    attempt.process_identity,
                    attempt.pid,
                    Duration::ZERO,
                ) {
                    Ok(_) => Ok(()),
                    Err(error) => {
                        if owner.is_current()? {
                            return Err(format!("turn_custody_writer_alive:{error}"));
                        }
                        crate::platform::process_tree::recover_named_containment(
                            attempt.process_identity,
                            attempt.pid,
                            Duration::from_secs(2),
                        )
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                    }
                }
            })?;
            Ok(json!({"ok":true,"ownerDead":owner_dead,"ownerPid":record.owner.pid,"proof":proof}))
        })();
        match result {
            Ok(value) => value,
            Err(error) => failure(&error),
        }
    }
    pub(super) fn turn_guardian_path(&self) -> Result<PathBuf, String> {
        #[cfg(test)]
        if let Some(path) = TEST_TURN_GUARDIAN.get() {
            return Ok(path.clone());
        }
        if let Some(resources) = crate::bootstrap::packaged_resources_dir() {
            return supervisor_package::packaged_guardian(&resources);
        }
        let name = codevalanche_platform::executable!("codevalanche-process-supervisor");
        let p = std::env::current_dir()
            .map_err(|_| "turn_guardian_path_unavailable")?
            .join("desktop/native/rust/target/release")
            .join(name);
        if p.is_file() {
            Ok(p)
        } else {
            Err("turn_guardian_path_unavailable".into())
        }
    }
    fn observe_turn_guardian(
        &self,
        record: &crate::commands::authorities::agent_turn_custody::CustodyRecord,
        root: &std::path::Path,
        seal_current: bool,
    ) -> Result<(), String> {
        let helper = self.turn_guardian_path()?;
        let path = self
            .config
            .user_data_path
            .join(format!("turn-observe-{}.json", uuid::Uuid::new_v4()));
        let request = json!({"format":"codevalanche.agent-turn-guardian-observe/v1","workspaceRoot":root,"stateBase":self.config.user_data_path,"custody":{"turnId":record.turn_id,"binding":record.binding,"ticket":record.ticket,"kind":record.kind},"sealCurrent":seal_current});
        let bytes = serde_json::to_vec(&request).map_err(|_| "turn_guardian_request_invalid")?;
        codevalanche_fs_journal::atomic::write_atomic(
            &path,
            &bytes,
            &codevalanche_fs_journal::atomic::AtomicWriteOptions::durable(),
            &codevalanche_fs_journal::FsLimits::DEFAULT,
        )
        .map_err(|e| e.to_string())?;
        let result = (|| {
            let mut command = std::process::Command::new(helper);
            command
                .arg("--agent-turn-observe")
                .arg(&path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null());
            // No console window: the app is a window program, and a console program it
            // starts without this flag opens a visible console (check of 1.1.57).
            let mut child = codevalanche_platform::spawn_background(&mut command)
                .map_err(|_| "turn_guardian_observe_failed")?;
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            loop {
                if child
                    .try_wait()
                    .map_err(|_| "turn_guardian_observe_failed")?
                    .is_some()
                {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("turn_guardian_observe_timed_out".into());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let output = child
                .wait_with_output()
                .map_err(|_| "turn_guardian_observe_failed")?;
            if !output.status.success() || output.stdout.len() > 65_536 {
                return Err("turn_guardian_observe_failed".into());
            }
            let response: Value = serde_json::from_slice(&output.stdout)
                .map_err(|_| "turn_guardian_observe_invalid")?;
            if response["ok"] != true || response["proofToken"].as_str() != Some(&record.ticket) {
                return Err("turn_guardian_writer_not_closed".into());
            }
            Ok(())
        })();
        let _ = std::fs::remove_file(path);
        result
    }
}

/// The built supervisor an end-to-end test runs turns under (no packaged
/// resources exist beside a test executable).
#[cfg(test)]
pub(crate) static TEST_TURN_GUARDIAN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Where the turn's custody lives: the run's root, which is the CLI's
/// working folder unless it works in a Missions agent checkout under it.
fn custody_root(request: &super::super::backend_owned_process::NativeSpawnRequest) -> std::path::PathBuf {
    std::path::PathBuf::from(request.custody_root.as_deref().unwrap_or(&request.cwd))
}
