#![allow(dead_code)]
pub use astra121_pty_tests::pty;
use serde_json::Value;
use std::{sync::Arc, time::Duration};

#[path = "../../../../desktop/src-tauri/src/sidecar_supervisor/demand.rs"]
pub mod demand;

#[path = "../../../../desktop/src-tauri/src/contained_process.rs"]
pub mod contained_process;
#[path = "../../../../desktop/src-tauri/src/sidecar_supervisor.rs"]
pub mod sidecar_supervisor;
pub mod logging {
    pub fn info(_: &str, _: Option<serde_json::Value>) {}
    pub fn warn(_: &str, _: Option<serde_json::Value>) {}
    pub fn error(_: &str, _: Option<serde_json::Value>) {}
}

#[macro_export]
macro_rules! shell_log { ($level:ident, $($argument:tt)*) => {{ let _ = format_args!($($argument)*); }}; }
pub mod sidecar {
    pub fn random_secret_hex() -> String {
        uuid::Uuid::new_v4().simple().to_string().repeat(2)
    }
}
pub mod commands {
    pub mod authorities {
        pub use crate::sidecar_http;
        pub mod private_acl {
            pub fn secure_private_path(_: &std::path::Path, _: bool) -> Result<(), String> {
                Ok(())
            }
        }
        // Transport and lifecycle authentication use the production modules;
        // unrelated process/dispatch effects are controlled by the fixture.
        pub mod backend_lifecycle_control {
            pub const CALLBACK_PATH: &str = "/__codevalanche_native/run-lifecycle/v1";
            pub const MAX_BODY_BYTES: usize = 262_144;
            pub const MAX_BROWSER_WIRE_BODY_BYTES: usize = MAX_BODY_BYTES * 2 + 4096;
            pub const RESPONSE_SIGNATURE_HEADER: &str = "x-codevalanche-backend-response-signature";
            pub struct BackendLifecycleControl(
                pub std::sync::Arc<fn5_browser_handoff_control_contracts::Harness>,
            );
            impl BackendLifecycleControl {
                pub fn handle(
                    &self,
                    method: &str,
                    path: &str,
                    headers: &http::HeaderMap,
                    body: &[u8],
                ) -> (u16, serde_json::Value) {
                    self.0.handle_at(method, path, headers, body)
                }
                pub fn sign_response(
                    &self,
                    status: u16,
                    request: &[u8],
                    response: &[u8],
                ) -> Option<String> {
                    self.0.signature(status, request, response)
                }
            }
        }
    }
}
#[path = "../../../../desktop/src-tauri/src/proxy/mod.rs"]
pub mod proxy;
#[path = "../../../../desktop/src-tauri/src/native_route_extensions.rs"]
pub mod native_route_extensions;
#[cfg(all(debug_assertions, feature = "browser-ingress-queue-fixture"))]
pub fn assert_queued_browser_mutation(root: &std::path::Path, with_demand: bool, logout: bool) {
    proxy::browser::assert_queued_browser_mutation(root, with_demand, logout);
}
pub struct CallbackFixture {
    pub harness: Arc<fn5_browser_handoff_control_contracts::Harness>,
    _control: Arc<commands::authorities::backend_lifecycle_control::BackendLifecycleControl>,
    statistics: Arc<CallbackStatistics>,
}
#[derive(Default)]
struct CallbackStatistics {
    signed_handoffs: std::sync::atomic::AtomicUsize,
    retired_generations: std::sync::atomic::AtomicUsize,
}
impl CallbackFixture {
    pub fn statistics(&self) -> Value {
        use std::sync::atomic::Ordering;
        serde_json::json!({"signedHandoffs":self.statistics.signed_handoffs.load(Ordering::SeqCst),"retiredGenerations":self.statistics.retired_generations.load(Ordering::SeqCst)})
    }
}
pub fn register_callback_fixture(proxy: &proxy::AuthenticatedProxy) -> CallbackFixture {
    let harness = Arc::new(fn5_browser_handoff_control_contracts::Harness::new());
    harness.configure();
    let control = Arc::new(
        commands::authorities::backend_lifecycle_control::BackendLifecycleControl(harness.clone()),
    );
    proxy::register_backend_lifecycle(proxy.origin(), &control).unwrap();
    CallbackFixture {
        harness,
        _control: control,
        statistics: Arc::new(CallbackStatistics::default()),
    }
}
/// The production lifecycle gate calls the actual handoff adapter with the jar
/// captured from this proxy. Only unrelated update/process services stay stubbed.
pub fn register_real_browser_callback_fixture(
    proxy: &proxy::AuthenticatedProxy,
) -> CallbackFixture {
    let jar = proxy.jar().clone();
    let statistics = Arc::new(CallbackStatistics::default());
    let dispatch_statistics = statistics.clone();
    let retire_statistics = statistics.clone();
    let harness = Arc::new(
        fn5_browser_handoff_control_contracts::Harness::with_browser_dispatch_at(
            proxy.origin(),
            Arc::new(move |request| {
                dispatch_statistics
                    .signed_handoffs
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                proxy::browser_handoff::dispatch(jar.clone(), request)
            }),
            Arc::new(move |generation| {
                retire_statistics
                    .retired_generations
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                proxy::browser_handoff::retire_generation(generation)
            }),
        ),
    );
    harness.configure();
    let control = Arc::new(
        commands::authorities::backend_lifecycle_control::BackendLifecycleControl(harness.clone()),
    );
    proxy::register_backend_lifecycle(proxy.origin(), &control).unwrap();
    CallbackFixture {
        harness,
        _control: control,
        statistics,
    }
}
pub fn host_capability(origin: &str) -> Option<String> {
    proxy::host_capability_for_origin(origin)
}

