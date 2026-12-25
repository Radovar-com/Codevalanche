//! Bringing the host up: the device registry, the start call and how a failed bind is logged.

use super::*;

/// `<profile>/mobile-bridge/devices.json` — the paired-device registry.
pub(super) fn registry_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join("mobile-bridge").join("devices.json")
}

/// The PUBLIC projection of the paired-device registry, read without starting
/// anything.
///
/// The device list has to work with the transport off — an owner who turned
/// remote access off must still be able to see what is paired — and a read must
/// not launch the helper, or "just looking" would be indistinguishable from
/// opting in. So this parses the file the bridge persists.
///
/// It is a read of a document this shell owns, not a second implementation of
/// the wire protocol: nothing here authenticates anything, and `secret` — the
/// per-device HMAC key — is the one field that is deliberately never copied
/// out. Malformed records are skipped exactly as `loadDeviceRegistry` skips
/// them, so the two sides agree on what is paired.
///
/// No file is no devices, and so is a file that is not a registry, as the
/// bridge reads it. A failed read is an error, never "no devices".
pub(super) fn read_paired_devices(registry_path: &Path) -> std::io::Result<Vec<Value>> {
    let bytes = match std::fs::read(registry_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let Ok(Value::Object(document)) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(Vec::new());
    };
    let Some(entries) = document.get("devices").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    Ok(entries
        .iter()
        .filter_map(|record| {
            let record = record.as_object()?;
            let device_id = record.get("deviceId").and_then(Value::as_str)?;
            if !is_registry_device_id(device_id) {
                return None;
            }
            // A record with no usable secret is not a paired device to the
            // bridge either; listing it would offer a revoke for nothing.
            let secret = record.get("secret").and_then(Value::as_str)?;
            if secret.len() != 64
                || !secret
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            {
                return None;
            }
            let name = record.get("name").and_then(Value::as_str)?;
            if name.is_empty() || name.contains('\0') || name.encode_utf16().count() > 64 {
                return None;
            }
            // As written: a number turned into a float no longer passes the
            // contract's integer check, and the whole list was refused.
            let created_at = record.get("createdAt").filter(|value| value.is_number())?;
            let last_seen_at = record.get("lastSeenAt").filter(|value| value.is_number())?;
            // A `scopes` field an older build wrote is ignored, as the bridge
            // ignores it: every paired device may use every route.
            let mut device = json!({
                "deviceId": device_id,
                "name": name,
                "createdAt": created_at,
                "lastSeenAt": last_seen_at,
            });
            // Owner, 12 Oct 2026: the platform the bridge learned, as the
            // bridge lists it; anything else is left out, never guessed.
            if let Some(platform @ ("android" | "ios")) =
                record.get("platform").and_then(Value::as_str)
            {
                device["platform"] = json!(platform);
            }
            // The kind, only when the record names it, as the bridge lists it.
            let kind = record.get("deviceKind").and_then(Value::as_str);
            if let Some(kind @ ("phone" | "browser" | "pc")) = kind {
                device["deviceKind"] = json!(kind);
            }
            // Several PCs (18 Dec 2026): a PC the owner has not allowed yet is
            // listed as waiting, with the number both PCs show, exactly as
            // the bridge lists it (`DeviceRecord::awaiting_approval`): a
            // record that says "pending" waits, and so does a PC whose word
            // is missing or unknown (fail closed).
            let approval = record.get("approval").and_then(Value::as_str);
            if approval == Some("pending") || (kind == Some("pc") && approval != Some("approved")) {
                device["approval"] = json!("pending");
                device["matchNumber"] =
                    json!(codevalanche_phone_bridge::pairing::pc_match_number(device_id, secret));
            }
            Some(device)
        })
        .collect())
}

/// The same list where a failed read counts as none: the device count, and the
/// decisions that must not keep access on without a readable paired device.
pub(super) fn read_device_registry(registry_path: &Path) -> Vec<Value> {
    read_paired_devices(registry_path).unwrap_or_default()
}

