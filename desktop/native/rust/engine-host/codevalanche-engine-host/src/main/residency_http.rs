use super::*;

/// Kill+reap every spawned backing engine slot.
pub(super) fn reap_all_slots(pool: &ManagedPool) -> Result<(), String> {
    for slot in &pool.slots {
        let mut resident = slot.lock().expect("slot mutex poisoned");
        if let Some(managed) = resident.backing.as_mut() {
            kill_backing_tree(&mut managed.child)?;
        }
        drop(resident.evict());
    }
    Ok(())
}

pub(super) fn idle_evict_pass(config: &HostConfig, timeout: Duration) {
    let Backing::Managed(pool) = &config.backing else {
        return;
    };
    let now = Instant::now();
    for slot in 0..pool.slots.len() {
        if !pool.scheduler.try_acquire_specific(slot) {
            continue;
        }
        let expired = pool.slots[slot]
            .lock()
            .expect("slot mutex poisoned")
            .idle_expired(now, timeout);
        if expired {
            let _ = evict_managed_slot(pool, slot, "idle_lru");
        }
        pool.scheduler.release(slot);
    }
}

pub(super) fn start_idle_evictor(config: &Arc<HostConfig>) {
    let Backing::Managed(pool) = &config.backing else {
        return;
    };
    let Some(timeout) = pool.idle_evict else {
        return;
    };
    let cadence = timeout
        .min(Duration::from_secs(1))
        .max(Duration::from_millis(10));
    let weak = Arc::downgrade(config);
    std::thread::spawn(move || loop {
        std::thread::sleep(cadence);
        let Some(config) = weak.upgrade() else {
            return;
        };
        idle_evict_pass(&config, timeout);
    });
}

pub(super) const RESIDENCY_CONTROL_FIELDS: [&str; 2] = ["codevalancheProtocolVersion", "pinned"];

pub(super) struct ResidencyControlRequest {
    pub(super) pinned: Option<bool>,
}

pub(super) fn read_residency_control_request(
    request: &mut tiny_http::Request,
    operation: &str,
) -> Result<ResidencyControlRequest, (u16, Value)> {
    let mut raw = String::new();
    if request.as_reader().read_to_string(&mut raw).is_err() {
        return Err((
            400,
            refusal_envelope(&format!("{operation}_request_body_unreadable")),
        ));
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| {
        (
            400,
            refusal_envelope(&format!("{operation}_request_unparseable")),
        )
    })?;
    let Some(object) = parsed.as_object() else {
        return Err((
            400,
            refusal_envelope(&format!("{operation}_request_not_object")),
        ));
    };
    match read_protocol_version(&parsed) {
        Ok(Some(_)) => {}
        Ok(None) => {
            return Err((
                400,
                refusal_envelope(&format!("{operation}_protocol_version_missing")),
            ))
        }
        Err(ProtocolRefusal::NotInteger) => {
            return Err((
                400,
                refusal_envelope(&format!("{operation}_protocol_version_not_integer")),
            ))
        }
        Err(ProtocolRefusal::Unsupported) => {
            return Err((
                400,
                refusal_envelope(&format!("{operation}_protocol_version_unsupported")),
            ))
        }
    }
    if let Some(field) = object
        .keys()
        .find(|field| !RESIDENCY_CONTROL_FIELDS.contains(&field.as_str()))
    {
        return Err((
            400,
            refusal_envelope_with_field(&format!("{operation}_unknown_field"), field),
        ));
    }
    let pinned = match object.get("pinned") {
        None => None,
        Some(Value::Bool(pinned)) if operation == "prewarm" => Some(*pinned),
        Some(_) => {
            return Err((
                400,
                refusal_envelope_with_field(
                    &format!("{operation}_pinned_not_boolean_or_not_applicable"),
                    "pinned",
                ),
            ))
        }
    };
    Ok(ResidencyControlRequest { pinned })
}

