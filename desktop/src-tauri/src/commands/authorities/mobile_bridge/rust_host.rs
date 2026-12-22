//! The phone bridge hosted in Rust, in this process (owner, 17 Dec 2026,
//! option C). The other side of the seam in `in_process_host.rs`.
//!
//! - [`InProcessEngine`]: the bridge's `Engine` on the shell's native routes,
//!   called in process as the local owner's session (`proxy::in_process`),
//!   where the Node bridge went through the proxy over loopback HTTP with the
//!   private host capability.
//! - [`RustBridgeHost`]: `InProcessBridgeHost` on the crate's
//!   `BlockingBridgeRuntime`, composed from the real parts.
//! - [`rust_bridge_factory`]: what `MobileBridgeConfig::in_process_host` is
//!   set to in production (commands/authorities/mod.rs): audit chain, push
//!   store and companion relay are part d's, beside the registry.
//! - [`install_web_remote_service`]: the Web remote service on the same phone
//!   policy and engine, installed before the native routes are built.
use super::*;

use codevalanche_phone_bridge::compose::{normalize_desktop_session, web_remote::web_remote_dispatch, EngineFactory, PhoneBridgeComponents, PhoneBridgeOptions};
use codevalanche_phone_bridge::listener::{BlockingBridgeRuntime, CallError, StartContext, SystemInterfaces};
use codevalanche_phone_bridge::pairing::{DeviceKindGate, DeviceKinds};
use std::time::Instant;
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse};
use std::sync::OnceLock;

/// Where the engine's native routes are: the proxy origin, known now or later.
#[derive(Clone)]
enum Origin {
    Fixed(String),
    /// Set once the proxy is up (the Web remote service exists before it).
    Later(&'static OnceLock<String>),
}

/// The bridge's engine: the shell's native routes, in process.
#[derive(Clone)]
pub struct InProcessEngine {
    origin: Origin,
}

impl InProcessEngine {
    pub fn for_origin(origin: impl Into<String>) -> Self {
        Self { origin: Origin::Fixed(origin.into()) }
    }
}

impl Engine for InProcessEngine {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let browser_catalog = matches!(&self.origin, Origin::Later(_));
        let origin = match &self.origin {
            Origin::Fixed(origin) => Some(origin.clone()),
            Origin::Later(cell) => cell.get().cloned(),
        };
        Box::pin(async move {
            let origin = origin.ok_or_else(|| EngineError("native_proxy_unavailable".into()))?;
            let method = ::http::Method::from_bytes(request.method.as_bytes())
                .map_err(|_| EngineError("upstream_request_invalid".into()))?;
            let call = crate::proxy::in_process::NativeCall {
                method,
                path: request.path,
                body: request.body,
                message_route: request.message_route,
                browser_catalog,
                command: command_of(&request.headers),
            };
            let reply = crate::proxy::in_process::call(&origin, call)
                .await
                .map_err(|code| EngineError(code.into()))?;
            // Behind the native proxy, as the Node bridge's managed fetch was.
            Ok(normalize_desktop_session(
                EngineResponse {
                    status: reply.status,
                    content_type: reply.content_type,
                    body: reply.body,
                    command_replayed: reply.command_replayed,
                },
                true,
            ))
        })
    }
}

