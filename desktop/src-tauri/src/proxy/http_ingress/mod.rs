//! Native request-gate stage at the existing HTTP entry. Allowed API requests
//! retain their current session, authorization, audit and domain authorities.
pub mod client_gone;
pub mod domains;
pub mod envelope;
pub mod extensions;
pub mod gate;
pub mod icu_subset;
mod v8_date;
pub mod kernel_client;
pub mod live_state;
pub mod models_native;
pub mod native;
mod refusal;
pub mod revocation;
pub mod routes;
pub mod session;
pub mod storage_paths;
#[cfg(test)]
#[path = "tests/mod.rs"]
mod astra131_tests;
use http::{HeaderMap, Method, Uri};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    path::Path,
    sync::{Arc, OnceLock},
};
use tokio::sync::{AcquireError, OwnedSemaphorePermit, Semaphore};

const STOP_REQUESTS: usize = 4;
const AGENT_STOP: &str = "/api/codevalanche-desktop/agent/runs/[runId]/cancel";

tokio::task_local! {
    static STOP_CAPACITY: ();
}

/// Scope the reserve to dispatch. The selected permits then follow the body
/// and blocking worker with the same ownership as ordinary permits.
pub(super) async fn with_stop_capacity<F: Future>(stop: bool, answer: F) -> F::Output {
    if stop {
        STOP_CAPACITY.scope((), answer).await
    } else {
        answer.await
    }
}

#[derive(Clone)]
struct NativeCapacity {
    ordinary: Arc<Semaphore>,
    stop: Arc<Semaphore>,
}

impl NativeCapacity {
    fn new(ordinary: usize, stop: usize) -> Self {
        Self {
            ordinary: Arc::new(Semaphore::new(ordinary)),
            stop: Arc::new(Semaphore::new(stop)),
        }
    }

    async fn acquire_owned(self) -> Result<OwnedSemaphorePermit, AcquireError> {
        self.acquire_many_owned(1).await
    }

    async fn acquire_many_owned(self, count: u32) -> Result<OwnedSemaphorePermit, AcquireError> {
        let pool = if STOP_CAPACITY.try_with(|_| ()).is_ok() {
            self.stop
        } else {
            self.ordinary
        };
        pool.acquire_many_owned(count).await
    }
}

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS";
/// Native answers for the migrated GET routes. Only meaningful with [`FLAG`].
pub const NATIVE_ROUTES_FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES";
/// Set to `1` in the sidecar's environment exactly when the shell serves the
/// native routes, which read the revocation mirror afresh on every request
/// (`revocation.rs`). Node's `codevalancheSessionRevocationMirrorIsShared`
/// keys on it, not on the flags: those can reach Node from an env file the
/// shell's own decision never reads, or stay set while the shell refuses the
/// ingress (another identity adapter).
pub const MIRROR_READER_ENV: &str = "CODEVALANCHE_DESKTOP_SHELL_READS_REVOCATION_MIRROR";
pub fn enabled(flag: Option<&str>) -> bool {
    flag == Some("1")
}

/// Whether the sidecar environment spells one of `names` in another case.
/// Node reads them through `process.env`, which ignores case on Windows, so
/// that spelling may be the value Node sees: the decision is left to Node.
/// Whether [`HttpIngress::from_values`] with `flag` and
/// [`NativeRoutesConfig::from_values`] with `native_flag` serve the native
/// routes under this environment, written into it as [`MIRROR_READER_ENV`]
/// before the sidecar is spawned with it. Every other spelling of that key is
/// dropped: Node reads `process.env`, which ignores case on Windows.
pub fn declare_mirror_reader(
    environment: &mut BTreeMap<String, String>,
    flag: Option<&str>,
    native_flag: Option<&str>,
) {
    let serves = enabled(native_flag)
        && HttpIngress::admits(
            flag,
            &environment
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str()))
                .collect(),
        );
    environment.retain(|key, _| !key.eq_ignore_ascii_case(MIRROR_READER_ENV));
    if serves {
        environment.insert(MIRROR_READER_ENV.into(), "1".into());
    }
}

