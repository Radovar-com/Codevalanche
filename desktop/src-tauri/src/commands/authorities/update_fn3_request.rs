use super::*;

impl DesktopRunReservation {
    /// Where this run's conversation lives, for the PC-resources list.
    fn host_load_place(&self, request: &NativeSpawnRequest) -> crate::host_load::RunPlace {
        let scope = &self.inner.scope;
        crate::host_load::RunPlace {
            run_id: self.inner.binding.run_id.clone(),
            tenant_id: scope.tenant_id.clone(),
            owner_id: scope.user_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            conversation_id: scope.conversation_id.clone(),
            folder: Some(PathBuf::from(&request.cwd)),
        }
    }
    pub(super) fn run_request(
        &self,
        request: NativeSpawnRequest,
        timeout: Duration,
        max_output: usize,
        cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        if cancel.load(Ordering::Acquire) {
            let _ = started.send(Err(ProbeError::Cancelled));
            return Err(ProbeError::Cancelled);
        }
        self.inner.captured_process.store(false, Ordering::Release);
        self.inner.closure_confirmed.store(false, Ordering::Release);
        // Snapshot preparation can take time. Read the live assignment again
        // at the process boundary instead of relying on the prepared request.
        let cwd = Path::new(&request.cwd);
        if let Err(error) = self.inner.checked_launch_cwd(cwd) {
            self.spawn_refusal(spawn_diagnostic::Phase::Scope, &error.code);
            self.note_never_started();
            let _ = started.send(Err(ProbeError::Containment));
            return Err(ProbeError::Containment);
        }
        let reply = self.inner.authority.spawn_backend_process_until_stop(&request, || {
            cancel.load(Ordering::Acquire) || self.inner.foreground_stopped.load(Ordering::Acquire)
        });
        let identity = serde_json::from_value::<uuid::Uuid>(reply["processIdentity"].clone()).ok();
        if let Some(identity) = identity {
            *self
                .inner
                .process
                .lock()
                .map_err(|_| ProbeError::Containment)? = Some(identity);
        }
        let mut failure = if reply["ok"] != true {
            self.spawn_refusal(spawn_diagnostic::Phase::Spawn,
                reply["error"].as_str().unwrap_or("native_spawn_refused"));
            Some(ProbeError::Containment)
        } else if !self.captured(&request, &reply) {
            self.spawn_refusal(spawn_diagnostic::Phase::Capture, "capture_mismatch");
            Some(ProbeError::Containment)
        } else {
            None
        };
        self.inner
            .captured_process
            .store(failure.is_none(), Ordering::Release);
        // PC resources: the captured helper is this run's process tree until
        // its custody ends here (the guard leaves with this function).
        let _host_load = failure
            .is_none()
            .then(|| reply["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok()))
            .flatten()
            .map(|pid| crate::host_load::register_agent_run(pid, self.host_load_place(&request)));
        let acknowledged = started.send(failure.map_or(Ok(()), Err)).is_ok();
        if !acknowledged {
            failure = Some(ProbeError::Cancelled);
        }
        let Some(identity) = identity else {
            // Refused before creation. A creation the OS itself failed, or an
            // authority that could not answer, is not known to have left nothing.
            if !matches!(reply["error"].as_str(), None | Some("backend_process_creation_failed" | "update_activity_unavailable" | "update_activity_epoch_exhausted")) {
                self.note_never_started();
            }
            return Err(failure.unwrap_or(ProbeError::Spawn));
        };
        let began = Instant::now();
        let mut stopping = None;
        let mut sequence = 0;
        let mut stdout = Vec::new();
        let mut bytes = 0usize;
        loop {
            if cancel.load(Ordering::Acquire) && failure.is_none() {
                failure = Some(ProbeError::Cancelled);
            }
            if began.elapsed() >= timeout && failure.is_none() {
                failure = Some(ProbeError::TimedOut);
            }
            if failure.is_some() && stopping.is_none() {
                self.cancel(false).map_err(|_| ProbeError::Containment)?;
                stopping = Some(Instant::now());
            }
            let reply = self.inner.authority.backend_process_io(&NativeIoRequest {
                generation: request.generation.clone(),
                operation_id: request.operation_id.clone(),
                permit_nonce: request.permit_nonce.clone(),
                process_identity: identity,
                sequence,
                command: NativeIoCommand::Poll { wait_ms: 25 },
                lane: NativeIoLane::Output,
            });
            sequence = sequence.checked_add(1).ok_or(ProbeError::Io)?;
            if reply["ok"] != true {
                let _ = self.cancel(false);
                return Err(ProbeError::Containment);
            }
            for chunk in reply["chunks"].as_array().into_iter().flatten() {
                if chunk["error"].is_string() {
                    failure = Some(ProbeError::Io);
                }
                if let Some(data) = chunk["data"].as_str() {
                    let decoded = base64::engine::general_purpose::STANDARD
                        .decode(data)
                        .map_err(|_| ProbeError::Io)?;
                    bytes = bytes.saturating_add(decoded.len());
                    if bytes > max_output {
                        failure = Some(ProbeError::OutputLimit);
                    } else if chunk["stream"] == "stdout" {
                        stdout.extend(decoded);
                    }
                }
            }
            if reply["contained"] == true && reply["outputComplete"] == true {
                self.inner.closure_confirmed.store(true, Ordering::Release);
                if let Ok(mut state) = self.inner.authority.activity.lock() {
                    if let Some(epoch) = state.epoch.checked_add(1) {
                        if state.backend.release_settled_parked() {
                            state.epoch = epoch;
                        }
                    }
                }
                return match failure {
                    // N50: a Stop while the process was being created. The process is proven gone
                    // now; `Containment` would say that nobody knows, and ask the owner about it.
                    Some(ProbeError::Containment) => Err(ProbeError::Spawn),
                    Some(error) => Err(error),
                    None => Ok(ProbeOutput {
                        success: reply["exitCode"] == 0,
                        stdout,
                    }),
                };
            }
            // Closure cannot be inferred from a Stop boolean or a helper exit.
            // Unknown EOF remains owned; errors do not become Cancelled.
            if stopping.is_some_and(|at| at.elapsed() > Duration::from_secs(5)) {
                return Err(ProbeError::Containment);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}
