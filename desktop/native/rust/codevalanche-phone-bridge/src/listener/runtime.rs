//! `createMobileBridgeRuntime` from host.mjs, in process.
//!
//! The same operations the shell called over the pipe (`start`, `stop`,
//! `getState`, `openRegistry`, `openPairing`, `listDevices`, `revokeDevice`, `renameDevice`,
//! `revokeAllDevices`, `readAudit`, `notifyPhones`), the same closed state envelope and the same
//! error vocabulary. What the Node host did inside `createBridge` is delegated
//! to [`BridgeComponents`]; this file owns the lifecycle: TLS, bind address,
//! port, the socket, and taking all of it down again.
//!
//! Differences from host.mjs, each deliberate:
//! - `boundHost` is the address actually bound while a listener is up and
//!   `127.0.0.1` otherwise (Node kept reporting `0.0.0.0` after a failed or
//!   stopped TLS start, a shape the shell's validator refuses).
//! - A start that `stop` overtook closes the socket it bound (Node could leave
//!   that listener behind).
//! - The relay is provisioned in the background after the listener is up, not
//!   before it, so a slow relay can never hold the LAN start.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::sync::watch;

use super::bind::{bind_address_for, bind_host_for, DEFAULT_BRIDGE_PORT, LOOPBACK_HOST};
use super::components::{
    BridgeComponents, ComposedBridge, LanEnvelopeInput, PushTokens, RelayLink, StartContext,
    TlsIdentity,
};
use super::handler::WithHealth;
use super::interfaces::{lan_endpoints, NetworkInterfaces};
use super::server::{bind, BindError, ListenerConfig, ListenerLimits, RunningListener};
use super::tls::{load_tls, resolve_tls_material};

/// The closed `errorDetail` set host.mjs could report (`CLOSED_ERROR_DETAILS`).
const CLOSED_ERROR_DETAILS: &[&str] = &[
    "bridge_tls_options_invalid",
    "bridge_tls_material_unreadable",
    "bridge_start_failed",
    "bridge_request_failed",
];

/// The optional relay preparation stays below the shell's 10 s reply deadline.
const RELAY_PAIRING_BUDGET: Duration = Duration::from_secs(8);

fn closed_error_detail(code: &str, fallback: &'static str) -> &'static str {
    CLOSED_ERROR_DETAILS
        .iter()
        .find(|known| **known == code)
        .copied()
        .unwrap_or(fallback)
}

/// The transport's status word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeStatus {
    Stopped,
    Starting,
    Ready,
    Error,
}

impl BridgeStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Error => "error",
        }
    }
}

/// A composed bridge, with its socket when it is a transport.
struct ActiveBridge {
    composed: ComposedBridge,
    listener: Option<RunningListener>,
    tls: Option<TlsIdentity>,
    bound_host: &'static str,
}

struct Inner {
    status: BridgeStatus,
    lifecycle: u64,
    active_port: u16,
    last_error: Option<&'static str>,
    last_error_detail: Option<&'static str>,
    bridge: Option<ActiveBridge>,
    push: Option<Arc<dyn PushTokens>>,
    relay: Option<Arc<dyn RelayLink>>,
    relay_ready: Option<watch::Receiver<bool>>,
    /// The last start's parameters, for `restart`. Memory only: they carry the
    /// launch token.
    last_start: Option<Value>,
}

/// The in-process bridge host. Cheap to share (`Arc`); every method is async
/// and must run inside a tokio runtime (see `blocking` for the shell's side).
pub struct BridgeRuntime {
    components: Arc<dyn BridgeComponents>,
    interfaces: Arc<dyn NetworkInterfaces>,
    limits: ListenerLimits,
    inner: Arc<Mutex<Inner>>,
}

fn string_param(params: &Value, name: &str) -> Option<String> {
    params.get(name).and_then(Value::as_str).map(str::to_owned)
}

/// `Number.isInteger(params.port) ? params.port : DEFAULT_BRIDGE_PORT`, with the
/// range check host.mjs applied right after (`None` = out of range).
fn port_param(params: &Value) -> Option<u16> {
    let Some(raw) = params.get("port").filter(|value| value.is_number()) else {
        return Some(DEFAULT_BRIDGE_PORT);
    };
    let integer = match raw.as_i64() {
        Some(value) => value,
        None => match raw.as_f64() {
            Some(value) if value.fract() == 0.0 && value.abs() < 1e15 => value as i64,
            // Not an integer: the default, as `Number.isInteger` decides.
            _ => return Some(DEFAULT_BRIDGE_PORT),
        },
    };
    u16::try_from(integer).ok().filter(|port| *port >= 1)
}

