use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

fn matches_held_plan(inner: &Inner, key: &str) -> bool {
    inner.planning_inputs.as_deref() == Some(key)
        || (inner.planning_inputs.is_some() && inner.artifact_lease.is_some()
            && inner.runtime_lease.is_some()
            && inner.applied_context.as_ref().and_then(|c| c.observation.as_ref())
                .and_then(|o| o.equivalent_speed_key.as_deref()) == Some(key))
}

impl RuntimeSupervisor {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                execution_receipt: None,
                published_capacities: Default::default(),
                child: None,
                job: None,
                artifact_lease: None,
                runtime_lease: None,
                host_port: resolve_host_port(),
                token: None,
                tag: None,
                applied_context: None,
                planning_inputs: None,
                operation: 0,
                preparing: None,
                phase: Phase::Stopped,
                started_at: None,
                ready_at: None,
                stderr_tail: Arc::new(Mutex::new(Vec::new())),
                telemetry: Arc::new(Mutex::new(LiveTelemetry::default())),
            }),
            leases: Arc::new(Leases::default()),
            switch_gate: Mutex::new(()),
        }
    }

    /// All reads of accepted capacity share the same child liveness check.
    /// Prompt admission does not need to assemble a UI report or probe the GPU.
    fn checked_inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        let mut inner = self.inner.lock().unwrap_or_else(|poisoned| {
            // A writer may have unwound halfway through publishing a load.
            // Reap only the owned child, never send a possibly stale token.
            // Stop also invalidates any handshake still in flight.
            let mut state = poisoned.into_inner();
            state.token = None;
            stop_locked(&mut state);
            self.leases.invalidate_rounds();
            state.planning_inputs = None;
            state.published_capacities = Default::default();
            state.phase = Phase::Error {
                code: "codevalanche_engine_runtime_interrupted".into(),
                message: "runtime state interrupted during an update".into(),
            };
            self.inner.clear_poison();
            state
        });
        if let Some(child) = inner.child.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                // Diagnostic lines are independent of lifecycle state. A
                // partial tail is still useful when the reader thread failed.
                let tail = inner.stderr_tail.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner).join(" | ");
                inner.phase = Phase::Error {
                    code: "codevalanche_engine_host_exited".to_string(),
                    message: format!("the engine host exited with {status}; stderr: {tail}"),
                };
                inner.child = None;
                inner.token = None;
                // Dropping the job handle lets the kernel reap any grandchild
                // (llama-server) the dead host left behind.
                inner.job = None;
                inner.artifact_lease = None;
                inner.runtime_lease = None;
                inner.applied_context = None;
                inner.execution_receipt = None;
            }
        }
        inner
    }

    pub fn snapshot(&self, generation: u64) -> Value {
        let inner = self.checked_inner();
        let (status, error) = match &inner.phase {
            Phase::Stopped => ("installed_stopped", None),
            Phase::Starting => ("starting", None),
            Phase::Ready => ("ready", None),
            Phase::Error { code, message } => {
                ("error", Some(json!({ "code": code, "message": message })))
            }
        };
        let ready = matches!(inner.phase, Phase::Ready);
        let mut snapshot = json!({
            "status": status,
            "tag": inner.tag,
            "modelLoaded": ready,
            "modelReady": ready,
            "activeRequests": self.leases.active(),
            "activeRounds": self.leases.rounds(),
            "generation": generation,
            "modelGeneration": inner.operation,
            "startedAt": inner.started_at,
            "readyAt": inner.ready_at,
            "error": error,
            "recoveryReason": Value::Null,
            "diagnostics": Value::Null,
            // Captured from the plan this child accepted. A fresh estimate of
            // free RAM would describe a different, future load.
            "contextWindowTokens": if ready { inner.applied_context.as_ref().map(|context| context.context_window_tokens) } else { None },
            "kvCacheType": if ready { inner.applied_context.as_ref().map(|context| context.kv_cache_type.as_str()) } else { None },
            "executionReceipt": if ready { inner.execution_receipt.as_ref() } else { None },
            "planVersion": if ready { inner.execution_receipt.as_ref().and_then(|r|r["planId"].as_str()) } else { None },
            "telemetry": if ready {
                let observation = inner.applied_context.as_ref().and_then(|c| c.observation.as_ref());
                let t = inner
                    .telemetry
                    .lock()
                    .map(|guard| guard.clone())
                    .unwrap_or_default();
                json!({
                    "lastPromptTokPerSec": t.last_prompt_tok_per_sec,
                    "lastGenTokPerSec": t.last_gen_tok_per_sec,
                    "lastPromptTokens": t.last_prompt_tokens,
                    "lastCachedTokens": t.last_cached_tokens,
                    "kvCacheHitPercent": t.kv_cache_hit_percent,
                    "prefixStabilizerRestores": t.prefix_stabilizer_restores,
                    "compactedToolOutputs": t.compacted_tool_outputs,
                    "speedProfile": crate::runtime_settings::saved_speed_profile(),
                    "gpuProfile": observation.map(|o| o.gpu_profile),
                    "vramDedicatedBytes": t.vram_dedicated_bytes,
                    "vramSharedBytes": t.vram_shared_bytes,
                    "autoTuned": observation.is_some_and(|o| o.auto_tuned),
                })
            } else {
                Value::Null
            },
        });
        if let Some(cap) = snapshot
            .get_mut("executionReceipt")
            .and_then(|r| r.get_mut("observed"))
            .and_then(|r| r.get_mut("thinkingSwitch"))
            .and_then(Value::as_object_mut)
        {
            if cap.get("source").and_then(Value::as_str) == Some("native_template_renderer_v1") {
                cap.insert("settingHandler".into(), json!("model_setting_v1"));
            }
        }
        snapshot
    }

    pub fn loaded_context_for(&self, tag: &str) -> Option<(u64, String)> {
        let inner = self.checked_inner();
        if !matches!(inner.phase, Phase::Ready) || inner.tag.as_deref() != Some(tag) {
            return None;
        }
        let context = inner.applied_context.as_ref()?;
        Some((context.context_window_tokens, context.kv_cache_type.clone()))
    }

    /// Store the engine's own figures once, while the request still holds
    /// its lease. A partial report must not inherit the previous turn's hits.
    pub(crate) fn record_engine_turn(&self, usage: Option<&Value>, timings: Option<&Value>) {
        let prompt = usage.and_then(|u| u["prompt_tokens"].as_u64());
        let cached = usage.and_then(|u| u["prompt_tokens_details"]["cached_tokens"].as_u64())
            .filter(|&n| prompt.is_some_and(|total| n <= total));
        let rate = |key: &str| timings.and_then(|t| t[key].as_f64())
            .filter(|n| n.is_finite() && *n > 0.0)
            .map(|n| (n * 10.0).round() / 10.0);
        let Ok(inner) = self.inner.lock() else { return };
        let Ok(mut t) = inner.telemetry.lock() else { return };
        t.last_prompt_tokens = prompt;
        t.last_cached_tokens = cached;
        t.kv_cache_hit_percent = cached.zip(prompt).and_then(|(hits, total)| {
            (u128::from(hits) * 100).checked_div(u128::from(total)).map(|pct| pct as u64)
        });
        t.last_prompt_tok_per_sec = rate("prompt_per_second");
        t.last_gen_tok_per_sec = rate("predicted_per_second");
    }

    pub(crate) fn record_prompt_edits(&self, prefix_restores: u64, compacted_tools: u64) {
        let Ok(inner) = self.inner.lock() else { return };
        let Ok(mut t) = inner.telemetry.lock() else { return };
        t.prefix_stabilizer_restores =
            t.prefix_stabilizer_restores.saturating_add(prefix_restores);
        t.compacted_tool_outputs =
            t.compacted_tool_outputs.saturating_add(compacted_tools);
    }

    /// Read both facts from the same resident instance. File I/O and request
    /// translation happen after dropping the lifecycle lock.
    pub(crate) fn request_context(&self, entry: &CatalogEntry) -> (Option<u64>, Option<bool>) {
        let inner = self.checked_inner();
        if !matches!(inner.phase, Phase::Ready) || inner.tag.as_deref() != Some(&entry.tag) {
            return (None, None);
        }
        let window = inner.applied_context.as_ref().map(|c| c.context_window_tokens);
        let thinking = inner.execution_receipt.as_ref().and_then(|receipt| {
            let cap = &receipt["observed"]["thinkingSwitch"];
            if receipt["artifactSha256"].as_str() == Some(&entry.sha256)
                && cap["source"].as_str() == Some("native_template_renderer_v1")
            {
                cap["supported"].as_bool()
            } else {
                None
            }
        });
        (window, thinking)
    }

    /// A bound request (one request of a run that observed an instance).
    ///
    /// D10: like every request it WAITS out a switch rather than being refused,
    /// and an idle eviction or another conversation's switch between two
    /// requests of the run no longer fails it mid-way: the model is reloaded on
    /// demand, exactly as an unbound request would, and the run continues when
    /// the reload produced the plan and capacity it observed. Only a real plan
    /// or capacity change (or a different control plane) is refused, typed.
    /// A Stop still wins: it cancels the reload, whose refusal is returned. The
    /// request holds no lease while it waits for a reload (a switch back waits
    /// for leases), and every path out of here releases the one it took.
    pub fn chat_lease_bound(
        &self,
        entry: &CatalogEntry,
        model_store_root: &std::path::Path,
        engine_root: &std::path::Path,
        engine_generation: u64,
        header: &str,
    ) -> Result<(u16, String, String, RequestLease), RuntimeRefusal> {
        self.chat_lease_bound_with(&entry.tag, engine_generation, header, || {
            self.start(entry, model_store_root, engine_root)
        })
    }

    /// Same binding validation as a real request, then atomically promote its
    /// claim to the round ledger. No window or residency plan is invented.
    pub fn round_lease_bound(
        &self,
        entry: &CatalogEntry,
        model_store_root: &std::path::Path,
        engine_root: &std::path::Path,
        engine_generation: u64,
        header: &str,
    ) -> Result<RoundLease, RuntimeRefusal> {
        self.chat_lease_bound(
            entry,
            model_store_root,
            engine_root,
            engine_generation,
            header,
        )?
        .3
        .into_round()
    }

    /// CPU composition fixture: substitute only the owned child launch, while
    /// retaining the production prepare/handshake/instance/lease lifecycle.
    #[cfg(test)]
    pub(crate) fn local_composition_fixture_ready(
        &self,
        tag: &str,
        command: Command,
        context: u64,
    ) -> Result<(), RuntimeRefusal> {
        self.start_prepared_with(tag, tag, Duration::from_secs(10), None, false, |_, _| {
            Ok(PreparedStart {
                command,
                artifact_lease: None,
                runtime_lease: None,
                consumed_planning_inputs: None,
                applied_context: Some(AppliedModelContext {
                    observation: None,
                    context_window_tokens: context,
                    kv_cache_type: "f16".into(),
                }),
            })
        })
        .map(|_| ())
    }

    pub(super) fn chat_lease_bound_with(
        &self,
        expected_tag: &str,
        engine_generation: u64,
        header: &str,
        reload: impl FnOnce() -> Result<(), RuntimeRefusal>,
    ) -> Result<(u16, String, String, RequestLease), RuntimeRefusal> {
        use crate::instance_binding::{admit_live, parse, Admission, CHANGED};
        let refusal = |code: &'static str| RuntimeRefusal {
            http_status: 400,
            code,
            message: code.to_string(),
        };
        let binding = parse(header).map_err(refusal)?;
        let mut reload = Some(reload);
        loop {
            // Taken BEFORE the runtime lock, and waiting out a drain (base rule).
            let lease = self.leases.acquire();
            {
                // Check the binding and take its target under one lock. Stop
                // cannot swap the child between admission and target lookup.
                let inner = self.checked_inner();
                let ready = matches!(inner.phase, Phase::Ready)
                    && inner.tag.as_deref() == Some(expected_tag);
                let receipt = inner.execution_receipt.as_ref().unwrap_or(&Value::Null);
                let admission = admit_live(
                    &binding,
                    Some(engine_generation),
                    ready,
                    inner.applied_context.as_ref().map(|c| c.context_window_tokens),
                    receipt["planId"].as_str(),
                    receipt,
                    |plan| inner.published_capacities.of(plan),
                ).map_err(refusal)?;
                if admission == Admission::Current {
                    if let Some(token) = &inner.token {
                        return Ok((inner.host_port, token.clone(), expected_tag.to_owned(), lease));
                    }
                }
            }
            drop(lease);
            // One reload per request; a second miss is a changed instance.
            let Some(reload) = reload.take() else {
                return Err(refusal(CHANGED));
            };
            reload()?;
        }
    }

    pub fn holds(&self, tag: &str) -> bool {
        let inner = self.inner.lock().expect("runtime lock");
        inner.tag.as_deref() == Some(tag) && !matches!(inner.phase, Phase::Stopped)
    }

    /// The held target, WITHOUT taking a lease. This is the "do I already
    /// hold this tag?" question every prompt door asks before deciding whether
    /// to start; answering it must not look like active work, or a status poll
    /// would keep a model resident forever.
    pub fn chat_target(&self) -> Option<(u16, String, String)> {
        let inner = self.inner.lock().expect("runtime lock");
        match (&inner.phase, &inner.token, &inner.tag) {
            (Phase::Ready, Some(token), Some(tag)) => {
                Some((inner.host_port, token.clone(), tag.clone()))
            }
            _ => None,
        }
    }

    /// The held target WITH a live claim on it (F-02). The lease is returned
    /// beside the target so the caller cannot use one without holding the
    /// other, and it must be kept alive for the WHOLE request — through the
    /// last byte of a stream, not merely until the upstream call returns.
    ///
    /// While at least one lease is live the model cannot be evicted by the
    /// idle ticker and cannot be replaced by a different model.
    /// A prediction never waits for work, reloads weights, or joins a busy model.
    pub fn prediction_lease(&self, expected_tag: &str) -> Option<(u16, String, String, RequestLease)> {
        let lease = self.leases.try_acquire_idle()?;
        let inner = self.inner.lock().expect("runtime lock");
        match (&inner.phase, &inner.token, &inner.tag) {
            (Phase::Ready, Some(token), Some(tag)) if tag == expected_tag =>
                Some((inner.host_port, token.clone(), tag.clone(), lease)),
            _ => None,
        }
    }

    pub fn chat_lease(&self, expected_tag: &str) -> Option<(u16, String, String, RequestLease)> {
        // Taken BEFORE the runtime lock: acquiring may wait out a switch, and
        // waiting while holding `inner` would deadlock the switch it waits for.
        let lease = self.leases.acquire();
        let inner = self.inner.lock().expect("runtime lock");
        match (&inner.phase, &inner.token, &inner.tag) {
            (Phase::Ready, Some(token), Some(tag)) if tag == expected_tag => {
                Some((inner.host_port, token.clone(), tag.clone(), lease))
            }
            // `lease` drops here: a request that got no target holds nothing.
            _ => None,
        }
    }

    /// Idle-TTL eviction (LM Studio parity: `jitModelTTL`). Stops the loaded
    /// model when no prompt door has touched it for at least `ttl`. Returns
    /// true when an unload actually happened, so the caller can log the
    /// eviction as an observed event rather than a guess. A runtime that is
    /// not Ready is never "idle" — starting and error states are lifecycle
    /// questions, not idleness.
    pub fn stop_if_idle(&self, ttl: Duration) -> bool {
        let Some(observation) = self.idle_observation(ttl) else {
            return false;
        };
        self.evict_if_still_idle(ttl, observation)
    }

    /// The cheap look, taken WITHOUT the exclusive switch right: is the model
    /// that is loaded right now idle and evictable? Returns which model, and
    /// which operation loaded it, so the decision can be checked against
    /// reality again once the right to act on it has actually been won.
    pub(super) fn idle_observation(&self, ttl: Duration) -> Option<IdleObservation> {
        // F-02: work in flight is not idleness, whatever the clock says.
        {
            let state = self
                .leases
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.active > 0 || !state.rounds.is_empty() {
                return None;
            }
            match state.last_activity {
                Some(last_activity) if last_activity.elapsed() >= ttl => {}
                _ => return None,
            }
        }
        let inner = self.inner.lock().expect("runtime lock");
        if !matches!(inner.phase, Phase::Ready) {
            return None;
        }
        Some(IdleObservation {
            tag: inner.tag.clone(),
            operation: inner.operation,
        })
    }

    /// Act on that observation — but only after proving it is still true (D1,
    /// 14.2).
    ///
    /// Winning `switch_gate` can take arbitrarily long: a switch that was
    /// already draining holds it for up to the drain deadline. In that time the
    /// model that was observed as idle can have been replaced by another one,
    /// or a request against it can have started and finished. The old code
    /// re-checked only the lease count and `Phase::Ready`, both of which are
    /// true of a model that has JUST become ready — so a stale observation
    /// about A could unload B.
    ///
    /// Everything is therefore re-read here, immediately before the unload and
    /// with the door already shut: the age, the model's identity, and the
    /// operation that loaded it. The last one is what catches a reload of the
    /// SAME tag, which the tag alone cannot distinguish from the model that was
    /// observed. A model that is genuinely still idle is still unloaded.
    pub(super) fn evict_if_still_idle(&self, ttl: Duration, observation: IdleObservation) -> bool {
        // Close the door and confirm the ledger is empty before unloading. The
        // deadline is zero: an idle eviction never WAITS for work — it simply
        // does not happen while work exists.
        let _gate = self.switch_gate.lock().expect("switch gate");
        let guard = DrainGuard {
            leases: &self.leases,
        };
        if !self.leases.begin_drain(Duration::from_millis(0)) {
            return false;
        }
        // Re-read the clock with new leases already blocked, so this age cannot
        // go stale between here and the unload below.
        {
            let state = self
                .leases
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match state.last_activity {
                Some(last_activity) if last_activity.elapsed() >= ttl => {}
                _ => return false,
            }
        }
        let mut inner = self.inner.lock().expect("runtime lock");
        if !matches!(inner.phase, Phase::Ready) {
            return false;
        }
        if inner.tag != observation.tag || inner.operation != observation.operation {
            // A different model, or the same tag loaded again: whatever is held
            // now was never observed as idle, so it is not this ticker's to
            // unload. The next tick will look at it on its own terms.
            return false;
        }
        stop_locked(&mut inner);
        drop(inner);
        drop(guard);
        true
    }

    /// Start (or switch to) `entry`.
    ///
    /// F-02: a switch requested while requests are in flight against the held
    /// model WAITS for them to finish, bounded by
    /// `CODEVALANCHE_MANAGED_ENGINE_SWITCH_DRAIN_SECONDS` (default 180 s). It
    /// never terminates an active turn: if the deadline passes with work still
    /// running the switch is refused, retryable, and the caller keeps the
    /// model it had. Requests arriving during the drain WAIT rather than being
    /// refused, so a busy model cannot starve the switch either.
    pub fn start(
        &self,
        entry: &CatalogEntry,
        model_store_root: &std::path::Path,
        engine_root: &std::path::Path,
    ) -> Result<(), RuntimeRefusal> {
        self.start_with_settings(
            entry,
            model_store_root,
            engine_root,
            false,
            crate::runtime_settings::capture_runtime_settings(entry),
        )
        .map(|_| ())
    }

    /// `start` for the START OF AN AGENT RUN: the one boundary at which a
    /// changed planning input (Settings › Local Models › Runtime › Default
    /// context) may be applied to a model that is already loaded.
    ///
    /// `start` keeps a held model whatever the user has changed since it was
    /// loaded, and must: it is what every prompt door and a bound request's
    /// reload call, and a run's model window is written into its harness
    /// config for the WHOLE run, so replanning under it would turn its next
    /// request into a `local_engine_instance_changed` refusal. A run that has
    /// not started yet has bound nothing, so this door replans when the held
    /// plan's inputs differ from the current ones.
    ///
    /// Only an IDLE model is replanned. Live leases mean some other turn is
    /// inside a request against the held window right now; waiting for it and
    /// then reloading would still change that run's window under it, merely a
    /// little later. So the drain deadline here is zero and a busy model is
    /// kept as it is (`StartResult::ReplanDeferred`): this run proceeds on the
    /// window that is actually loaded — which the caller reads from the
    /// snapshot, as always — and the new value applies at a later run start
    /// that finds the model idle. Nothing is ever stopped to make room.
    pub fn start_replanning(
        &self,
        entry: &CatalogEntry,
        model_store_root: &std::path::Path,
        engine_root: &std::path::Path,
    ) -> Result<StartResult, RuntimeRefusal> {
        self.start_with_settings(
            entry,
            model_store_root,
            engine_root,
            true,
            crate::runtime_settings::capture_runtime_settings(entry),
        )
    }

    /// L1's command boundary may supply its already frozen settings result.
    /// Existing direct/bound callers capture once through start/start_replanning.
    pub(crate) fn start_with_settings(
        &self,
        entry: &CatalogEntry,
        model_store_root: &std::path::Path,
        engine_root: &std::path::Path,
        replan: bool,
        captured: Result<crate::runtime_settings::RuntimeSettingsSnapshot, RuntimeRefusal>,
    ) -> Result<StartResult, RuntimeRefusal> {
        let inputs = planning_inputs_from_snapshot(entry, captured);
        // A held warm instance keeps its accepted plan even if saved settings
        // are now unavailable. If a concurrent stop makes preparation necessary,
        // the same frozen error is refused by prepare_launch_with_inputs.
        if replan || !self.holds(&entry.tag) {
            inputs.validate()?;
        }
        let key = inputs.key.clone();
        self.start_prepared_with(
            &entry.tag,
            &entry.label,
            handshake_deadline(),
            Some(key),
            replan,
            |host_port, cancelled| {
                prepare_launch_with_inputs(
                    entry,
                    model_store_root,
                    engine_root,
                    host_port,
                    true,
                    &inputs,
                    cancelled,
                )
            },
        )
    }

    /// Whether the held model was planned from `entry`'s CURRENT planning
    /// inputs. `None` when `entry` is not the model that is loaded and ready,
    /// or when the held load did not state its inputs. A read-only hint for
    /// the status door: the decision itself is re-taken under the switch gate
    /// by `start_replanning`.
    pub fn planning_inputs_current(&self, entry: &CatalogEntry) -> Option<bool> {
        let current = planning_key(entry);
        let inner = self.inner.lock().expect("runtime lock");
        if inner.tag.as_deref() != Some(entry.tag.as_str()) || !matches!(inner.phase, Phase::Ready)
        {
            return None;
        }
        inner.planning_inputs.as_ref().map(|_| matches_held_plan(&inner, &current))
    }

    /// `start` with the LAUNCH SHAPE injected (D1 test seam), planning inputs
    /// unstated and never replanning — the shape every existing runtime test
    /// exercises.
    #[cfg(test)]
    pub(super) fn start_prepared(
        &self,
        tag: &str,
        label: &str,
        handshake_deadline: Duration,
        prepare: impl FnOnce(u16) -> Result<PreparedStart, RuntimeRefusal>,
    ) -> Result<(), RuntimeRefusal> {
        self.start_prepared_with(tag, label, handshake_deadline, None, false, |port, _| prepare(port))
            .map(|_| ())
    }

    /// Everything that makes a start a start — the already-loaded fast path,
    /// the one-switch-at-a-time gate, the drain that refuses rather than kills
    /// an active turn — lives here; only the command, the artifact lease and
    /// the launch-plan file come from the caller. Production passes
    /// `prepare_launch`; a runtime test passes a fake child it spawned itself,
    /// which is how the silent-child and late-handshake cases below are proved
    /// against THIS code rather than against a model of it.
    ///
    /// `planning_inputs` is recorded on the load this call begins. With
    /// `replan`, a held model whose recorded inputs differ from these is not
    /// "already loaded": the switch path runs for it, with a ZERO drain
    /// deadline (see `start_replanning` for why a busy model is kept rather
    /// than waited for).
    pub(super) fn start_prepared_with(
        &self,
        tag: &str,
        label: &str,
        handshake_deadline: Duration,
        planning_inputs: Option<String>,
        replan: bool,
        prepare: impl FnOnce(u16, &AtomicBool) -> Result<PreparedStart, RuntimeRefusal>,
    ) -> Result<StartResult, RuntimeRefusal> {
        // What the held model is to this request: not held (`None`), held and
        // usable as it is (`Some(false)`), or held but planned from inputs the
        // user has since changed, which only a replanning start acts on.
        let held = |inner: &mut Inner| -> Option<bool> {
            if inner.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_)))) {
                return None;
            }
            if inner.tag.as_deref() != Some(tag) || !matches!(inner.phase, Phase::Ready) {
                return None;
            }
            Some(replan && planning_inputs.as_deref().is_some_and(|key| !matches_held_plan(inner, key)))
        };
        // Fast path, no drain: the model asked for is already the one loaded.
        if held(&mut self.inner.lock().expect("runtime lock")) == Some(false) {
            return Ok(StartResult::AlreadyLoaded);
        }
        // One switch at a time; two tags draining at once would each see the
        // other's requests and neither would ever start.
        let _gate = self.switch_gate.lock().expect("switch gate");
        let stale = match held(&mut self.inner.lock().expect("runtime lock")) {
            // Another requester replanned it while this one waited at the gate.
            Some(false) => return Ok(StartResult::AlreadyLoaded),
            Some(true) => true,
            None => false,
        };
        let guard = DrainGuard {
            leases: &self.leases,
        };
        let drain_deadline = if stale {
            Duration::ZERO
        } else {
            switch_drain_deadline()
        };
        if !self.leases.begin_drain(drain_deadline) {
            if stale {
                // Busy: keep the held window for now. The guard reopens the
                // door on return, so no request waited on this attempt.
                return Ok(StartResult::ReplanDeferred);
            }
            return Err(RuntimeRefusal {
                http_status: 503,
                code: "codevalanche_engine_switch_busy",
                message: format!(
                    "{label} is still answering a request, so the switch waited instead of ending it; \
                     nothing was stopped. Try again once that turn finishes."
                ),
            });
        }
        let result = self.start_child(tag, planning_inputs, handshake_deadline, prepare);
        drop(guard);
        result.map(|()| StartResult::Loaded)
    }

    /// The spawn and the wait, with the ledger already drained and the door
    /// held shut by the caller's `DrainGuard` (D1, 14.1).
    ///
    /// THREE PHASES, deliberately. `begin_start` takes the observational lock
    /// only for as long as a spawn takes; the handshake — the one step whose
    /// duration belongs to somebody else's process — waits with no lock held;
    /// `commit_start` takes the lock again to publish, and only if the
    /// operation it began is still the current one. That is what makes Status
    /// answerable and Stop effective while a model is loading, and what stops a
    /// startup line that arrives after a Stop from resurrecting the model.
    pub(super) fn start_child(
        &self,
        tag: &str,
        planning_inputs: Option<String>,
        handshake_deadline: Duration,
        prepare: impl FnOnce(u16, &AtomicBool) -> Result<PreparedStart, RuntimeRefusal>,
    ) -> Result<(), RuntimeRefusal> {
        let (operation, handshake) = self.begin_start_with(tag, planning_inputs, prepare)?;
        self.await_handshake(operation, handshake, handshake_deadline)
    }

    /// Phase one: spawn, contain, own. Returns the operation identity the rest
    /// of the start is fenced by, and the channel the startup line will arrive
    /// on. The lock is released when this returns.
    #[cfg(test)]
    pub(super) fn begin_start(
        &self,
        tag: &str,
        prepare: impl FnOnce(u16) -> Result<PreparedStart, RuntimeRefusal>,
    ) -> Result<(u64, std::sync::mpsc::Receiver<HandshakeRead>), RuntimeRefusal> {
        self.begin_start_with(tag, None, |port, _| prepare(port))
    }

    pub(super) fn begin_start_with(
        &self,
        tag: &str,
        planning_inputs: Option<String>,
        prepare: impl FnOnce(u16, &AtomicBool) -> Result<PreparedStart, RuntimeRefusal>,
    ) -> Result<(u64, std::sync::mpsc::Receiver<HandshakeRead>), RuntimeRefusal> {
        let cancelled = Arc::new(AtomicBool::new(false));
        let (operation, host_port) = {
            let mut inner = self.inner.lock().expect("runtime lock");
            // Stop the previous engine before preparation measures free resources.
            stop_locked(&mut inner);
            inner.operation += 1;
            inner.phase = Phase::Starting;
            inner.preparing = Some(cancelled.clone());
            inner.tag = Some(tag.to_string());
            // Tentative input for the start decision. Successful preparation
            // replaces it with the identity of the inputs actually consumed.
            inner.planning_inputs = planning_inputs;
            inner.started_at = Some(crate::iso8601_utc_ms(crate::now_ms().unwrap_or(0)));
            inner.ready_at = None;
            (inner.operation, inner.host_port)
        };
        // Artifact parsing/hashing can take minutes. Status and Stop must remain
        // available, and Stop fences both successful and failed preparation.
        let prepared = prepare(host_port, &cancelled);
        let mut inner = self.inner.lock().expect("runtime lock");
        if inner.operation != operation {
            return Err(start_cancelled_refusal());
        }
        inner.preparing = None;
        let PreparedStart {
            command,
            artifact_lease,
            runtime_lease,
            applied_context,
            consumed_planning_inputs,
        } = match prepared {
            Ok(prepared) => prepared,
            Err(refusal) => {
                // Preparation never owned a child. Preserve the stopped state
                // after a refusal so the unadmitted artifact remains deletable.
                stop_locked(&mut inner);
                return Err(refusal);
            }
        };
        inner.planning_inputs = consumed_planning_inputs;
        inner.applied_context = applied_context;
        inner.started_at = Some(crate::iso8601_utc_ms(crate::now_ms().unwrap_or(0)));
        inner.ready_at = None;
        inner.stderr_tail = Arc::new(Mutex::new(Vec::new()));
        inner.telemetry = Arc::new(Mutex::new(LiveTelemetry::default()));

        let host_exe = command.get_program().to_string_lossy().to_string();
        let (mut child, job) =
            match codevalanche_engine_control::contained_spawn::spawn(&command) {
                Ok(owned) => owned,
                Err(error) => {
                    inner.phase = Phase::Error {
                        code: "codevalanche_engine_host_spawn_failed".into(),
                        message: error.to_string(),
                    };
                    return Err(RuntimeRefusal {
                        http_status: 503,
                        code: "codevalanche_engine_host_spawn_failed",
                        message: format!("spawning owned {host_exe}: {error}"),
                    });
                }
            };

        // Stderr tail, unconditional — the 0.1.34 lesson: a dead child with
        // discarded stderr is an undiagnosable dead end.
        let tail = Arc::clone(&inner.stderr_tail);
        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let mut tail = tail.lock().expect("stderr tail");
                    tail.push(line);
                    if tail.len() > 8 {
                        tail.remove(0);
                    }
                }
            });
        }

        // OWNED FROM HERE, before the handshake rather than after it. This is
        // what makes a load cancellable: `stop`, `stop_model` and `recover`
        // tear down exactly this slot, so they can end a start that has not
        // finished instead of queueing behind it.
        let stdout = child.stdout.take().expect("piped stdout");
        inner.child = Some(child);
        inner.job = Some(job);
        inner.artifact_lease = artifact_lease;
        inner.runtime_lease = runtime_lease;

        // The blocking read lives on its own thread, which is what turns the
        // deadline below into a real one: a child that is alive and silent
        // parks THAT thread and nothing else. Closing the child ends the read,
        // so the deadline and Stop share one mechanism.
        let (finished, handshake) = std::sync::mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let _ = finished.send(read_handshake(stdout));
        });
        Ok((operation, handshake))
    }

    /// Phase two: wait WITHOUT the observational lock, bounded and cancellable.
    ///
    /// The short poll is not impatience: between polls it checks the two things
    /// a blocking pipe read can never see — that the child died, and that this
    /// operation was cancelled — and it takes the lock for only as long as
    /// those two checks take.
    pub(super) fn await_handshake(
        &self,
        operation: u64,
        handshake: std::sync::mpsc::Receiver<HandshakeRead>,
        budget: Duration,
    ) -> Result<(), RuntimeRefusal> {
        let deadline = Instant::now() + budget;
        let outcome = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break StartOutcome::TimedOut;
            }
            match handshake.recv_timeout(remaining.min(HANDSHAKE_POLL)) {
                Ok(Ok(startup)) => {
                    break StartOutcome::Ready(startup)
                }
                Ok(Err(message)) => break StartOutcome::Failed(message),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    break StartOutcome::Failed(
                        "the engine host startup reader ended without an answer".to_string(),
                    )
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    let mut inner = self.inner.lock().expect("runtime lock");
                    if inner.operation != operation {
                        break StartOutcome::Cancelled;
                    }
                    match inner.child.as_mut() {
                        Some(child) => {
                            if let Ok(Some(status)) = child.try_wait() {
                                break StartOutcome::Failed(format!(
                                    "the engine host exited before its startup line ({status})"
                                ));
                            }
                        }
                        // The slot emptied without the operation changing: only
                        // the liveness check in `snapshot` does that, and it
                        // records why it did.
                        None => {
                            break StartOutcome::Failed(match &inner.phase {
                                Phase::Error { message, .. } => message.clone(),
                                _ => "the engine host is no longer owned by this start".to_string(),
                            })
                        }
                    }
                }
            }
        };
        self.commit_start(operation, outcome)
    }

    /// Phase three: publish, but only for the operation that is still current.
    pub(super) fn commit_start(
        &self,
        operation: u64,
        outcome: StartOutcome,
    ) -> Result<(), RuntimeRefusal> {
        let mut inner = self.inner.lock().expect("runtime lock");
        if inner.operation != operation || matches!(outcome, StartOutcome::Cancelled) {
            // A Stop (or a later switch) ended this operation while the
            // handshake was outstanding. Whatever arrived afterwards is an
            // answer to a question nobody is asking: it publishes nothing, and
            // the child it belonged to was already closed by whoever cancelled.
            return Err(start_cancelled_refusal());
        }
        match outcome {
            StartOutcome::Ready(Handshake { token, receipt, backing_pid, remaining_stdout }) => {
                if inner.applied_context.is_some() && receipt.is_none() {
                    abandon_start_locked(
                        &mut inner,
                        "execution_receipt_missing",
                        "The managed host did not provide observed startup capacity.",
                    );
                    return Err(RuntimeRefusal {
                        http_status: 422,
                        code: "execution_receipt_missing",
                        message: "The managed host did not provide observed startup capacity."
                            .into(),
                    });
                }
                if let Some(receipt) = receipt {
                    let accepted = receipt["accepted"]["contextPerSlot"].as_u64();
                    let Some(observed) = receipt["observed"]["contextPerSlot"]
                        .as_u64()
                        .filter(|n| *n > 0 && Some(*n) == accepted)
                    else {
                        abandon_start_locked(
                            &mut inner,
                            "execution_receipt_invalid",
                            "Observed capacity does not match accepted capacity.",
                        );
                        return Err(RuntimeRefusal {
                            http_status: 422,
                            code: "execution_receipt_invalid",
                            message: "Observed capacity does not match accepted capacity.".into(),
                        });
                    };
                    if let Some(context) = inner.applied_context.as_mut() {
                        if context.context_window_tokens != observed {
                            if let Some(info) = context.observation.as_mut() {
                                info.equivalent_speed_key = None;
                            }
                        }
                        context.context_window_tokens = observed;
                    }
                    inner.published_capacities.remember(&receipt);
                    inner.execution_receipt = Some(receipt);
                }
                // Keep draining stdout so the child never blocks on a full pipe.
                std::thread::spawn(
                    move || {
                        for _ in remaining_stdout.lines().map_while(Result::ok) {}
                    },
                );
                inner.token = Some(token);
                inner.phase = Phase::Ready;
                #[cfg(windows)]
                if let (Some(pid), Some(context)) = (backing_pid, inner.applied_context.as_ref()) {
                    observe_gpu(pid, context, Arc::downgrade(&inner.telemetry));
                }
                #[cfg(not(windows))]
                let _ = backing_pid;
                inner.ready_at = Some(crate::iso8601_utc_ms(crate::now_ms().unwrap_or(0)));
                // The idle clock starts at readiness, so a model nobody ever
                // prompts is still evictable.
                self.leases.touch();
                Ok(())
            }
            StartOutcome::Cancelled => Err(start_cancelled_refusal()),
            StartOutcome::TimedOut => {
                let message = with_stderr_tail(
                    &inner,
                    "the engine host did not print its startup line within the deadline",
                );
                abandon_start_locked(
                    &mut inner,
                    "codevalanche_engine_host_handshake_timeout",
                    &message,
                );
                Err(RuntimeRefusal {
                    http_status: 503,
                    code: "codevalanche_engine_host_handshake_timeout",
                    message,
                })
            }
            StartOutcome::Failed(reason) => {
                // COR-W: stdout can close a moment before the stderr reader
                // has the child's last lines, and those lines are the reason.
                // The reader holds the other handle on the tail until stderr
                // ends; wait a bounded moment for it.
                let settle = Instant::now() + Duration::from_millis(750);
                while Arc::strong_count(&inner.stderr_tail) > 1 && Instant::now() < settle {
                    std::thread::sleep(Duration::from_millis(10));
                }
                let message = with_stderr_tail(&inner, &reason);
                // COR-W: a load llama-server refused for a reason the person
                // can act on (an architecture this build lacks, a truncated
                // file, no memory) says that reason, not "could not start".
                let (code, message) = match super::load_failure::classify(&message) {
                    Some((code, sentence)) => (code, sentence),
                    None => ("codevalanche_engine_host_not_ready", message),
                };
                abandon_start_locked(&mut inner, code, &message);
                Err(RuntimeRefusal {
                    http_status: 503,
                    code,
                    message,
                })
            }
        }
    }

    /// The EXPLICIT stop: the user (or process shutdown) asked, so it happens
    /// now. Unlike a switch or an idle eviction this does not wait for leases —
    /// a stop that a running request could postpone is not a stop.
    pub fn stop(&self) {
        let mut inner = self.inner.lock().expect("runtime lock");
        stop_locked(&mut inner);
        self.leases.invalidate_rounds();
    }

    /// A model-row Stop names the model the user selected. Revalidate that
    /// identity under the same lock as shutdown so a stale row cannot stop a
    /// different model that another request loaded in the meantime.
    pub fn stop_model(&self, expected_tag: &str) -> Result<(), RuntimeRefusal> {
        let mut inner = self.inner.lock().expect("runtime lock");
        if let Some(current_tag) = inner.tag.as_deref() {
            if current_tag != expected_tag {
                return Err(RuntimeRefusal {
                    http_status: 409,
                    code: "codevalanche_engine_stop_model_mismatch",
                    message: format!(
                        "The selected model {expected_tag} is no longer loaded. \
                         The current model {current_tag} was not stopped."
                    ),
                });
            }
        }
        stop_locked(&mut inner);
        self.leases.invalidate_rounds();
        Ok(())
    }

    pub fn recover(&self) {
        let mut inner = self.inner.lock().expect("runtime lock");
        stop_locked(&mut inner);
        self.leases.invalidate_rounds();
    }
}

