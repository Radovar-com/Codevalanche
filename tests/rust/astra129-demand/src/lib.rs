#![allow(dead_code)]
pub use astra121_pty_tests::pty;
use serde_json::Value;
use std::{sync::Arc, time::Duration};

#[path = "../../../../desktop/src-tauri/src/sidecar_supervisor/demand.rs"]
pub mod demand;

#[path = "../../../../desktop/src-tauri/src/contained_process.rs"]
pub mod contained_process;
/// Keep valid child standard handles in the Windows evidence host. Next's
/// boot logging requires them even when no terminal window is created.
pub fn spawn_evidence_node(
    executable: &std::path::Path,
    args: &[String],
    cwd: &std::path::Path,
    environment: &std::collections::BTreeMap<String, String>,
) -> Result<contained_process::ContainedChild, contained_process::ContainmentError> {
    let mut piped = contained_process::create_contained_suspended_piped(executable, args, cwd, environment)?;
    std::thread::spawn(move || { let _ = std::io::copy(&mut piped.stdout, &mut std::io::stdout()); });
    std::thread::spawn(move || { let _ = std::io::copy(&mut piped.stderr, &mut std::io::stderr()); });
    piped.child.resume()?;
    Ok(piped.child)
}
#[path = "../../../../desktop/src-tauri/src/sidecar_supervisor.rs"]
pub mod sidecar_supervisor;
/// The shell's log line shape on stderr, so an evidence run can read the
/// events the production modules log (`native_route_relayed`, ...).
pub mod logging {
    use std::{
        sync::OnceLock,
        time::{Instant, SystemTime, UNIX_EPOCH},
    };
    pub fn info(message: &str, details: Option<serde_json::Value>) {
        line("info", message, details)
    }
    pub fn warn(message: &str, details: Option<serde_json::Value>) {
        line("warn", message, details)
    }
    pub fn error(message: &str, details: Option<serde_json::Value>) {
        line("error", message, details)
    }
    fn line(level: &str, message: &str, details: Option<serde_json::Value>) {
        static STARTED: OnceLock<Instant> = OnceLock::new();
        let elapsed = STARTED.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0;
        let details = details.map(|value| format!(" {value}")).unwrap_or_default();
        eprintln!("{} +{elapsed:.3}ms [{level}] [codevalanche-desktop] {message}{details}", utc_now());
    }
    /// `Date.prototype.toISOString` of now.
    fn utc_now() -> String {
        let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        let (days, rest) = ((since.as_secs() / 86_400) as i64, since.as_secs() % 86_400);
        // Howard Hinnant's civil_from_days.
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = yoe + era * 400 + i64::from(month <= 2);
        format!(
            "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
            rest / 3_600,
            rest % 3_600 / 60,
            rest % 60,
            since.subsec_millis()
        )
    }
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
        // These unrelated private callback authorities are not exercised here.
        // Admission, transport, body lifetime and demand use actual modules.
        pub mod backend_lifecycle_control {
            pub const CALLBACK_PATH: &str = "/__codevalanche_native/run-lifecycle/v1";
            pub const MAX_BODY_BYTES: usize = 262_144;
            pub const MAX_BROWSER_WIRE_BODY_BYTES: usize = MAX_BODY_BYTES * 2 + 4096;
            pub const RESPONSE_SIGNATURE_HEADER: &str = "x-codevalanche-backend-response-signature";
            pub struct BackendLifecycleControl;
            impl BackendLifecycleControl {
                pub fn handle(
                    &self,
                    _: &str,
                    _: &str,
                    _: &http::HeaderMap,
                    _: &[u8],
                ) -> (u16, serde_json::Value) {
                    (503, serde_json::json!({"ok":false}))
                }
                pub fn sign_response(&self, _: u16, _: &[u8], _: &[u8]) -> Option<String> {
                    None
                }
            }
        }
    }
}
#[path = "../../../../desktop/src-tauri/src/proxy/mod.rs"]
pub mod proxy;
#[path = "../../../../desktop/src-tauri/src/native_route_extensions.rs"]
pub mod native_route_extensions;
/// The startup composition stays outside this harness: no run runtime, no
/// Projects host, so the rows that read them relay as in a shell without them.
pub mod native_composition {
    pub mod agents {
        pub fn runtime_composed() -> bool {
            false
        }
    }
    pub mod projects {
        pub fn factory(
            _: &std::collections::HashMap<&str, &str>,
        ) -> Option<crate::native_route_extensions::projects::SharedHost> {
            None
        }
    }
}
#[path = "../../../../desktop/src-tauri/src/native_route_fn7.rs"]
pub mod native_route_fn7;
#[path = "../../../../desktop/src-tauri/src/fn7_host/mod.rs"]
pub mod fn7_host;
#[path = "../../../../desktop/src-tauri/src/fn7_host/auth/mod.rs"]
pub mod fn7_auth;
#[path = "../../../../desktop/src-tauri/src/update_publisher.rs"]
pub mod update_publisher;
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