pub(super) fn residency_document(config: &HostConfig) -> Result<Value, &'static str> {
    let Backing::Managed(pool) = &config.backing else {
        return Err("residency_not_managed");
    };
    let now = Instant::now();
    let slots: Vec<Value> = pool
        .slots
        .iter()
        .enumerate()
        .map(|(index, slot)| {
            let resident = slot.lock().expect("slot mutex poisoned");
            let idle_for_ms = now
                .saturating_duration_since(resident.last_used())
                .as_millis() as u64;
            let mut document = match resident.backing.as_ref() {
                Some(managed) => json!({
                    "slot": index,
                    "state": "resident",
                    "pid": managed.pid,
                    "port": managed.port,
                    "idleForMs": idle_for_ms,
                }),
                None => json!({
                    "slot": index,
                    "state": "evicted",
                    "pid": Value::Null,
                    "port": Value::Null,
                    "idleForMs": idle_for_ms,
                }),
            };
            if let (Some(document), Some(fields)) = (
                document.as_object_mut(),
                resident.residency_document_fields().as_object(),
            ) {
                for (name, value) in fields {
                    document.insert(name.clone(), value.clone());
                }
            }
            document
        })
        .collect();
    let resident_slots = slots
        .iter()
        .filter(|slot| slot["state"] == Value::String("resident".to_string()))
        .count();
    let state = if resident_slots == slots.len() {
        "resident"
    } else if resident_slots == 0 {
        "evicted"
    } else {
        "partial"
    };
    Ok(json!({
        "ok": true,
        "protocolVersion": ENGINE_HOST_PROTOCOL_VERSION,
        "engineInstanceId": config.engine_instance_id,
        "engineGeneration": config.generation(),
        "state": state,
        "configuredSlots": slots.len(),
        "residentSlots": resident_slots,
        "idleEvictMs": pool.idle_evict.map(|duration| duration.as_millis() as u64),
        "slots": slots,
    }))
}

pub(super) fn handle_residency(request: tiny_http::Request, config: &HostConfig) {
    match residency_document(config) {
        Ok(document) => respond_json(request, 200, &document),
        Err(code) => respond_json(request, 409, &refusal_envelope(code)),
    }
}

pub(super) fn acquire_all_slots(
    pool: &ManagedPool,
    timeout: Duration,
) -> Result<Vec<SlotLease<'_>>, SlotRefusal> {
    let mut leases = Vec::with_capacity(pool.slots.len());
    for _ in 0..pool.slots.len() {
        let slot = pool.scheduler.acquire(timeout)?;
        leases.push(SlotLease::maintenance(pool, slot));
    }
    Ok(leases)
}

pub(super) fn evict_managed_slot(
    pool: &ManagedPool,
    slot: usize,
    reason: &str,
) -> Result<bool, ResidencyProtection> {
    let mut resident = pool.slots[slot].lock().expect("slot mutex poisoned");
    if resident.active { return Err(ResidencyProtection::Active); }
    if resident.pinned { return Err(ResidencyProtection::Pinned); }
    if let Some(managed) = resident.backing.as_mut() {
        kill_backing_tree(&mut managed.child).map_err(|_| ResidencyProtection::CleanupUnconfirmed)?;
    }
    Ok(resident.begin_evict(reason)?.is_some())
}