/// The drain deadline a switch honours, from the environment or the default.
/// A zero value means "do not wait", which restores the pre-F-02 behaviour for
/// anyone who deliberately asks for it; it is never the default.
/// The handshake budget a start honours, from the environment or the default.
///
/// CONFIGURABLE ON PURPOSE (D1): the 120 s product default is right for a 27 GB
/// GGUF on a slow disk and useless for a test, which must prove the deadline is
/// REAL in milliseconds rather than wait two minutes per case. Milliseconds is
/// the unit so a test can ask for 300 ms; a malformed value falls back to the
/// default rather than silently disarming the deadline.
pub(super) fn handshake_deadline() -> Duration {
    match read_env("CODEVALANCHE_MANAGED_ENGINE_HANDSHAKE_DEADLINE_MS") {
        Some(raw) => match raw.parse::<u64>() {
            Ok(0) => DEFAULT_HANDSHAKE_DEADLINE,
            Ok(milliseconds) => Duration::from_millis(milliseconds),
            Err(_) => DEFAULT_HANDSHAKE_DEADLINE,
        },
        None => DEFAULT_HANDSHAKE_DEADLINE,
    }
}

pub(super) fn switch_drain_deadline() -> Duration {
    match read_env("CODEVALANCHE_MANAGED_ENGINE_SWITCH_DRAIN_SECONDS") {
        Some(raw) => match raw.parse::<u64>() {
            Ok(seconds) => Duration::from_secs(seconds),
            Err(_) => DEFAULT_SWITCH_DRAIN,
        },
        None => DEFAULT_SWITCH_DRAIN,
    }
}