/// `dev_` plus 8 random bytes as lower hex, the shape `enrolDevice` mints.
fn is_registry_device_id(value: &str) -> bool {
    value.strip_prefix("dev_").is_some_and(|digest| {
        digest.len() == 16
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

/// The host method and parameters one contract path maps to.
///
/// The adapter has already validated the request shape, so this only renames:
/// the contract spells `mobileBridge.revokeDevice`, the host answers `revokeDevice`.
pub(super) fn frame_for(path: &str, request: &Value) -> Option<(&'static str, Value)> {
    let params = if request.is_object() {
        request.clone()
    } else {
        json!({})
    };
    let method = match path {
        "mobileBridge.getState" => return Some(("getState", json!({}))),
        "mobileBridge.openPairing" => "openPairing",
        "mobileBridge.listDevices" => "listDevices",
        "mobileBridge.revokeDevice" => "revokeDevice",
        "mobileBridge.revokeAllDevices" => "revokeAllDevices",
        "mobileBridge.renameDevice" => "renameDevice",
        "mobileBridge.approveDevice" => "approveDevice",
        "mobileBridge.readAudit" => "readAudit",
        // The shell's OWN path, not a renderer one: the notification authority
        // asks the bridge host to push to the paired phones. It is deliberately
        // absent from the host-bridge contract, so nothing in the webview can
        // make the desktop buzz a phone.
        "mobileBridge.notifyPhones" => "notifyPhones",
        _ => return None,
    };
    Some((method, params))
}

/// What `call` can talk to: the Node child over its pipe, or a published host
/// of either kind.
pub(super) trait BridgeHostCall {
    fn call_method(
        &mut self,
        id: i64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, HostProcessError>;
}

impl BridgeHostCall for HostProcess {
    fn call_method(
        &mut self,
        id: i64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, HostProcessError> {
        self.send(&json!({ "id": id, "method": method, "params": params }))?;
        // host.mjs emits only one {id,result} for each request. Calls are serialized;
        // an unexpected id is a protocol fault, not an unsolicited event to retain.
        let frame = self.recv_expected(timeout, |candidate| {
            candidate.get("id").and_then(Value::as_i64) == Some(id)
        })?;
        Ok(frame
            .get("result")
            .cloned()
            .unwrap_or_else(|| json!({ "ok": false, "error": "unknown" })))
    }
}

impl BridgeHostCall for BridgeHost {
    fn call_method(
        &mut self,
        id: i64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, HostProcessError> {
        match self {
            Self::Process(host) => host.call_method(id, method, params, timeout),
            // The in-process runtime answers the same method with the same
            // envelope; there is no frame id to correlate.
            Self::InProcess(host) => host.call(method, params, timeout),
        }
    }
}

/// One correlated request/response exchange with the host.
pub(super) fn call(
    host: &mut impl BridgeHostCall,
    id: i64,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, HostProcessError> {
    host.call_method(id, method, params, timeout)
}

/// Publish the in-process Rust bridge host. `Ok(None)` = cancelled.
///
/// The Node child (`node desktop/bridge/host.mjs`) that used to sit here was
/// removed with the Node bridge sources (owner, 17 Dec 2026): a configuration
/// without a Rust host factory has no bridge host at all.
pub(super) fn launch_bridge_host(
    config: &MobileBridgeConfig,
    custody: &SpawnCustody<'_>,
) -> Result<Option<PublishedHost>, (&'static str, Option<String>)> {
    let factory = bridge_host_factory(config)?;
    build_and_publish(factory, custody)
        .map_err(|error| ("bridge_module_missing", Some(error.code().to_owned())))
}

/// The Rust host factory, checked before the certificate is minted (a
/// configuration with no host stops the bridge entirely).
fn bridge_host_factory(
    config: &MobileBridgeConfig,
) -> Result<&InProcessBridgeFactory, (&'static str, Option<String>)> {
    config
        .in_process_host
        .as_ref()
        .ok_or(("bridge_module_missing", Some("bridge_host_absent".into())))
}

#[cfg(test)]
pub(super) fn bridge_host_factory_for_test(
    config: &MobileBridgeConfig,
) -> Result<(), (&'static str, Option<String>)> {
    bridge_host_factory(config).map(|_| ())
}

pub(super) fn classify_start_answer(started: &Value) -> Result<(), (&'static str, Option<String>)> {
    if started.get("status").and_then(Value::as_str) == Some("ready") {
        return Ok(());
    }

    let error = match started.get("error").and_then(Value::as_str) {
        Some("invalid_configuration") => "invalid_configuration",
        Some("port_in_use") => "port_in_use",
        Some("bridge_module_missing") => "bridge_module_missing",
        Some("registry_unreadable") => "registry_unreadable",
        Some("remote_relay_unavailable") => "remote_relay_unavailable",
        _ => "unknown",
    };
    let detail = started
        .get("errorDetail")
        .and_then(Value::as_str)
        .filter(|detail| {
            matches!(
                *detail,
                "bridge_tls_options_invalid"
                    | "bridge_tls_material_unreadable"
                    | "bridge_start_failed"
                    | "bridge_request_failed"
            )
        })
        .map(str::to_owned);
    Err((error, detail))
}

/// Mint the certificate, spawn the host and bind the socket.
///
/// A refused certificate is NOT a refused bridge: the host still comes up, binds
/// loopback and reports `pairing: "requires_tls"`, which is what the settings
/// card explains. Two things stop this start entirely: a missing runtime, and
/// an existing identity that cannot be read right now, which is retried.
pub(super) fn bring_up(
    core: &BridgeCore,
    cancel: &StartLease,
) -> Result<PublishedHost, (&'static str, Option<String>)> {
    let config = core.config.as_ref();
    let port = core.port;
    let bound_host = &core.bound_host;
    let spawn_gate = &core.spawn_gate;
    let active_host = &core.active_host;
    bridge_host_factory(config)?;
    let custody = SpawnCustody {
        gate: spawn_gate,
        active_host,
        cancel,
    };
    let tls = config.tls_host.as_deref().and_then(|executable| {
        ensure_certificate(
            executable,
            &config.user_data_path.join("bridge-tls"),
            &custody,
            TlsHooks {
                spawn: SpawnHooks {
                    before: config.tls_before_spawn_hook.as_ref(),
                    after: config.tls_after_spawn_hook.as_ref(),
                },
                after_publish: config.tls_spawn_hook.as_ref(),
                after_result: config.tls_result_hook.as_ref(),
            },
        )
    });
    // The certificate mint is the longest step, and it is exactly where a
    // "cancel during TLS" lands. A cancelled attempt stops here rather than
    // going on to spawn a helper nobody will install.
    if cancel.cancelled() {
        return Err(("unknown", Some("host_cancelled".to_owned())));
    }
    let tls = tls
        .transpose()
        .map_err(|TlsIdentityUnreadable| ("unknown", Some("bridge_tls_material_unreadable".to_owned())))?;
    if tls.is_some() && config.mode == BridgeMode::Phone {
        if let Ok(mut host) = bound_host.lock() {
            *host = "0.0.0.0";
        }
    }

    let mut published = match launch_bridge_host(config, &custody)? {
        Some(host) => host,
        None => return Err(("unknown", Some("host_cancelled".to_owned()))),
    };
    if cancel.cancelled() {
        published.host.shutdown();
        if let Ok(mut active) = active_host.lock() {
            active.clear_owned(published.lease);
        }
        return Err(("unknown", Some("host_cancelled".to_owned())));
    }

    // Everything the host needs, over the pipe: on Windows a command line is
    // readable by any process on the machine, and the launch token and the key
    // path are not for them.
    let registry_path = config
        .user_data_path
        .join("mobile-bridge")
        .join("devices.json");
    let mut params = json!({
        "target": config.sidecar_origin,
        "launchToken": config.launch_token,
        "registryPath": registry_path.to_string_lossy(),
        "port": port,
    });
    // Over the pipe with the launch token, for the same reason: on Windows a
    // command line is readable by any process on the machine.
    if let Some(credentials) = crate::proxy::bridge_proxy_credentials_for_origin(&config.sidecar_origin) {
        params["nativeProxyCapability"] = json!(credentials.capability);
        if let Some(marker) = credentials.message_contract {
            params["nativeMessageContract"] = json!(marker);
        }
    } else if let Some(secret) = config.session_secret.as_deref() {
        params["sessionSecret"] = json!(secret);
    }
    if let Some(tls) = tls {
        params["tls"] = json!({
            "certPemPath": tls.cert_pem_path,
            "keyPemPath": tls.key_pem_path,
            "spkiSha256": tls.spki_sha256,
        });
    }
    let started = match call(&mut published.host, 0, "start", params, START_TIMEOUT) {
        Ok(started) => started,
        Err(error) => {
            published.host.shutdown();
            if let Ok(mut active) = active_host.lock() {
                active.clear_owned(published.lease);
            }
            return Err(("unknown", Some(error.code().to_owned())));
        }
    };
    if classify_start_answer(&started).is_ok() {
        if started["boundHost"] == "127.0.0.1" {
            core.reset_bound_host();
        }
        return Ok(published);
    }
    let (reported, detail) = classify_start_answer(&started).unwrap_err();
    // `may_restart` retries `port_in_use` on a backoff forever, which is right
    // -- a freed port must be picked up without a relaunch -- but the log line
    // was unconditional, so the acceptance profile collected an identical
    // "mobile bridge did not bind" every 15-30 seconds for the whole session.
    // A permanent condition repeated 35 times buries the incident next to it.
    if let Some(repeats) = observe_bridge_bind_failure(reported) {
        crate::logging::info(
            "mobile bridge did not bind",
            Some(json!({
                "code": reported,
                "detail": detail,
                "port": port,
                "repeats": repeats,
                "reason": describe_bridge_bring_up_failure(reported, port),
            })),
        );
    }
    published.host.shutdown();
    if let Ok(mut active) = active_host.lock() {
        active.clear_owned(published.lease);
    }
    if let Ok(mut bound) = bound_host.lock() {
        *bound = "127.0.0.1";
    }
    Err((reported, detail))
}

/// One actionable sentence per bring-up failure code.
///
/// The same advice the Connections surface already renders
/// (`settings.connections.error.*`), written into the boot timeline so a log
/// read alone is enough. Codes are the closed set `classify_start_answer`
/// produces plus the two `bring_up` returns before it.
pub(super) fn describe_bridge_bring_up_failure(code: &str, port: u16) -> String {
    match code {
        "port_in_use" => format!(
            "Another program is already listening on the mobile bridge port {port}.              Close it, or set CODEVALANCHE_BRIDGE_PORT to a free port and restart Codevalanche.              A second Codevalanche on the same machine is the usual cause."
        ),
        "bridge_module_missing" => {
            "The mobile bridge host is not present in this build, so no bridge can start.".to_owned()
        }
        "invalid_configuration" => {
            "The mobile bridge refused its configuration and did not bind.".to_owned()
        }
        "registry_unreadable" => {
            "The paired-device registry could not be read, so the bridge did not bind.".to_owned()
        }
        "remote_relay_unavailable" => {
            "The remote relay is not reachable, so the bridge did not bind.".to_owned()
        }
        _ => format!("The mobile bridge did not bind on port {port}."),
    }
}

/// What the repeat filter decides, kept separate from the static so the POLICY
/// is testable without process-wide state.
#[derive(Debug, Default)]
pub(super) struct BridgeBindFailureLog {
    code: Option<String>,
    repeats: u64,
}

impl BridgeBindFailureLog {
    /// `Some(repeats)` when this occurrence should be logged, `None` to drop it.
    pub(super) fn observe(&mut self, code: &str) -> Option<u64> {
        if self.code.as_deref() != Some(code) {
            self.code = Some(code.to_owned());
            self.repeats = 0;
            return Some(0);
        }
        self.repeats += 1;
        if self.repeats.is_multiple_of(BRIDGE_BIND_FAILURE_LOG_EVERY) {
            return Some(self.repeats);
        }
        None
    }
}

static BRIDGE_BIND_FAILURE_LOG: Mutex<Option<BridgeBindFailureLog>> = Mutex::new(None);

pub(super) fn observe_bridge_bind_failure(code: &str) -> Option<u64> {
    let mut guard = BRIDGE_BIND_FAILURE_LOG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    // A poisoned or absent filter must never SILENCE a failure: the fallback is
    // to log, not to drop.
    guard
        .get_or_insert_with(BridgeBindFailureLog::default)
        .observe(code)
}
