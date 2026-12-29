//! Access, activation and offline answers of the mobile bridge authority.

use super::*;

impl MobileBridgeAuthorityImpl {
    /// ON in memory, or held dormant by the phone companion flag. An account
    /// change must close both: a decision made under one account may not
    /// wake up under the next one when the flag comes back.
    pub(super) fn holds_access_decision(&self) -> bool {
        self.core.access_enabled.load(Ordering::SeqCst)
            || self.core.suspended_by_feature_gate.load(Ordering::SeqCst)
    }

    /// Recheck only the mode that owns this listener.
    ///
    /// Read on every call (one small file read), so the Settings switch takes
    /// effect at the next call without a restart; the switch itself makes one
    /// `getState` call right after saving for exactly this reason. Off, a
    /// running transport is suspended WITHOUT persisting anything; on again, a
    /// suspended durable decision is brought back through the normal start path.
    pub(super) fn apply_bridge_feature_gate(&self) -> bool {
        if self.core.config.mode.enabled(&self.core.config.user_data_path) {
            if self
                .core
                .suspended_by_feature_gate
                .swap(false, Ordering::SeqCst)
            {
                resume_after_feature_gate(&self.core);
            }
            true
        } else {
            suspend_for_feature_gate(&self.core);
            false
        }
    }