/// LAI-04: stop the supervised tree inside the 5 s the product promises.
///
/// The polite `/shutdown` (which is what makes the host reap llama-server and
/// release its memory) and the wait on the child now run at the SAME TIME. The
/// previous shape spent a 3 s HTTP timeout and then a further 3 s watching the
/// child, so a loaded model measured 6,742 ms end to end. Here the request goes
/// out on its own thread while this one watches the process, the whole thing is
/// bounded by one 2.5 s budget, and kill is the backstop — with the job object
/// closing over anything either step missed, exactly as before. Memory release
/// is preserved: the polite request still goes first and is what the host acts
/// on; kill only happens if it did not work in time.
pub(super) fn stop_locked(inner: &mut Inner) {
    if let Some(cancelled) = inner.preparing.take() {
        cancelled.store(true, Ordering::Release);
    }
    let polite = match (inner.token.clone(), inner.child.is_some()) {
        (Some(token), true) => {
            let host_port = inner.host_port;
            Some(std::thread::spawn(move || {
                let agent = ureq::AgentBuilder::new()
                    .timeout(POLITE_SHUTDOWN_TIMEOUT)
                    .build();
                let _ = agent
                    .post(&format!("http://127.0.0.1:{host_port}/shutdown"))
                    .set("Authorization", &format!("Bearer {token}"))
                    .call();
            }))
        }
        _ => None,
    };
    if let Some(mut child) = inner.child.take() {
        // The budget exists to give a POLITE shutdown time to work. A child
        // that is still starting has no token yet, so no polite request was
        // sent and there is nothing to wait for: it has not bound its socket,
        // has no engine to reap and nothing to flush. Waiting 2.5 s for an
        // answer to a question nobody asked is exactly what made Stop feel
        // ineffective while a model was loading (D1, 14.1).
        let deadline = match polite {
            Some(_) => Instant::now() + SHUTDOWN_BUDGET,
            None => Instant::now(),
        };
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
            }
        }
    }
    // The polite thread is detached rather than joined: its answer is not
    // needed once the child is gone, and joining it would put the HTTP timeout
    // back into the critical path this budget exists to bound.
    drop(polite);
    // Dropped AFTER the polite shutdown and the direct kill: closing the last
    // job handle is the kill-on-close backstop that terminates anything the
    // host's own reaping missed (the orphaned-llama-server incident class).
    inner.job = None;
    inner.artifact_lease = None;
    inner.runtime_lease = None;
    inner.token = None;
    inner.tag = None;
    inner.applied_context = None;
    inner.execution_receipt = None;
    inner.phase = Phase::Stopped;
    inner.ready_at = None;
    // A stop ENDS whatever operation was current, including a start that has
    // not finished handshaking. The start's own commit checks this number, so
    // advancing it here is what prevents a startup line that arrives after the
    // stop from publishing a model this process no longer owns.
    inner.operation += 1;
}