#[path = "../../../../desktop/src-tauri/src/commands/authorities/sidecar_http.rs"]
pub mod sidecar_http;
pub fn private_census(
    origin: &str,
) -> Result<sidecar_http::SidecarResponse, sidecar_http::SidecarHttpError> {
    request_node_census(origin, &"a".repeat(64), &"b".repeat(64))
}

pub fn request_node_census(
    origin: &str,
    launch: &str,
    admission: &str,
) -> Result<sidecar_http::SidecarResponse, sidecar_http::SidecarHttpError> {
    sidecar_http::request_private_get_json(
        origin,
        "/api/codevalanche-desktop/node-lifecycle/idle",
        launch,
        admission,
        Some(Duration::from_secs(3)),
    )
}

// Compile the production registration adapter against the real PTY type and
// the exact fields it uses from RegisteredAuthorities. Unrelated GUI services
// and the update authority's business implementation stay outside this harness.
pub struct BackendBootstrapConfig {
    pub proxy_origin: String,
    pub sidecar_origin: String,
    pub launch_token: String,
    pub admission_secret: String,
}
pub struct NativeUpdateObservation(pub serde_json::Value);
pub struct NativeAccountObservation(pub std::sync::Mutex<serde_json::Value>);
pub struct NativeMobileObservation;
impl NativeMobileObservation {
    pub fn invoke(&self, _: &str, _: &Value) -> Value {
        serde_json::json!({"ok":false,"error":"feature_disabled"})
    }
    pub fn access_enabled(&self) -> bool {
        false
    }
}
impl NativeAccountObservation {
    pub fn set_demand_gate(&self, _: Arc<dyn Fn() -> Result<Box<dyn Send>, String> + Send + Sync>) {
    }
    pub fn invoke(&self, path: &str, _: &Value) -> Value {
        assert_eq!(path, "accountAuth.onState");
        self.0.lock().unwrap().clone()
    }
}
impl NativeUpdateObservation {
    pub fn invoke(&self, path: &str, _: &serde_json::Value) -> serde_json::Value {
        assert_eq!(path, "updates.observeRestart");
        self.0.clone()
    }
}
pub struct RegisteredAuthorities {
    pub pty: Arc<pty::PtyAuthorityImpl>,
    pub update: Arc<NativeUpdateObservation>,
    pub backend_bootstrap: Option<Arc<BackendBootstrapConfig>>,
    pub account_auth: Arc<NativeAccountObservation>,
    pub mobile_bridge: Arc<NativeMobileObservation>,
}
#[path = "../../../../desktop/src-tauri/src/commands/authorities/node_residency.rs"]
mod node_residency;

pub fn observe_lifecycle(
    supervisor: &sidecar_supervisor::SidecarSupervisor,
    observe: Arc<dyn Fn(bool) + Send + Sync>,
) {
    supervisor
        .status()
        .set_native_lifecycle_observer(Arc::new(move |event| observe(event.ready)));
}

pub fn private_mutation(
    origin: &str,
    cookie: &str,
) -> Result<sidecar_http::SidecarResponse, sidecar_http::SidecarHttpError> {
    sidecar_http::request_private_json(
        origin,
        "/mutation",
        &serde_json::json!({"write":true}),
        &"a".repeat(64),
        &"b".repeat(64),
        Some(cookie),
        Some(Duration::from_secs(2)),
    )
}

/// Only this evidence fixture has no native producers; the shipped adapter
/// joins the actual PTY/native activity authorities instead.
pub fn combine_headless_census(
    node: &serde_json::Value,
) -> sidecar_supervisor::demand::IdleObservation {
    sidecar_supervisor::demand_observation::combine(
        &serde_json::json!({"ok":true,"observation":{"schema":"codevalanche.update-restart-activity@1","activeTaskCount":0}}),
        node,
        Some(0),
    )
}

pub fn mutation_cookie_context(
    jar: &proxy::cookies::SessionCookieJar,
    now: u64,
) -> Option<uuid::Uuid> {
    jar.current_bound(now)
        .map(|(_, context)| context.mutation_id())
}
pub fn exact_cookie_context(
    jar: &proxy::cookies::SessionCookieJar,
    now: u64,
) -> Option<uuid::Uuid> {
    jar.current_bound(now)
        .map(|(_, context)| context.opaque_id())
}

pub use proxy::browser_auth;
pub fn native_guest_provenance(jar: &proxy::cookies::SessionCookieJar) -> bool {
    jar.has_native_local_owner()
}