/// The bridge's command id and scope headers, as the in-process call carries them.
fn command_of(headers: &[(&'static str, String)]) -> Option<(String, String)> {
    use codevalanche_phone_bridge::policy::dispatch::{COMMAND_ID_HEADER, COMMAND_SCOPE_HEADER};
    let value = |name: &str| headers.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
    Some((value(COMMAND_ID_HEADER)?, value(COMMAND_SCOPE_HEADER)?))
}

/// One engine per start: the proxy named by the start's `target`.
pub struct InProcessEngineFactory;

impl EngineFactory for InProcessEngineFactory {
    fn engine(&self, context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        Ok(Arc::new(InProcessEngine::for_origin(context.target.clone())))
    }
}

/// `InProcessBridgeHost` on the Rust runtime.
pub struct RustBridgeHost {
    runtime: Option<BlockingBridgeRuntime>,
    kill: Arc<dyn Fn() + Send + Sync>,
}

impl RustBridgeHost {
    pub fn new(runtime: BlockingBridgeRuntime) -> Self {
        let kill = runtime.kill_switch();
        Self { runtime: Some(runtime), kill }
    }
}

fn host_error(error: CallError) -> HostProcessError {
    match error {
        CallError::Timeout => HostProcessError::Timeout,
        CallError::Exited => HostProcessError::Exited,
        CallError::Unavailable => HostProcessError::Unavailable,
    }
}

impl InProcessBridgeHost for RustBridgeHost {
    fn call(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, HostProcessError> {
        let runtime = self.runtime.as_ref().ok_or(HostProcessError::Exited)?;
        runtime.call(method, params, timeout).map_err(host_error)
    }
    fn kill_switch(&self) -> Arc<dyn Fn() + Send + Sync> {
        Arc::clone(&self.kill)
    }
    fn shutdown(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown();
        }
    }
    fn has_exited(&self) -> bool {
        self.runtime.as_ref().is_none_or(BlockingBridgeRuntime::is_closed)
    }
}

fn bridge_log() -> codevalanche_phone_bridge::registry::Logger {
    Arc::new(|message: &str, detail: Value| {
        crate::logging::info(&format!("phone_bridge_{message}"), Some(detail));
    })
}

/// One composition for every bring-up of this process. The files it keeps
/// beside the registry are the Node host's (audit-log.jsonl, push-tokens.json,
/// companion-relay-*), in the same formats: a profile moves between the two
/// hosts with nothing lost.
fn components_with(
    engine: Arc<dyn EngineFactory>,
    relay_origin: Option<&str>,
    device_kinds: Arc<dyn DeviceKindGate>,
) -> Arc<PhoneBridgeComponents> {
    let mut options = PhoneBridgeOptions::new(engine);
    options.log = bridge_log();
    options.relay_origin = relay_origin.map(str::to_owned);
    options.device_kinds = device_kinds;
    Arc::new(PhoneBridgeComponents::new(options))
}

/// The two switches of this profile, as the bridge reads them per request:
/// phones and the legacy browser follow `phoneCompanion`, PCs follow
/// `remotePcs` (several PCs, 18 Dec 2026). Re-read at most once a second, so
/// a busy phone does not read two files per request.
pub struct ProfileDeviceKinds {
    profile: PathBuf,
    cached: Mutex<Option<(Instant, DeviceKinds)>>,
    mode: BridgeMode,
}

impl ProfileDeviceKinds {
    pub fn new(profile: &Path) -> Self {
        Self { profile: profile.to_path_buf(), cached: Mutex::new(None), mode: BridgeMode::for_profile(profile) }
    }
}

impl DeviceKindGate for ProfileDeviceKinds {
    fn kinds(&self) -> DeviceKinds {
        let mut cached = self.cached.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((read_at, kinds)) = *cached {
            if read_at.elapsed() < Duration::from_secs(1) {
                return kinds;
            }
        }
        let kinds = DeviceKinds {
            phones: self.mode == BridgeMode::Phone && crate::feature_flags::is_phone_companion_enabled(&self.profile),
            pcs: crate::feature_flags::is_remote_pcs_enabled(&self.profile),
        };
        *cached = Some((Instant::now(), kinds));
        kinds
    }
}

/// A factory over any engine and relay origin (tests: their engine, no relay).
/// Phones only, as before PCs existed.
pub fn rust_bridge_factory_with(engine: Arc<dyn EngineFactory>, relay_origin: Option<&str>) -> InProcessBridgeFactory {
    rust_bridge_factory_with_kinds(engine, relay_origin, Arc::new(DeviceKinds::PHONES_ONLY))
}

/// The same with the kinds this bridge accepts.
pub fn rust_bridge_factory_with_kinds(
    engine: Arc<dyn EngineFactory>,
    relay_origin: Option<&str>,
    device_kinds: Arc<dyn DeviceKindGate>,
) -> InProcessBridgeFactory {
    let kinds = device_kinds.kinds();
    let mode = if kinds.pcs && !kinds.phones { BridgeMode::Pcs } else { BridgeMode::Phone };
    bridge_transport(engine, relay_origin, device_kinds, mode)
}

fn bridge_transport(
    engine: Arc<dyn EngineFactory>,
    relay_origin: Option<&str>,
    device_kinds: Arc<dyn DeviceKindGate>,
    mode: BridgeMode,
) -> InProcessBridgeFactory {
    let components = components_with(engine, relay_origin, device_kinds);
    Arc::new(move || {
        let runtime = lan_runtime(components.clone(), mode).map_err(host_error)?;
        Ok(Box::new(RustBridgeHost::new(runtime)) as Box<dyn InProcessBridgeHost>)
    })
}

/// The LAN-capable host. In this crate's tests the LAN is decided and
/// reported exactly as in production, but every socket is bound on
/// 127.0.0.1 and the only "home network" address advertised is 127.0.0.1,
/// so a test run never listens on the network and a test client can still
/// dial what the key names.
///
/// Phones: on the LAN whenever an identity exists. PCs alone: 127.0.0.1 by
/// default, the LAN and the relay only while pairing is open or a PC is
/// paired.
fn lan_runtime(components: Arc<PhoneBridgeComponents>, mode: BridgeMode) -> Result<BlockingBridgeRuntime, CallError> {
    #[cfg(not(test))]
    let interfaces: Arc<dyn codevalanche_phone_bridge::listener::NetworkInterfaces> = Arc::new(SystemInterfaces);
    #[cfg(test)]
    let interfaces: Arc<dyn codevalanche_phone_bridge::listener::NetworkInterfaces> =
        Arc::new(codevalanche_phone_bridge::listener::FixedInterfaces(vec![codevalanche_phone_bridge::listener::InterfaceAddress {
            name: "Test network".into(),
            address: std::net::Ipv4Addr::LOCALHOST.into(),
            internal: false,
        }]));
    let runtime = codevalanche_phone_bridge::listener::BridgeRuntime::new(components, interfaces);
    let runtime = match mode {
        BridgeMode::Phone => runtime,
        BridgeMode::Pcs => runtime.lan_on_demand(),
    };
    #[cfg(test)]
    let runtime = runtime.lan_sockets_on_loopback_for_tests();
    BlockingBridgeRuntime::from_runtime(runtime)
}

/// Bind the host to the existing proxy and its current session. Only this
/// side owns the listener and certificate. The PC client has neither.
pub(crate) fn shell_config(
    profile: &Path,
    sidecar_origin: String,
    launch_token: String,
    session_secret: Option<String>,
    tls_host: Option<PathBuf>,
) -> MobileBridgeConfig {
    let kinds = ProfileDeviceKinds::new(profile);
    MobileBridgeConfig {
        mode: kinds.mode,
        user_data_path: profile.to_owned(),
        sidecar_origin,
        launch_token,
        session_secret,
        tls_host,
        tls_spawn_hook: None,
        tls_result_hook: None,
        tls_before_spawn_hook: None,
        tls_after_spawn_hook: None,
        in_process_host: Some(rust_bridge_factory(kinds)),
    }
}

/// THE production switch: the Rust bridge on the native routes in process,
/// with this desktop's companion relay and this profile's `phoneCompanion` /
/// `remotePcs` switches. With PCs alone the relay registers only while the
/// listener is on the LAN.
pub fn rust_bridge_factory(kinds: ProfileDeviceKinds) -> InProcessBridgeFactory {
    let mode = kinds.mode;
    bridge_transport(
        Arc::new(InProcessEngineFactory),
        Some(codevalanche_phone_bridge::relay::owner::COMPANION_RELAY_PUBLIC_ORIGIN),
        Arc::new(kinds),
        mode,
    )
}

/// The same bridge with no relay: LAN only, no relay files, no network
/// beyond the LAN listener (the shell's tests).
pub fn rust_bridge_factory_lan_only() -> InProcessBridgeFactory {
    rust_bridge_factory_with(Arc::new(InProcessEngineFactory), None)
}

// ── Web remote ──────────────────────────────────────────────────────────────

static WEB_REMOTE_ORIGIN: OnceLock<String> = OnceLock::new();

/// The proxy is up: Web remote's engine calls reach its native routes.
pub fn bind_web_remote_origin(origin: &str) {
    let _ = WEB_REMOTE_ORIGIN.set(origin.to_owned());
}

/// The browser access gate and the signed-in account that owns Web remote.
struct ShellOwnerGate {
    profile: PathBuf,
}

impl codevalanche_phone_bridge::web_remote::authority::OwnerGate for ShellOwnerGate {
    fn build_gate(&self) -> bool {
        crate::feature_flags::web_remote_enabled_for(Some(&self.profile))
    }
    fn owner(&self) -> Option<String> {
        crate::fn7_auth::installed()?.custody.as_ref()?.web_remote_owner()
    }
}

#[path = "web_access.rs"]
mod web_access;

/// The route rechecks the owner and session before provisioning this service.
pub fn install_web_remote_service(profile: &Path) {
    crate::native_route_extensions::web_remote::install_service(Arc::new(web_access::BrowserAccess::new(profile)));
}

#[cfg(test)]
mod command_tests {
    use super::command_of;

    #[test]
    fn the_bridge_command_travels_only_with_its_scope() {
        let both = vec![("x-codevalanche-command-id", "cmd_12345678".to_owned()), ("x-codevalanche-command-scope", "device:dev_1".to_owned())];
        assert_eq!(command_of(&both), Some(("cmd_12345678".to_owned(), "device:dev_1".to_owned())));
        assert_eq!(command_of(&both[..1]), None);
        assert_eq!(command_of(&[]), None);
    }
}