/// End a start that will not become ready: terminate the child this process
/// owns, close its job — which reaps anything the half-started host already
/// spawned — and record WHY under its own code.
///
/// This is deliberately NOT `stop_locked`. A load that timed out and a load the
/// user stopped are different facts, and neither one is a confirmed
/// `installed_stopped`: the tag stays so the snapshot can still say which model
/// failed, and the phase is an error that names the reason.
pub(super) fn abandon_start_locked(inner: &mut Inner, code: &str, message: &str) {
    if let Some(mut child) = inner.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    inner.job = None;
    inner.artifact_lease = None;
    inner.runtime_lease = None;
    inner.token = None;
    inner.ready_at = None;
    inner.phase = Phase::Error {
        code: code.to_string(),
        message: message.to_string(),
    };
}

/// The 0.1.34 lesson applied once, at the single place a start reports failure.
pub(super) fn with_stderr_tail(inner: &Inner, reason: &str) -> String {
    let tail = codevalanche_engine_control::diagnostic::strip_ansi_csi(
        &inner.stderr_tail.lock().expect("stderr tail").join(" | "),
    );
    if tail.is_empty() {
        reason.to_string()
    } else {
        format!("{reason}; stderr: {tail}")
    }
}

pub(super) fn start_cancelled_refusal() -> RuntimeRefusal {
    RuntimeRefusal {
        http_status: 409,
        code: "codevalanche_engine_start_cancelled",
        message: "the model load was stopped before the engine host finished starting; \
                  nothing was left running."
            .to_string(),
    }
}