fn respelled(environment: &HashMap<&str, &str>, names: &[&str]) -> bool {
    environment.keys().any(|key| {
        names
            .iter()
            .any(|name| key.eq_ignore_ascii_case(name) && key != name)
    })
}

pub struct NativeAnswer {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
    /// Whether the downstream policy must treat the answer as session-bearing.
    pub credentialed: bool,
    /// A later lot's streamed body (an event stream); `body` is then empty.
    pub stream: Option<Box<dyn extensions::ExtensionStream>>,
}

/// Everything the native routes need, read once from the environment the
/// sidecar is spawned with. Without it every admitted request is relayed.
/// The live state Node publishes is the register of the proxy's origin
/// (`live_state::register_for`), which the lifecycle callback writes.
pub struct NativeRoutesConfig {
    pub session: session::SessionConfig,
    pub domains: domains::DomainConfig,
    pub kernels: kernel_client::KernelConfig,
    /// Later lots' routes (`crate::native_route_extensions`), each under its
    /// own flag, consulted after the built-in table.
    pub extensions: extensions::ExtensionTable,
    pub relays: native::RelayCounters,
    pub answers: native::RelayCounters,
    /// Runs in the blocking task just before each domain call. Only the
    /// harness builds it (feature `native-route-test-hooks`), to make that
    /// call fail as no input can.
    #[cfg(feature = "native-route-test-hooks")]
    pub before_domain_call: Option<fn(routes::NativeRoute)>,
    /// The proxy's register, held from the proxy's start (`native::attach`).
    live: OnceLock<Arc<live_state::LiveStateRegister>>,
    stop_requests: Arc<Semaphore>,
    blocking: NativeCapacity,
    /// Bytes of request bodies the extension routes hold (`extensions::BODY_BUDGET`).
    bodies: NativeCapacity,
}
impl NativeRoutesConfig {
    pub fn from_values<'a>(
        flag: Option<&str>,
        environment: impl IntoIterator<Item = (&'a String, &'a String)>,
        standalone_dir: Option<&Path>,
    ) -> Option<Self> {
        if !enabled(flag) {
            return None;
        }
        let environment: HashMap<_, _> = environment
            .into_iter()
            .map(|(key, value)| (key.as_str(), value.as_str()))
            .collect();
        Some(Self {
            session: session::SessionConfig::from_values(&environment),
            domains: domains::DomainConfig::from_values(&environment, standalone_dir),
            kernels: kernel_client::KernelConfig::from_values(&environment),
            extensions: extensions::ExtensionTable::from_values(
                crate::native_route_extensions::REGISTERED,
                &environment,
            ),
            relays: native::RelayCounters::default(),
            answers: native::RelayCounters::default(),
            #[cfg(feature = "native-route-test-hooks")]
            before_domain_call: None,
            live: OnceLock::new(),
            stop_requests: Arc::new(Semaphore::new(STOP_REQUESTS)),
            blocking: NativeCapacity::new(native::MAX_BLOCKING_CALLS, STOP_REQUESTS),
            bodies: NativeCapacity::new(extensions::BODY_BUDGET, extensions::BODY_CEILING),
        })
    }
}