    /// Whether the owner's transport decision is currently ON.
    ///
    /// Host-only, for the acceptance probes and the boot log: the renderer
    /// reads `accessEnabled` off the state envelope like everything else.
    pub fn access_enabled(&self) -> bool {
        self.core.access_enabled.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(super) fn set_after_call_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut target) = self.after_call_hook.lock() {
            *target = Some(hook);
        }
    }

    #[cfg(test)]
    pub(super) fn set_after_stop_publication_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut target) = self.after_stop_publication_hook.lock() {
            *target = Some(hook);
        }
    }

    /// Which account this bridge could speak for, stated rather than assumed.
    ///
    /// The local desktop owns delegation through its existing private proxy.
    /// The public value describes local ownership, not a fabricated user:
    /// the proxy resolves the current Accounts/Guest session on each request.
    fn delegation(&self) -> &'static str {
        if crate::proxy::host_capability_for_origin(&self.core.config.sidecar_origin).is_some()
            || self.core.config.session_secret.is_some()
        {
            "local-owner"
        } else {
            "unavailable"
        }
    }

    /// Carry a trial deadline forward to the pairing code the owner just minted.
    ///
    /// Never backwards: a second code with a shorter life must not shorten a
    /// window already granted, and this may not turn a durable decision into a
    /// trial — only a trial already in force moves.
    pub(super) fn extend_temporary_activation(&self, expires_at_ms: u64) {
        let extended = {
            let Ok(mut held) = self.core.temporary_activation.lock() else {
                return;
            };
            match *held {
                Some(activation) if activation.expires_at_ms < expires_at_ms => {
                    let moved = TemporaryActivation {
                        expires_at_ms,
                        generation: activation.generation,
                    };
                    *held = Some(moved);
                    Some(moved)
                }
                _ => None,
            }
        };
        if let Some(moved) = extended {
            write_access_decision(&self.core.settings_path, true, Some(moved.expires_at_ms));
            // The previous watch sees an activation that is no longer its own and
            // exits; this one owns the new deadline.
            spawn_temporary_activation_watch(&self.core, moved);
        }
    }

    /// Whether the standing decision is a trial, and when it runs out.
    ///
    /// Published as a field rather than inferred by the renderer: "access is on
    /// and no device is paired" is ALSO what an owner who revoked their last
    /// phone looks like, and that decision is durable. The card reflects this; it
    /// owns no part of the lifetime.
    fn access_activation(&self) -> display_receipts::AccessActivation {
        match self
            .core
            .temporary_activation
            .lock()
            .ok()
            .and_then(|held| *held)
            .filter(|_| self.core.access_enabled.load(Ordering::SeqCst))
        {
            Some(activation) => display_receipts::AccessActivation { temporary: true, expires_at: Some(activation.expires_at_ms) },
            None => display_receipts::AccessActivation { temporary: false, expires_at: None },
        }
    }

    /// The state envelope for a bridge that is not answering.
    ///
    /// Every key the contract requires is present, and the values are the ones
    /// that are actually true of a bridge with no socket: nothing advertised,
    /// no pairing possible. The device counts are NOT zeroed — they are read
    /// off the registry, because "remote is off" and "no phone is paired" are
    /// different facts and the card has to be able to show the first without
    /// implying the second.
    pub(super) fn offline_state(
        &self,
        status: &str,
        error: Option<&str>,
        detail: Option<&str>,
    ) -> Value {
        let devices = read_device_registry(&registry_path(&self.core.config.user_data_path));
        // With no answering host there is no LAN listener. The persisted
        // access choice and the number of devices are independent of that.
        let mut state = json!(display_receipts::MobileState {
            ok: !matches!(status, "error" | "blocked"),
            status: status.to_owned(),
            access_enabled: self.core.access_enabled.load(Ordering::SeqCst),
            access_activation: self.access_activation(),
            delegation: self.delegation(),
            port: self.core.port,
            endpoints: Vec::new(),
            device_count: devices.len(),
            last_audit_at: None,
            transport: "lan",
            bound_host: "127.0.0.1",
            pairing: "requires_tls",
        });
        if let Some(error) = error {
            state["error"] = json!(error);
            if let Some(detail) = detail {
                state["errorDetail"] = json!(detail);
            }
        }
        state
    }

    /// The refusal a method other than `getState` gets while the host is absent.
    pub(super) fn offline_refusal() -> Value {
        json!({ "ok": false, "error": "bridge_not_ready" })
    }

    /// The status word for a transport with no answering host.
    pub(super) fn offline_status(
        slot: &Slot,
    ) -> (&'static str, Option<&'static str>, Option<String>) {
        match slot {
            Slot::Disabled => ("disabled", None, None),
            Slot::Starting | Slot::Calling(_) => ("starting", None, None),
            Slot::Blocked { error, detail } => ("blocked", Some(*error), detail.clone()),
            Slot::Stopped { error, detail } => ("error", Some(*error), detail.clone()),
            Slot::Ready(_) => ("ready", None, None),
        }
    }

    pub(super) fn answer_offline(
        &self,
        path: &str,
        status: &str,
        error: Option<&str>,
        detail: Option<&str>,
    ) -> Value {
        match path {
            "mobileBridge.getState" => self.offline_state(status, error, detail),
            // THE REGISTRY IS NOT THE TRANSPORT. Listing what is paired is a
            // read of a file this shell owns, and it answers with the transport
            // off — otherwise "disable remote access" would also mean "lose the
            // list you revoke from", which is the opposite of the guarantee.
            "mobileBridge.listDevices" => {
                match read_paired_devices(&registry_path(&self.core.config.user_data_path)) {
                    Ok(devices) => json!({ "ok": true, "devices": devices }),
                    // Never "no devices": a paired phone is still paired.
                    Err(_) => Self::offline_refusal(),
                }
            }
            _ => Self::offline_refusal(),
        }
    }

    /// Run one registry method on a short-lived host that never listens.
    ///
    /// Returns `None` when no such host could be run at all — no Rust host
    /// factory, or a transport start already holding the spawn slot —
    /// and the caller then answers with the ordinary refusal rather than
    /// inventing a result.
    pub(super) fn answer_from_registry_host(&self, path: &str, params: Value) -> Option<Value> {
        let (method, _) = frame_for(path, &params)?;
        let config = &self.core.config;
        let lease = StartLease {
            stopping: Arc::clone(&self.core.stopping),
            generation: Arc::clone(&self.core.start_generation),
            mine: self.core.start_generation.load(Ordering::SeqCst),
        };
        if lease.cancelled() {
            return None;
        }
        let custody = SpawnCustody {
            gate: &self.core.spawn_gate,
            active_host: &self.core.active_host,
            cancel: &lease,
        };
        // The in-process Rust runtime (`in_process_host.rs`).
        let mut published = match launch_bridge_host(config, &custody) {
            Ok(Some(host)) => host,
            Ok(None) | Err(_) => return None,
        };
        let registry = registry_path(&config.user_data_path);
        let answer = call(
            &mut published.host,
            self.allocate_id(),
            "openRegistry",
            json!({ "registryPath": registry.to_string_lossy() }),
            START_TIMEOUT,
        )
        .ok()
        .filter(|opened| opened.get("status").and_then(Value::as_str) == Some("stopped"))
        .and_then(|_| {
            call(
                &mut published.host,
                self.allocate_id(),
                method,
                params,
                CALL_TIMEOUT,
            )
            .ok()
        });
        // The host exits on EOF, but the kill handle is what guarantees it:
        // a wedged registry host must not outlive the question it answered.
        published.host.shutdown();
        if let Ok(mut active) = self.core.active_host.lock() {
            active.clear_owned(published.lease);
        }
        answer
    }

    /// Stamp the authority's own facts onto a host answer.
    ///
    /// The host knows about sockets and devices; it does not know whether the
    /// owner enabled remote access or which account this bridge may speak for.
    /// Both are this authority's, so both are added here rather than being
    /// guessed by the renderer from `status`.
    pub(super) fn decorate_state(&self, mut state: Value) -> Value {
        if let Some(object) = state.as_object_mut() {
            // A refusal envelope (`{ok:false,error:"unauthorized_sender"}`) has
            // its own closed key set and must not grow fields.
            if object.contains_key("status") {
                object.insert(
                    "accessEnabled".to_owned(),
                    json!(self.core.access_enabled.load(Ordering::SeqCst)),
                );
                object.insert("accessActivation".to_owned(), json!(self.access_activation()));
                object.insert("delegation".to_owned(), json!(self.delegation()));
            }
        }
        state
    }
}