/// What the idle ticker saw before it queued for the exclusive switch right.
/// It is a claim about a specific loaded model, not about "the runtime", and it
/// is only actionable while that is still the model in place.
pub(super) struct IdleObservation {
    pub(super) tag: Option<String>,
    pub(super) operation: u64,
}

/// What a start's wait ended with. Only `Ready` may publish, and only for an
/// operation that is still the current one.
pub(super) enum StartOutcome {
    Ready(Handshake),
    Failed(String),
    TimedOut,
    Cancelled,
}

pub(super) struct Handshake {
    token: String,
    receipt: Option<Value>,
    backing_pid: Option<u32>,
    remaining_stdout: BufReader<ChildStdout>,
}

pub(super) type HandshakeRead = Result<Handshake, String>;

fn backing_pid(startup: &Value) -> Option<u32> {
    let pid = u32::try_from(startup["backingEnginePid"].as_u64()?).ok()?;
    if pid == 0 { return None; }
    if let Some(slots) = startup.get("backingEngines") {
        let [slot] = slots.as_array()?.as_slice() else { return None };
        if slot["pid"].as_u64() != Some(u64::from(pid)) { return None; }
    }
    Some(pid)
}

/// Read the startup line. BLOCKING on purpose, and on a thread of its own.
///
/// The deadline that used to live here was a lie: it was checked BEFORE a
/// blocking `read_line`, so a child that stayed alive and silent was waited for
/// indefinitely no matter what the budget said. There is no portable way to put
/// a timeout on a pipe read, so the budget belongs to the caller instead —
/// `await_handshake` owns it, and the way either a deadline or a Stop ends this
/// read is by closing the child, which is the same mechanism for both.
pub(super) fn read_handshake(stdout: ChildStdout) -> HandshakeRead {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => {
                return Err("the engine host closed stdout before its startup line".to_string());
            }
            Ok(_) => {
                if let Ok(value) = serde_json::from_str::<Value>(line.trim()) {
                    if let Some(token) = value.get("authToken").and_then(Value::as_str) {
                        return Ok(Handshake {
                            token: token.to_string(),
                            receipt: value.get("executionReceipt").filter(|r| !r.is_null()).cloned(),
                            backing_pid: backing_pid(&value),
                            remaining_stdout: reader,
                        });
                    }
                }
            }
            Err(error) => return Err(format!("reading the engine host startup line: {error}")),
        }
    }
}