pub struct HttpIngress {
    environment: Value,
    native: Option<NativeRoutesConfig>,
}
impl HttpIngress {
    /// Select using the sidecar's actual launch environment, not a renderer
    /// header or a second independently resolved identity configuration.
    pub fn from_values<'a>(
        flag: Option<&str>,
        environment: impl IntoIterator<Item = (&'a String, &'a String)>,
    ) -> Option<Arc<Self>> {
        let environment: HashMap<_, _> = environment
            .into_iter()
            .map(|(key, value)| (key.as_str(), value.as_str()))
            .collect();
        if !Self::admits(flag, &environment) {
            return None;
        }
        let mut values = serde_json::Map::new();
        for key in [
            "NODE_ENV",
            "CODEVALANCHE_DESKTOP_ALLOWED_HOSTS",
            "CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN",
        ] {
            if let Some(value) = environment.get(key) {
                values.insert(key.into(), json!(value));
            }
        }
        Some(Arc::new(Self {
            environment: Value::Object(values),
            native: None,
        }))
    }

    fn admits(flag: Option<&str>, environment: &HashMap<&str, &str>) -> bool {
        enabled(flag)
            && environment.get("CODEVALANCHE_IDENTITY_ADAPTER").copied() == Some("desktop-cookie")
    }

    /// Attach the native routes before the ingress is handed to the proxy.
    pub fn with_native_routes(
        mut self: Arc<Self>,
        native: Option<NativeRoutesConfig>,
    ) -> Arc<Self> {
        Arc::get_mut(&mut self)
            .expect("native routes are attached before the ingress is shared")
            .native = native;
        self
    }

    pub fn native_routes(&self) -> Option<&NativeRoutesConfig> {
        self.native.as_ref()
    }

    pub(super) fn stop_request_capacity(&self, method: &Method, path: &str) -> Option<&Arc<Semaphore>> {
        if method != Method::POST || !path.ends_with("/cancel") {
            return None;
        }
        let native = self.native_routes()?;
        let canonical = legacy_path(path);
        let matched = codevalanche_agent_runtime::http::routes::route_for(&canonical)?;
        if matched.definition.path != AGENT_STOP
            || native.extensions.route_for(path)?.name != "agents"
        {
            return None;
        }
        Some(&native.stop_requests)
    }

    pub fn check(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        launch_token: &str,
    ) -> Option<NativeAnswer> {
        self.check_with_native_origin(method, uri, headers, launch_token, None)
    }

    fn check_with_native_origin(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        launch_token: &str,
        trusted_proxy_origin: Option<&str>,
    ) -> Option<NativeAnswer> {
        let headers_json: serde_json::Map<String, Value> = [
            "host",
            "origin",
            "sec-fetch-site",
            "x-codevalanche-desktop-launch-token",
        ]
        .into_iter()
        .filter_map(|name| fetch_header(headers, name).map(|value| (name.into(), json!(value))))
        .collect();
        let mut environment = self.environment.clone();
        if headers.get_all("host").iter().count() == 1 {
            if let (Some(origin), Some(host)) = (
                trusted_proxy_origin,
                headers_json.get("host").and_then(Value::as_str),
            ) {
                gate::allow_bound_native_host(&mut environment, host, origin);
            }
        }
        environment["CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"] = json!(launch_token);
        let path = legacy_path(uri.path());
        let input = json!({"adapter":"desktop-cookie", "method":method.as_str(), "pathname":path, "headers":headers_json, "env":environment});
        let mut result = gate::evaluate(&input);
        if result["ok"] == true {
            result = gate::exempt_route_guard(&input);
        }
        if result["ok"] == true {
            return None;
        }
        Some(refusal::answer(
            method,
            headers,
            result["reason"].as_str().expect("gate refusal reason"),
        ))
    }
}

pub(super) fn legacy_path(path: &str) -> String {
    for (legacy, current) in [
        ("/api/creator-desktop", "/api/codevalanche-desktop"),
        ("/api/creator", "/api/codevalanche"),
    ] {
        if path == legacy
            || path
                .strip_prefix(legacy)
                .is_some_and(|suffix| suffix.starts_with('/'))
        {
            return format!("{current}{}", &path[legacy.len()..]);
        }
    }
    path.to_owned()
}

// Node's HTTP parser exposes field bytes as Latin-1; Fetch Headers combines
// repeated values before the gate reads them. Dropping non-ASCII or keeping
// only the last value would erase hostile fetch metadata on the native path.
pub(super) fn fetch_header(headers: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<String> = headers
        .get_all(name)
        .iter()
        .map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|byte| char::from(*byte))
                .collect()
        })
        .collect();
    if values.is_empty() {
        None
    } else {
        Some(values.join(", "))
    }
}