pub(super) fn handle_prewarm(mut request: tiny_http::Request, config: &HostConfig) {
    let control = match read_residency_control_request(&mut request, "prewarm") {
        Ok(control) => control,
        Err((status, envelope)) => {
            respond_json(request, status, &envelope);
            return;
        }
    };
    let Backing::Managed(pool) = &config.backing else {
        respond_json(request, 409, &refusal_envelope("prewarm_not_managed"));
        return;
    };
    let started = Instant::now();
    let mut prewarmed = Vec::new();
    for slot in 0..pool.slots.len() {
        if pool
            .scheduler
            .acquire_specific(slot, RECONFIGURE_DRAIN_TIMEOUT)
            .is_err()
        {
            respond_json(
                request,
                503,
                &retryable_envelope("prewarm_slots_busy", RECONFIGURE_BUSY_RETRY_AFTER_MS),
            );
            return;
        }
        let lease = SlotLease::maintenance(pool, slot);
        if let Some(pinned) = control.pinned {
            pool.slots[slot]
                .lock()
                .expect("slot mutex poisoned")
                .set_pinned(
                    pinned,
                    if pinned {
                        "caller_pinned"
                    } else {
                        "caller_unpinned"
                    },
                );
        }
        let result = prewarm_managed_slot(config, slot, true, false);
        drop(lease);
        match result {
            Ok(Some(_)) => prewarmed.push(slot),
            Ok(None) => {}
            Err(failure) => {
                let status = failure.status();
                let envelope = failure.envelope();
                respond_json(request, status, &envelope);
                return;
            }
        }
    }
    let measured_load_ms = if prewarmed.is_empty() {
        0
    } else {
        started.elapsed().as_millis() as u64
    };
    let prewarmed_slots = prewarmed.len();
    let mut document = residency_document(config).expect("managed residency");
    document["outcome"] = json!(if prewarmed_slots == 0 {
        "already_resident"
    } else {
        "prewarmed"
    });
    document["prewarmedSlots"] = json!(prewarmed_slots);
    document["measuredLoadMs"] = json!(measured_load_ms);
    respond_json(request, 200, &document);
}

pub(super) fn handle_evict(mut request: tiny_http::Request, config: &HostConfig) {
    if let Err((status, envelope)) = read_residency_control_request(&mut request, "evict") {
        respond_json(request, status, &envelope);
        return;
    }
    let Backing::Managed(pool) = &config.backing else {
        respond_json(request, 409, &refusal_envelope("evict_not_managed"));
        return;
    };
    let leases = match acquire_all_slots(pool, RECONFIGURE_DRAIN_TIMEOUT) {
        Ok(leases) => leases,
        Err(_) => {
            respond_json(
                request,
                503,
                &retryable_envelope("evict_slots_busy", RECONFIGURE_BUSY_RETRY_AFTER_MS),
            );
            return;
        }
    };
    if pool
        .slots
        .iter()
        .any(|slot| slot.lock().expect("slot mutex poisoned").pinned)
    {
        respond_json(
            request,
            409,
            &refusal_envelope_with_detail(
                "evict_slot_pinned",
                "At least one resident slot is pinned; unpin it before eviction.",
            ),
        );
        return;
    }
    let started = Instant::now();
    let mut evicted_slots = 0;
    for slot in 0..pool.slots.len() {
        match evict_managed_slot(pool, slot, "explicit_evict") {
            Ok(true) => evicted_slots += 1,
            Err(ResidencyProtection::CleanupUnconfirmed) => {
                respond_json(request, 503, &retryable_envelope("backing_engine_cleanup_unconfirmed", RECONFIGURE_BUSY_RETRY_AFTER_MS));
                return;
            },
            _ => {},
        }
    }
    let measured_evict_ms = started.elapsed().as_millis() as u64;
    drop(leases);
    let mut document = residency_document(config).expect("managed residency");
    document["outcome"] = json!(if evicted_slots == 0 {
        "already_evicted"
    } else {
        "evicted"
    });
    document["evictedSlots"] = json!(evicted_slots);
    document["measuredEvictMs"] = json!(measured_evict_ms);
    respond_json(request, 200, &document);
}

/// Shutdown: kill+reap every spawned backing engine (self-managed mode),
/// answer the caller, then exit. The reap happens BEFORE the response so a
/// client that saw `ok:true` knows the children are already waited on, not
/// orphaned.
pub(super) fn handle_shutdown(request: tiny_http::Request, config: &HostConfig) {
    if let Backing::Managed(pool) = &config.backing {
        if let Err(error) = reap_all_slots(pool) {
            respond_json(request, 503, &retryable_envelope(&error, RECONFIGURE_BUSY_RETRY_AFTER_MS));
            return;
        }
    }
    respond_json(request, 200, &json!({ "ok": true, "shutdown": true }));
    std::process::exit(0);
}