/// Observe only the exact backing process named in the accepted startup
/// handshake. Holding a process handle disambiguates exit and PID reuse.
/// The observer never owns the model or prolongs its lifetime.
#[cfg(windows)]
fn observe_gpu(pid: u32, context: &AppliedModelContext, telemetry: std::sync::Weak<Mutex<LiveTelemetry>>) {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

    let Some(observation) = context.observation.as_ref() else { return };
    let Some(adapter) = observation.adapter else { return };
    // SAFETY: A scalar PID and non-inheritable SYNCHRONIZE access suffice
    // for waiting. An absent or inaccessible process yields a null handle.
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    if handle.is_null() { return; }
    // SAFETY: OpenProcess returned a real, non-null, CloseHandle-compatible
    // handle. Ownership transfers once, including if thread creation fails.
    let process = unsafe { OwnedHandle::from_raw_handle(handle) };
    let learning = observation.learning.clone();
    let tokens = context.context_window_tokens;
    let _ = std::thread::Builder::new()
        .name("codevalanche-vram-observer".into())
        .spawn(move || {
            // SAFETY: The thread owns the process handle with SYNCHRONIZE
            // access for the entire wait. No other code can close it.
            let alive = |ms| unsafe { WaitForSingleObject(process.as_raw_handle(), ms) == WAIT_TIMEOUT };
            if !alive(2000) { return; }
            let Some([dedicated, shared]) = adapter.process(pid) else { return };
            let Some(telemetry) = telemetry.upgrade() else { return };
            if !alive(0) { return; }
            if let Ok(mut t) = telemetry.lock() {
                t.vram_dedicated_bytes = Some(dedicated);
                t.vram_shared_bytes = Some(shared);
            }
            // Shared usage can be transient. Only learn a persistent signal
            // from a supported load, never from Off or a different process.
            let Some((root, gpu, digest, capacity)) = learning else { return };
            let direction = |shared| super::planning::pressure_direction(
                shared, adapter.dedicated().unwrap_or(0), capacity);
            let first = direction(shared);
            if dedicated == 0 || first == 0 || !alive(1000) { return; }
            let Some([dedicated, shared]) = adapter.process(pid) else { return };
            if dedicated > 0 && direction(shared) == first && alive(0) {
                super::planning::record_observed_vram_spill(
                    &root, &gpu, &digest, tokens, dedicated, shared, first,
                );
            }
        });
}

#[cfg(test)]
mod gpu_observer_tests {
    use super::*;

    #[test]
    fn accept_only_a_single_valid_backing_pid_from_the_host() {
        assert_eq!(backing_pid(&json!({"backingEnginePid":123,"backingEngines":[{"pid":123}]})), Some(123));
        assert_eq!(backing_pid(&json!({"backingEnginePid":123})), Some(123));
        for startup in [
            json!({"pid":123}), json!({"backingEnginePid":0}), json!({"backingEnginePid":-1}),
            json!({"backingEnginePid":4294967296u64}), json!({"backingEnginePid":"123"}),
            json!({"backingEnginePid":123, "backingEngines":[{"pid":124}]}),
            json!({"backingEnginePid":123, "backingEngines":[{"pid":123},{"pid":124}]}),
        ] {
            assert_eq!(backing_pid(&startup), None);
        }
    }
}