impl BridgeRuntime {
    pub fn new(
        components: Arc<dyn BridgeComponents>,
        interfaces: Arc<dyn NetworkInterfaces>,
    ) -> Self {
        Self::with_limits(components, interfaces, ListenerLimits::default())
    }

    pub fn with_limits(
        components: Arc<dyn BridgeComponents>,
        interfaces: Arc<dyn NetworkInterfaces>,
        limits: ListenerLimits,
    ) -> Self {
        Self {
            components,
            interfaces,
            limits,
            inner: Arc::new(Mutex::new(Inner {
                status: BridgeStatus::Stopped,
                lifecycle: 0,
                active_port: DEFAULT_BRIDGE_PORT,
                last_error: None,
                last_error_detail: None,
                bridge: None,
                push: None,
                relay: None,
                relay_ready: None,
                last_start: None,
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn status(&self) -> BridgeStatus {
        self.lock().status
    }

    /// The socket address of the live listener, if any (tests, diagnostics).
    pub fn local_addr(&self) -> Option<std::net::SocketAddr> {
        let inner = self.lock();
        inner
            .bridge
            .as_ref()
            .and_then(|bridge| bridge.listener.as_ref())
            .map(RunningListener::local_addr)
    }

    /// The `getState` envelope: a closed key set, every value true of the
    /// transport right now.
    pub fn get_state(&self) -> Value {
        let inner = self.lock();
        self.state_of(&inner)
    }

    fn state_of(&self, inner: &Inner) -> Value {
        let ready = inner.status == BridgeStatus::Ready;
        let spki = inner
            .bridge
            .as_ref()
            .and_then(|bridge| bridge.listener.as_ref().and(bridge.tls.as_ref()))
            .map(|tls| tls.spki_sha256.clone());
        let endpoints = if ready && spki.is_some() {
            lan_endpoints(self.interfaces.as_ref(), inner.active_port)
        } else {
            Vec::new()
        };
        let bound_host = inner
            .bridge
            .as_ref()
            .filter(|bridge| bridge.listener.is_some())
            .map_or(LOOPBACK_HOST, |bridge| bridge.bound_host);
        let relay_connected = inner
            .relay
            .as_ref()
            .is_some_and(|relay| relay.is_connected());
        let mut state = Map::new();
        state.insert("ok".into(), json!(inner.status != BridgeStatus::Error));
        state.insert("status".into(), json!(inner.status.as_str()));
        state.insert("port".into(), json!(inner.active_port));
        state.insert("endpoints".into(), json!(endpoints));
        state.insert(
            "deviceCount".into(),
            json!(inner
                .bridge
                .as_ref()
                .map_or(0, |bridge| bridge.composed.registry.device_count())),
        );
        state.insert(
            "lastAuditAt".into(),
            inner
                .bridge
                .as_ref()
                .and_then(|bridge| bridge.composed.audit.last_audit_at())
                .map_or(Value::Null, |at| json!(at)),
        );
        state.insert(
            "transport".into(),
            json!(if ready && relay_connected {
                "lan_relay"
            } else {
                "lan"
            }),
        );
        state.insert("boundHost".into(), json!(bound_host));
        state.insert(
            "pairing".into(),
            json!(if spki.is_some() {
                "available"
            } else {
                "requires_tls"
            }),
        );
        if let Some(error) = inner.last_error {
            state.insert("error".into(), json!(error));
            if let Some(detail) = inner.last_error_detail {
                state.insert("errorDetail".into(), json!(detail));
            }
        }
        Value::Object(state)
    }

    fn fail(
        &self,
        lifecycle: Option<u64>,
        error: &'static str,
        detail: Option<&'static str>,
    ) -> Value {
        let mut inner = self.lock();
        if lifecycle.is_some_and(|mine| mine != inner.lifecycle) {
            return self.state_of(&inner);
        }
        inner.status = BridgeStatus::Error;
        inner.last_error = Some(error);
        inner.last_error_detail = detail;
        self.state_of(&inner)
    }

    /// `start`: compose, hydrate, bind; `ready` or an error by name.
    pub async fn start(&self, params: Value) -> Value {
        let lifecycle = {
            let mut inner = self.lock();
            if inner.status == BridgeStatus::Ready {
                return self.state_of(&inner);
            }
            inner.last_start = Some(params.clone());
            let target = string_param(&params, "target");
            let registry_path = string_param(&params, "registryPath");
            inner.push = registry_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .and_then(|path| self.components.push_tokens(std::path::Path::new(path)));
            let port = port_param(&params);
            inner.active_port = port.unwrap_or(DEFAULT_BRIDGE_PORT);
            if target.as_deref().is_none_or(str::is_empty)
                || registry_path.as_deref().is_none_or(str::is_empty)
                || port.is_none()
            {
                inner.status = BridgeStatus::Error;
                inner.last_error = Some("invalid_configuration");
                inner.last_error_detail = None;
                return self.state_of(&inner);
            }
            inner.status = BridgeStatus::Starting;
            inner.lifecycle += 1;
            inner.last_error = None;
            inner.last_error_detail = None;
            inner.lifecycle
        };
        let registry_path =
            PathBuf::from(string_param(&params, "registryPath").unwrap_or_default());
        let port = port_param(&params).unwrap_or(DEFAULT_BRIDGE_PORT);
        let material = resolve_tls_material(params.get("tls"));

        // Phase "create": the identity first (fail-closed: told to serve TLS,
        // never a plaintext socket instead), then the composition.
        let loaded = match material.as_ref().map(load_tls).transpose() {
            Ok(loaded) => loaded,
            Err(error) => return self.fail(Some(lifecycle), "unknown", Some(error.detail())),
        };
        let tls = loaded.as_ref().map(|loaded| TlsIdentity {
            spki_sha256: loaded.spki_sha256.clone(),
            certificate_der: loaded.certificate_der.clone(),
        });
        let web_remote_root = registry_path
            .parent()
            .and_then(std::path::Path::parent)
            .map(|profile| profile.join("web-remote"))
            .unwrap_or_else(|| PathBuf::from("web-remote"));
        let context = StartContext {
            target: string_param(&params, "target").unwrap_or_default(),
            launch_token: string_param(&params, "launchToken").unwrap_or_default(),
            session_secret: string_param(&params, "sessionSecret").unwrap_or_default(),
            native_proxy_capability: params.get("nativeProxyCapability").cloned(),
            native_message_contract: params.get("nativeMessageContract").cloned(),
            registry_path,
            web_remote_root,
            tls: tls.clone(),
            push: self.lock().push.clone(),
        };
        let composed = match self.components.compose(&context) {
            Ok(composed) => composed,
            Err(code) => {
                return self.fail(
                    Some(lifecycle),
                    "unknown",
                    Some(closed_error_detail(code, "bridge_start_failed")),
                )
            }
        };

        // Phase "hydrate": a registry problem.
        if composed.registry.hydrate().await.is_err() {
            return self.fail(Some(lifecycle), "registry_unreadable", None);
        }
        if self.lock().lifecycle != lifecycle {
            return self.get_state();
        }

        // Phase "listen": EADDRINUSE is another process on the port.
        let has_tls = loaded.is_some();
        let config = ListenerConfig {
            host: bind_address_for(has_tls),
            port,
            tls: loaded.map(|loaded| loaded.config),
            limits: self.limits,
        };
        // `/health` is answered here, ahead of the routes: unsigned and cheap.
        let registry_for_health = Arc::clone(&composed.registry);
        let handler: Arc<dyn super::handler::BridgeHandler> = Arc::new(WithHealth::new(
            Arc::new(move || registry_for_health.pairing_open()),
            Arc::clone(&composed.handler),
        ));
        let listener = match bind(config, handler).await {
            Ok(listener) => listener,
            Err(BindError::PortInUse) => return self.fail(Some(lifecycle), "port_in_use", None),
            Err(BindError::Failed(_)) => {
                return self.fail(Some(lifecycle), "unknown", Some("bridge_start_failed"))
            }
        };

        let installed = {
            let mut inner = self.lock();
            if inner.lifecycle != lifecycle {
                Err(listener)
            } else {
                inner.active_port = listener.local_addr().port();
                let previous = inner.bridge.replace(ActiveBridge {
                    composed: composed.clone(),
                    listener: Some(listener),
                    tls,
                    bound_host: bind_host_for(has_tls),
                });
                inner.status = BridgeStatus::Ready;
                Ok(previous)
            }
        };
        let previous = match installed {
            Ok(previous) => previous,
            Err(listener) => {
                // `stop` overtook this start: what it bound goes down with it.
                listener.stop().await;
                return self.get_state();
            }
        };
        // A registry-only composition (openRegistry) is replaced, not kept beside.
        if let Some(previous) = previous {
            if let Some(listener) = previous.listener {
                listener.stop().await;
            }
        }
        self.spawn_relay(lifecycle, context, composed);
        self.get_state()
    }

    /// The outbound relay, in the background; a failure leaves LAN as it is.
    fn spawn_relay(&self, lifecycle: u64, context: StartContext, composed: ComposedBridge) {
        let (ready_tx, ready_rx) = watch::channel(false);
        self.lock().relay_ready = Some(ready_rx);
        let relay_future = self.components.relay(&context, &composed);
        // Weak: the background task must not keep a dropped runtime alive.
        let slot = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let relay = relay_future.await;
            let installed = relay.as_ref().is_some_and(|relay| {
                let Some(inner) = slot.upgrade() else {
                    return false;
                };
                let mut inner = inner
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                // Only the start that asked for it, and only while it is live.
                if inner.lifecycle != lifecycle || inner.status != BridgeStatus::Ready {
                    return false;
                }
                inner.relay = Some(Arc::clone(relay));
                true
            });
            if let Some(relay) = relay {
                if !installed {
                    relay.stop();
                } else if relay.start().await.is_err() {
                    relay.stop();
                    if let Some(inner) = slot.upgrade() {
                        let mut inner = inner
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if inner
                            .relay
                            .as_ref()
                            .is_some_and(|current| Arc::ptr_eq(current, &relay))
                        {
                            inner.relay = None;
                        }
                    }
                }
            }
            let _ = ready_tx.send(true);
        });
    }

    /// `stop`: close the pairing window, the relay, the socket and every
    /// connection; `{ok:true,stopped}`.
    pub async fn stop(&self) -> Value {
        let (bridge, relay) = {
            let mut inner = self.lock();
            inner.lifecycle += 1;
            inner.status = BridgeStatus::Stopped;
            inner.relay_ready = None;
            let relay = inner.relay.take();
            let bridge = inner.bridge.take();
            inner.last_error = None;
            inner.last_error_detail = None;
            (bridge, relay)
        };
        if let Some(relay) = relay {
            relay.stop();
        }
        let Some(bridge) = bridge else {
            return json!({ "ok": true, "stopped": false });
        };
        bridge.composed.registry.close_pairing();
        if let Some(listener) = bridge.listener {
            listener.stop().await;
        }
        json!({ "ok": true, "stopped": true })
    }

    /// Stop, then start again with the last start's parameters.
    pub async fn restart(&self) -> Value {
        let params = self.lock().last_start.clone();
        self.stop().await;
        match params {
            Some(params) => self.start(params).await,
            None => self.fail(None, "invalid_configuration", None),
        }
    }

    /// `openRegistry`: the registry with NO listener, so an owner who turned
    /// phone access off can still revoke. Status stays `stopped`.
    pub async fn open_registry(&self, params: Value) -> Value {
        if self.lock().bridge.is_some() {
            return self.get_state();
        }
        let Some(registry_path) =
            string_param(&params, "registryPath").filter(|path| !path.is_empty())
        else {
            return self.fail(None, "invalid_configuration", None);
        };
        let registry_path = PathBuf::from(registry_path);
        let composed = match self.components.compose_offline(&registry_path) {
            Ok(composed) => composed,
            Err(code) => {
                return self.fail(
                    None,
                    "registry_unreadable",
                    Some(closed_error_detail(code, "bridge_start_failed")),
                )
            }
        };
        if composed.registry.hydrate().await.is_err() {
            return self.fail(None, "registry_unreadable", Some("bridge_start_failed"));
        }
        let push = self.components.push_tokens(&registry_path);
        let mut inner = self.lock();
        if inner.bridge.is_none() {
            inner.bridge = Some(ActiveBridge {
                composed,
                listener: None,
                tls: None,
                bound_host: LOOPBACK_HOST,
            });
            inner.push = push;
            inner.status = BridgeStatus::Stopped;
            inner.last_error = None;
            inner.last_error_detail = None;
        }
        self.state_of(&inner)
    }

    /// `openPairing`: a code and the QR envelope, fail-closed without TLS.
    pub async fn open_pairing(&self) -> Value {
        let (registry, spki, port, relay_ready) = {
            let inner = self.lock();
            let Some(bridge) = inner
                .bridge
                .as_ref()
                .filter(|_| inner.status == BridgeStatus::Ready)
            else {
                return json!({ "ok": false, "error": "bridge_not_ready" });
            };
            (
                Arc::clone(&bridge.composed.registry),
                bridge.tls.as_ref().map(|tls| tls.spki_sha256.clone()),
                inner.active_port,
                inner.relay_ready.clone(),
            )
        };
        // Refused BEFORE a window opens, so a refusal never replaces a window
        // the owner already has on screen.
        let Some(spki_sha256) = spki else {
            return json!({ "ok": false, "error": "lan_pairing_requires_tls" });
        };
        let endpoints = lan_endpoints(self.interfaces.as_ref(), port);
        if endpoints.is_empty() {
            return json!({ "ok": false, "error": "lan_pairing_no_network" });
        }
        let Some(pending) = registry.open_pairing() else {
            registry.close_pairing();
            return json!({ "ok": false, "error": "lan_pairing_nonce_unavailable" });
        };
        let input = LanEnvelopeInput {
            code: pending.code.clone(),
            nonce: pending.nonce.clone(),
            endpoints: endpoints.clone(),
            expires_at: pending.expires_at,
            spki_sha256,
        };
        let Some(mut qr_payload) = registry.lan_pairing_envelope(&input) else {
            registry.close_pairing();
            return json!({ "ok": false, "error": "lan_pairing_envelope_invalid" });
        };
        // The optional relay route: wait (bounded) for the relay start that is
        // still settling, then ask for this window's descriptor.
        let deadline = tokio::time::Instant::now() + RELAY_PAIRING_BUDGET;
        if let Some(mut ready) = relay_ready {
            let _ = tokio::time::timeout_at(deadline, ready.wait_for(|done| *done)).await;
        }
        let relay = self.lock().relay.clone();
        if let Some(relay) = relay {
            let descriptor = if tokio::time::Instant::now() < deadline {
                tokio::time::timeout_at(deadline, relay.pairing_descriptor(&pending.nonce))
                    .await
                    .ok()
                    .flatten()
            } else {
                None
            };
            if registry.pending_nonce().as_deref() != Some(pending.nonce.as_str()) {
                return json!({ "ok": false, "error": "lan_pairing_nonce_unavailable" });
            }
            if let (Some(descriptor), true) = (descriptor, relay.is_connected()) {
                match serde_json::from_str::<Value>(&qr_payload) {
                    Ok(Value::Object(mut envelope)) => {
                        envelope.insert("relay".into(), descriptor);
                        qr_payload = Value::Object(envelope).to_string();
                    }
                    _ => {
                        registry.close_pairing();
                        return json!({ "ok": false, "error": "lan_pairing_envelope_invalid" });
                    }
                }
            }
        }
        json!({
            "ok": true,
            "code": pending.code,
            "expiresAt": pending.expires_at,
            "endpoints": endpoints,
            "qrPayload": qr_payload,
        })
    }

    fn registry(&self) -> Option<ComposedBridge> {
        self.lock()
            .bridge
            .as_ref()
            .map(|bridge| bridge.composed.clone())
    }

    pub fn list_devices(&self) -> Value {
        match self.registry() {
            Some(bridge) => json!({ "ok": true, "devices": bridge.registry.list_devices() }),
            None => json!({ "ok": false, "error": "bridge_not_ready" }),
        }
    }

    /// `revokeDevice`: access first, then the phone's push token with it.
    pub async fn revoke_device(&self, device_id: Option<&Value>) -> Value {
        let Some(bridge) = self.registry() else {
            return json!({ "ok": false, "error": "bridge_not_ready" });
        };
        let Some(device_id) = device_id
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            return json!({ "ok": false, "error": "device_id_invalid" });
        };
        let Ok(outcome) = bridge.registry.revoke_device(device_id).await else {
            return json!({ "ok": false, "error": "device_registry_revoke_failed" });
        };
        let ok = outcome.get("ok") == Some(&Value::Bool(true));
        let already_revoked =
            !ok && outcome.get("error").and_then(Value::as_str) == Some("device_not_found");
        if !ok && !already_revoked {
            return outcome;
        }
        let device_count = if already_revoked {
            json!(bridge.registry.device_count())
        } else {
            outcome.get("deviceCount").cloned().unwrap_or(Value::Null)
        };
        let push = self.lock().push.clone();
        let push_token_removed = match push {
            Some(push) => push.revoke(device_id).await.unwrap_or(false),
            None => false,
        };
        if already_revoked {
            json!({ "ok": true, "deviceCount": device_count, "accessAlreadyRevoked": true, "pushTokenRemoved": push_token_removed })
        } else {
            json!({ "ok": true, "deviceCount": device_count, "pushTokenRemoved": push_token_removed })
        }
    }

    /// `renameDevice` (Devices screen, "Rename"): the owner's label, durable
    /// before memory shows it. Works with phone access off.
    pub async fn rename_device(&self, params: &Value) -> Value {
        let Some(bridge) = self.registry() else {
            return json!({ "ok": false, "error": "bridge_not_ready" });
        };
        let device_id = params.get("deviceId").cloned().unwrap_or(Value::Null);
        let name = params.get("name").cloned().unwrap_or(Value::Null);
        bridge.registry.rename_device(&device_id, &name).await
    }

    /// `revokeAllDevices` ("Revoke all others"): every paired device in one
    /// write (held streams end, the relay hears each revocation), then each
    /// one's push token. Push cleanup that fails does not undo the revocation;
    /// it is reported as a count. Counts only, never the ids.
    pub async fn revoke_all_devices(&self) -> Value {
        let Some(bridge) = self.registry() else {
            return json!({ "ok": false, "error": "bridge_not_ready" });
        };
        let Ok(outcome) = bridge.registry.revoke_all_devices().await else {
            return json!({ "ok": false, "error": "device_registry_revoke_failed" });
        };
        let push = self.lock().push.clone();
        let mut push_tokens_removed = 0usize;
        if let Some(push) = push {
            for device_id in &outcome.revoked_device_ids {
                if push.revoke(device_id).await == Ok(true) {
                    push_tokens_removed += 1;
                }
            }
        }
        json!({
            "ok": true,
            "deviceCount": outcome.device_count,
            "revokedCount": outcome.revoked_device_ids.len(),
            "pushTokensRemoved": push_tokens_removed,
        })
    }

    pub async fn read_audit(&self, limit: Option<Value>) -> Value {
        match self.registry() {
            Some(bridge) => bridge.audit.read(limit).await,
            None => json!({ "ok": false, "error": "bridge_not_ready" }),
        }
    }

    pub async fn notify_phones(&self, params: Value) -> Value {
        let push = self.lock().push.clone();
        match push {
            Some(push) => push.notify(params).await,
            None => json!({ "ok": false, "error": "push_token_store_unavailable" }),
        }
    }

    /// host.mjs `dispatch`: one method name in, one envelope out; an unknown
    /// method is answered, never fatal.
    pub async fn dispatch(&self, method: &str, params: Value) -> Value {
        match method {
            "openRegistry" => self.open_registry(params).await,
            "start" => self.start(params).await,
            "stop" => self.stop().await,
            "getState" => self.get_state(),
            "openPairing" => self.open_pairing().await,
            "listDevices" => self.list_devices(),
            "revokeDevice" => self.revoke_device(params.get("deviceId")).await,
            "renameDevice" => self.rename_device(&params).await,
            "revokeAllDevices" => self.revoke_all_devices().await,
            "readAudit" => self.read_audit(params.get("limit").cloned()).await,
            "notifyPhones" => self.notify_phones(params).await,
            _ => json!({ "ok": false, "error": "mobile_bridge_request_invalid" }),
        }
    }
}
