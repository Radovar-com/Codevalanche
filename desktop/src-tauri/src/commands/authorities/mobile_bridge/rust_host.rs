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
use codevalanche_phone_bridge::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse};
use std::sync::OnceLock;

pub(crate) fn shell_config(
    profile: &Path,
    sidecar_origin: String,
    launch_token: String,
    session_secret: Option<String>,
    tls_host: Option<PathBuf>,
) -> MobileBridgeConfig {
    MobileBridgeConfig {
        user_data_path: profile.to_owned(),
        // The native proxy supplies this launch's existing session.
        sidecar_origin,
        launch_token,
        session_secret,
        tls_host,
        tls_spawn_hook: None,
        tls_result_hook: None,
        tls_before_spawn_hook: None,
        tls_after_spawn_hook: None,
        in_process_host: Some(rust_bridge_factory()),
    }
}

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
fn components_with(engine: Arc<dyn EngineFactory>, relay_origin: Option<&str>) -> Arc<PhoneBridgeComponents> {
    let mut options = PhoneBridgeOptions::new(engine);
    options.log = bridge_log();
    options.relay_origin = relay_origin.map(str::to_owned);
    Arc::new(PhoneBridgeComponents::new(options))
}

/// A factory over any engine and relay origin (tests: their engine, no relay).
pub fn rust_bridge_factory_with(engine: Arc<dyn EngineFactory>, relay_origin: Option<&str>) -> InProcessBridgeFactory {
    let components = components_with(engine, relay_origin);
    Arc::new(move || {
        let runtime = BlockingBridgeRuntime::new(components.clone(), Arc::new(SystemInterfaces))
            .map_err(host_error)?;
        Ok(Box::new(RustBridgeHost::new(runtime)) as Box<dyn InProcessBridgeHost>)
    })
}

/// THE production switch: the Rust bridge on the native routes in process,
/// with this desktop's companion relay (host.mjs: `COMPANION_RELAY_PUBLIC_ORIGIN`).
pub fn rust_bridge_factory() -> InProcessBridgeFactory {
    rust_bridge_factory_with(
        Arc::new(InProcessEngineFactory),
        Some(codevalanche_phone_bridge::relay::owner::COMPANION_RELAY_PUBLIC_ORIGIN),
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

/// The compiled phone gate and the signed-in account that owns Web remote.
struct ShellOwnerGate {
    profile: PathBuf,
}

impl codevalanche_phone_bridge::web_remote::authority::OwnerGate for ShellOwnerGate {
    fn build_gate(&self) -> bool {
        crate::feature_flags::is_phone_companion_enabled_for(Some(&self.profile))
    }
    fn owner(&self) -> Option<String> {
        crate::fn7_auth::installed()?.custody.as_ref()?.web_remote_owner()
    }
}

/// The relay link is part d's; until it lands Web remote cannot connect, and
/// the owner is told `web_remote_unavailable` exactly as before.
struct NoRelayLink;

impl codevalanche_phone_bridge::web_remote::service::RelayLink for NoRelayLink {
    fn start(
        &self,
        _spec: codevalanche_phone_bridge::web_remote::service::LinkSpec,
        _adapter: Arc<dyn codevalanche_phone_bridge::web_remote::service::RelayAdapter>,
        _devices: Arc<dyn codevalanche_phone_bridge::web_remote::service::DeviceSource>,
    ) -> codevalanche_phone_bridge::web_remote::codec::BoxFuture<
        '_,
        codevalanche_phone_bridge::web_remote::codec::Result<Arc<dyn codevalanche_phone_bridge::web_remote::service::RelayChannel>>,
    > {
        Box::pin(async { codevalanche_phone_bridge::web_remote::codec::fail("web_remote_unavailable") })
    }
}

/// The running service, as the owner's route reaches it.
struct WebRemoteAdapter(codevalanche_phone_bridge::web_remote::BlockingService);

impl crate::native_route_extensions::web_remote::WebRemoteService for WebRemoteAdapter {
    fn enable(&self) -> Result<Value, String> {
        codevalanche_phone_bridge::web_remote::OwnerService::enable(&self.0)
    }
    fn disable(&self) {
        codevalanche_phone_bridge::web_remote::OwnerService::disable(&self.0)
    }
    fn state(&self) -> Value {
        codevalanche_phone_bridge::web_remote::OwnerService::state(&self.0)
    }
    fn open_pairing(&self) -> Result<Value, String> {
        codevalanche_phone_bridge::web_remote::OwnerService::open_pairing(&self.0)
    }
    fn approve(&self, request_id: &str, code: &str) -> Result<(), String> {
        codevalanche_phone_bridge::web_remote::OwnerService::approve(&self.0, request_id, code)
    }
    fn deny(&self, request_id: &str) {
        codevalanche_phone_bridge::web_remote::OwnerService::deny(&self.0, request_id)
    }
    fn revoke(&self, request_id: &str) {
        codevalanche_phone_bridge::web_remote::OwnerService::revoke(&self.0, request_id)
    }
    fn sign_out_all_browsers(&self) {
        codevalanche_phone_bridge::web_remote::OwnerService::sign_out_all_browsers(&self.0)
    }
}

/// Builds the Web remote service for this profile (no relay yet: part d).
pub fn web_remote_service(user_data_path: &Path) -> Option<Arc<dyn crate::native_route_extensions::web_remote::WebRemoteService>> {
    use codevalanche_phone_bridge::web_remote::{codec::SystemClock, service::ServiceConfig, BlockingService};
    let engine: Arc<dyn Engine> = Arc::new(InProcessEngine { origin: Origin::Later(&WEB_REMOTE_ORIGIN) });
    let (policy, dispatch) = web_remote_dispatch(engine, None, bridge_log());
    let config = ServiceConfig {
        private_root: Some(user_data_path.join("web-remote")),
        relay: None,
        gate: Arc::new(ShellOwnerGate { profile: user_data_path.to_path_buf() }),
        verifier: None,
        policy,
        dispatch,
        link: Arc::new(NoRelayLink),
        clock: Arc::new(SystemClock),
    };
    let service = BlockingService::new(config).ok()?;
    Some(Arc::new(WebRemoteAdapter(service)))
}

/// Installs the Web remote service before the native routes are built.
pub fn install_web_remote_service(user_data_path: &Path) {
    if let Some(service) = web_remote_service(user_data_path) {
        crate::native_route_extensions::web_remote::install_service(service);
    }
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
