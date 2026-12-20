//! Authenticated native loopback entry for Studio and its native authorities.
//! Credentials stay in the shell. Admitted requests use bounded native workers,
//! browser bridges, notifications or static Studio assets; unknown routes return
//! a native404 and never contact the retired backend.

pub mod bodies;
pub mod cookies;
mod forwarding;
pub(crate) mod engine_link;
use engine_link::EngineLink;
pub mod origin;
pub mod policy;
pub(crate) mod stopped_page;
pub mod studio_static;
pub mod http_ingress;
pub mod browser;
mod browser_callback;
pub mod browser_auth;
pub(crate) mod browser_handoff;
pub mod state_notifications;
mod upstream;

pub(crate) mod in_process;
pub mod terminal;
pub mod terminal_session;

use crate::commands::authorities::backend_lifecycle_control::{
    BackendLifecycleControl, CALLBACK_PATH, MAX_BROWSER_WIRE_BODY_BYTES,
};
use http_body_util::BodyExt;
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use bytes::Bytes;
use hmac::{Hmac, Mac};
use http::header::{
    HeaderMap, HeaderName, HeaderValue, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, COOKIE,
    LOCATION, ORIGIN, SET_COOKIE, UPGRADE,
};
use http::{Method, Request, Response, StatusCode, Uri};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use sha2::Sha256;
use tokio::net::TcpListener;
use tokio::sync::{watch, Semaphore};

use bodies::{declared_length_exceeds, empty_body, full_body, ProxyBody};
use cookies::SessionCookieJar;
use forwarding::{
    apply_downstream_response_policy, build_upstream_headers,
};
use stopped_page::{is_document_navigation, PageLanguage};

/// How many requests the shell has in flight at once before it stops accepting
/// more work. This is backpressure, not rejection: the extra request waits for a
/// permit rather than receiving an error, so a burst slows down instead of
/// failing.
pub const DEFAULT_MAX_CONCURRENT_REQUESTS: usize = 256;

/// Accepted HTTP connections are bounded separately from authorized requests.
/// A client that never finishes its headers has not reached request admission,
/// so request permits alone cannot protect the runtime from a slow-header flood.
pub const DEFAULT_MAX_CONCURRENT_CONNECTIONS: usize = 256;

/// An accepted client must finish each request head promptly. This applies to
/// the first, pre-auth request and to later requests on a keep-alive connection.
pub const DEFAULT_CLIENT_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);

/// The request head is the only part the shell buffers, so it carries its own
/// bound. Generous enough for a Studio request with a long cookie jar and a full
/// `sec-ch-*` set, small enough that a header flood cannot grow the process.
const MAX_REQUEST_HEADERS: usize = 128;
const MAX_HEAD_BYTES: usize = 128 * 1024;
pub(crate) const CLIENT_BOOTSTRAP_QUERY: &str = "__codevalanche_proxy_capability";
pub(crate) const HOST_CAPABILITY_HEADER: &str = "x-codevalanche-proxy-host-capability";
/// Native lifecycle callbacks served at once; one more is refused 503 busy, never queued.
pub(crate) const LIFECYCLE_CONCURRENCY: usize = 8;
use browser_callback::{BROWSER_HANDOFF_CONCURRENCY, BROWSER_HANDOFF_CONTROL_CONCURRENCY};

// Routing cell only: activity remains in the one UpdateAuthorityImpl Arc.
static BACKEND_LIFECYCLES: OnceLock<Mutex<HashMap<String, Weak<BackendLifecycleControl>>>> = OnceLock::new();

pub(crate) fn register_backend_lifecycle(origin: &str, control: &Arc<BackendLifecycleControl>) -> Result<(), &'static str> {
    let mut routes = BACKEND_LIFECYCLES.get_or_init(|| Mutex::new(HashMap::new())).lock().map_err(|_| "backend_lifecycle_unavailable")?;
    if routes.get(origin).and_then(Weak::upgrade).is_some_and(|current| !Arc::ptr_eq(&current, control)) { return Err("backend_lifecycle_already_registered"); }
    routes.insert(origin.to_owned(), Arc::downgrade(control));
    Ok(())
}

fn backend_lifecycle(origin: &str) -> Option<Arc<BackendLifecycleControl>> {
    BACKEND_LIFECYCLES.get()?.lock().ok()?.get(origin)?.upgrade()
}

#[derive(Clone)]
pub(crate) struct BridgeProxyCredentials {
    pub capability: String,
    pub message_contract: Option<String>,
}

static HOST_CAPABILITIES: OnceLock<Mutex<HashMap<String, BridgeProxyCredentials>>> = OnceLock::new();

fn host_capabilities() -> &'static Mutex<HashMap<String, BridgeProxyCredentials>> {
    HOST_CAPABILITIES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Host-only proof used by Rust authorities that intentionally call back
/// through the authenticated proxy. Nothing renderer-facing can read this map.
pub(crate) fn host_capability_for_origin(origin: &str) -> Option<String> {
    host_capabilities().lock().ok()?.get(origin).map(|entry| entry.capability.clone())
}

/// The colocated bridge gets the capability and message generation from the same launch.
pub(crate) fn bridge_proxy_credentials_for_origin(origin: &str) -> Option<BridgeProxyCredentials> {
    host_capabilities().lock().ok()?.get(origin).cloned()
}

fn register_host_capability(origin: &str, credentials: BridgeProxyCredentials) {
    if let Ok(mut registered) = host_capabilities().lock() {
        registered.insert(origin.to_owned(), credentials);
    }
}

fn unregister_host_capability(origin: &str, capability: &str) {
    if let Ok(mut registered) = host_capabilities().lock() {
        if registered
            .get(origin)
            .is_some_and(|entry| secure_eq(&entry.capability, capability))
        {
            registered.remove(origin);
        }
    }
}

fn secure_eq(expected: &str, candidate: &str) -> bool {
    let Ok(mut expected_mac) = Hmac::<Sha256>::new_from_slice(expected.as_bytes()) else {
        return false;
    };
    expected_mac.update(b"codevalanche.proxy.capability.compare.v1");
    let expected_tag = expected_mac.finalize().into_bytes();
    let Ok(mut candidate_mac) = Hmac::<Sha256>::new_from_slice(candidate.as_bytes()) else {
        return false;
    };
    candidate_mac.update(b"codevalanche.proxy.capability.compare.v1");
    candidate_mac.verify_slice(&expected_tag).is_ok()
}

struct ClientCapability {
    bootstrap: String,
    cookie: String,
    bootstrap_open: AtomicBool,
}

impl ClientCapability {
    fn new(bootstrap: String, cookie: String) -> Self {
        Self {
            bootstrap,
            cookie,
            bootstrap_open: AtomicBool::new(true),
        }
    }

    fn cookie_pair(&self) -> String {
        format!("{}={}", policy::PROXY_CLIENT_COOKIE_NAME, self.cookie)
    }

    fn has_valid_cookie(&self, headers: &HeaderMap) -> bool {
        headers
            .get(COOKIE)
            .and_then(|value| value.to_str().ok())
            .and_then(|cookies| cookie_value(cookies, policy::PROXY_CLIENT_COOKIE_NAME))
            .is_some_and(|candidate| secure_eq(&self.cookie, candidate))
    }

    fn consume_bootstrap(&self, method: &Method, uri: &Uri) -> bool {
        if method != Method::GET || uri.path() != "/studio" {
            return false;
        }
        let mut candidates = uri.query().into_iter().flat_map(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .filter(|(name, _)| name == CLIENT_BOOTSTRAP_QUERY)
        });
        let Some((_, candidate)) = candidates.next() else {
            return false;
        };
        if candidates.next().is_some() || !secure_eq(&self.bootstrap, candidate.as_ref()) {
            return false;
        }
        self.bootstrap_open
            .compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
}

fn cookie_value<'a>(header: &'a str, name: &str) -> Option<&'a str> {
    header.split(';').find_map(|part| {
        let (candidate, value) = part.trim().split_once('=')?;
        candidate
            .trim()
            .eq_ignore_ascii_case(name)
            .then_some(value.trim())
    })
}

#[derive(Debug, thiserror::Error)]
pub enum ProxyError {
    #[error("proxy_bind_failed:{0}")]
    Bind(String),
    #[error("proxy_runtime_failed:{0}")]
    Runtime(String),
    #[error("sidecar_origin_invalid:{0}")]
    SidecarOrigin(String),
}

/// Everything the proxy needs to answer a request, shared by every connection.
struct ProxyContext {
    sidecar_addr: SocketAddr,
    sidecar_authority: String,
    sidecar_origin: String,
    proxy_origin: String,
    launch_token: String,
    host_capability: String,
    client_capability: ClientCapability,
    jar: Arc<SessionCookieJar>,
    max_request_bytes: u64,
    concurrency: Arc<Semaphore>,
    lifecycle_concurrency: Arc<Semaphore>,
    browser_handoff_concurrency: Arc<Semaphore>,
    browser_handoff_control_concurrency: Arc<Semaphore>,
    connections: Arc<Semaphore>,
    client_header_read_timeout: Duration,
    /// The supervisor's lock-free phase, when there is a supervisor.
    ///
    /// Read on the request path, which is why it is atomics and not a mutex:
    /// see the lock rules at the top of [`crate::sidecar_supervisor`].
    sidecar_status: Option<Arc<crate::sidecar_supervisor::SidecarStatus>>,
    restart_grace: Duration,
    node_demand: Option<Arc<crate::sidecar_supervisor::demand::NodeDemand>>,
    static_studio: Option<Arc<studio_static::StaticStudio>>,
    http_ingress: Option<Arc<http_ingress::HttpIngress>>,
    browser: Option<Arc<browser::BrowserIngress>>,
    state_notifications: Option<Arc<state_notifications::StateNotifications>>,
}

/// How long a request whose sidecar is mid-restart waits for the replacement
/// before it is told to come back.
///
/// Bounded because the proxy holds a concurrency permit for the whole wait: an
/// unbounded hold would let one crash saturate the request semaphore and make
/// the Studio look wedged for a shell that is actually recovering. Six seconds
/// covers the measured cold sidecar boot plus the first backoff; past that the
/// honest answer is `sidecar_restarting`, which the renderer can retry.
const SIDECAR_RESTART_GRACE: Duration = Duration::from_millis(6_000);

/// How the proxy is configured for one launch.
#[derive(Clone)]
pub struct ProxyConfig {
    /// `http://127.0.0.1:<port>` of the Next sidecar.
    pub sidecar_origin: String,
    /// The per-launch value of `x-codevalanche-desktop-launch-token`.
    pub launch_token: String,
    pub max_request_bytes: u64,
    pub max_concurrent_requests: usize,
    pub max_concurrent_connections: usize,
    pub client_header_read_timeout: Duration,
    /// The sidecar supervisor's phase. `None` in tests and in any launch with
    /// no supervisor, which reproduces the previous behaviour exactly: an
    /// unreachable sidecar is `sidecar_unavailable` and nothing waits.
    pub sidecar_status: Option<Arc<crate::sidecar_supervisor::SidecarStatus>>,
    pub restart_grace: Duration,
    /// This installation's origin record ([`origin`]). `None` serves an origin
    /// for this launch only: tests and tools that run a proxy without a profile.
    pub origin_record: Option<std::path::PathBuf>,
    pub node_demand: Option<Arc<crate::sidecar_supervisor::demand::NodeDemand>>,
    pub static_studio: Option<Arc<studio_static::StaticStudio>>,
    pub http_ingress: Option<Arc<http_ingress::HttpIngress>>,
    pub browser: Option<Arc<browser::BrowserIngress>>,
    pub state_notifications: Option<Arc<state_notifications::StateNotifications>>,
}

impl ProxyConfig {
    pub fn new(sidecar_origin: impl Into<String>, launch_token: impl Into<String>) -> Self {
        Self {
            sidecar_origin: sidecar_origin.into(),
            launch_token: launch_token.into(),
            max_request_bytes: bodies::resolve_max_request_bytes(
                std::env::var(bodies::MAX_REQUEST_BYTES_ENV).ok().as_deref(),
            ),
            max_concurrent_requests: DEFAULT_MAX_CONCURRENT_REQUESTS,
            max_concurrent_connections: DEFAULT_MAX_CONCURRENT_CONNECTIONS,
            client_header_read_timeout: DEFAULT_CLIENT_HEADER_READ_TIMEOUT,
            sidecar_status: None,
            restart_grace: SIDECAR_RESTART_GRACE,
            origin_record: None,
            node_demand: None,
            static_studio: None,
            http_ingress: None,
            browser: None,
            state_notifications: None,
        }
    }

    /// Serve the installation's one Studio origin, kept at `record`.
    pub fn with_origin_record(mut self, record: std::path::PathBuf) -> Self {
        self.origin_record = Some(record);
        self
    }

    /// Bind this proxy to the shell's sidecar supervisor.
    ///
    /// Without it a crash is terminal for every in-flight and future request
    /// (`HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 11); with it a request that
    /// arrives mid-restart waits out the bounded recovery and is retried
    /// against the replacement, which listens on the same port.
    pub fn supervised_by(mut self, status: Arc<crate::sidecar_supervisor::SidecarStatus>) -> Self {
        self.sidecar_status = Some(status);
        self
    }

    pub fn with_node_demand(
        mut self,
        demand: Option<Arc<crate::sidecar_supervisor::demand::NodeDemand>>,
    ) -> Self {
        self.node_demand = demand;
        self
    }

    pub fn with_http_ingress(mut self, ingress: Option<Arc<http_ingress::HttpIngress>>) -> Self {
        self.http_ingress = ingress;
        self
    }

    pub fn with_browser(mut self, browser: Option<Arc<browser::BrowserIngress>>) -> Self {
        self.browser = browser;
        self
    }

    pub fn with_static_studio(mut self, studio: Option<Arc<studio_static::StaticStudio>>) -> Self {
        self.static_studio = studio;
        self
    }

    pub fn with_state_notifications(mut self, notifications: Option<Arc<state_notifications::StateNotifications>>) -> Self {
        self.state_notifications = notifications;
        self
    }
}

/// A running proxy. Dropping it stops the listener and every in-flight request.
pub struct AuthenticatedProxy {
    origin: String,
    origin_source: origin::OriginSource,
    bootstrap_capability: String,
    host_capability: String,
    jar: Arc<SessionCookieJar>,
    shutdown: watch::Sender<bool>,
    runtime: Option<tokio::runtime::Runtime>,
    pub(crate) engine_link: EngineLink,
    /// The context the in-process native call path ([`in_process`]) reaches.
    in_process: Weak<ProxyContext>,
}

impl AuthenticatedProxy {
    /// Bind the loopback listener and start serving.
    ///
    /// The listener is bound synchronously so the caller has the origin - and can
    /// hand it to the webview - before a single request is possible.
    pub fn start(config: ProxyConfig, jar: Arc<SessionCookieJar>) -> Result<Self, ProxyError> {
        let sidecar = url::Url::parse(&config.sidecar_origin)
            .map_err(|error| ProxyError::SidecarOrigin(error.to_string()))?;
        if sidecar.scheme() != "http"
            || !sidecar.username().is_empty()
            || sidecar.password().is_some()
            || sidecar.path() != "/"
            || sidecar.query().is_some()
            || sidecar.fragment().is_some()
        {
            return Err(ProxyError::SidecarOrigin(
                "origin_not_canonical_http".into(),
            ));
        }
        let sidecar_ip = match sidecar.host() {
            Some(url::Host::Ipv4(ip)) => std::net::IpAddr::V4(ip),
            Some(url::Host::Ipv6(ip)) => std::net::IpAddr::V6(ip),
            _ => return Err(ProxyError::SidecarOrigin("literal_ip_required".into())),
        };
        if !sidecar_ip.is_loopback() {
            return Err(ProxyError::SidecarOrigin("loopback_required".into()));
        }
        let sidecar_port = sidecar
            .port()
            .filter(|port| *port != 0)
            .ok_or_else(|| ProxyError::SidecarOrigin("explicit_port_required".into()))?;
        let sidecar_addr = SocketAddr::new(sidecar_ip, sidecar_port);
        let sidecar_authority = sidecar_addr.to_string();
        let sidecar_origin = format!("http://{sidecar_authority}");

        let bound = origin::bind_studio_listener(config.origin_record.as_deref())?;
        let listener = bound.listener;
        listener
            .set_nonblocking(true)
            .map_err(|error| ProxyError::Bind(error.to_string()))?;
        let origin = format!("http://{}", bound.address);
        let bootstrap_capability = crate::sidecar::random_secret_hex();
        let client_cookie = crate::sidecar::random_secret_hex();
        let host_capability = crate::sidecar::random_secret_hex();
        let message_contract = config.static_studio.as_ref()
            .and_then(|studio| studio.message_contract_marker())
            .map(str::to_owned);

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("codevalanche-proxy")
            .build()
            .map_err(|error| ProxyError::Runtime(error.to_string()))?;

        if let Some(notifications) = &config.state_notifications { notifications.bind_sidecar_status(config.sidecar_status.clone(), config.node_demand.clone()); }
        let context = Arc::new(ProxyContext {
            sidecar_addr,
            sidecar_authority,
            sidecar_origin,
            proxy_origin: origin.clone(),
            launch_token: config.launch_token,
            host_capability: host_capability.clone(),
            client_capability: ClientCapability::new(bootstrap_capability.clone(), client_cookie),
            jar: jar.clone(),
            max_request_bytes: config.max_request_bytes,
            concurrency: Arc::new(Semaphore::new(config.max_concurrent_requests.max(1))),
            lifecycle_concurrency: Arc::new(Semaphore::new(LIFECYCLE_CONCURRENCY)),
            browser_handoff_concurrency: Arc::new(Semaphore::new(BROWSER_HANDOFF_CONCURRENCY)),
            browser_handoff_control_concurrency: Arc::new(Semaphore::new(
                BROWSER_HANDOFF_CONTROL_CONCURRENCY,
            )),
            connections: Arc::new(Semaphore::new(config.max_concurrent_connections.max(1))),
            client_header_read_timeout: config.client_header_read_timeout,
            sidecar_status: config.sidecar_status,
            restart_grace: config.restart_grace,
            node_demand: config.node_demand,
            static_studio: config.static_studio,
            http_ingress: http_ingress::native::attach(&origin, config.http_ingress),
            browser: config.browser,
            state_notifications: config.state_notifications,
        });
        browser_handoff::register(&context);

        let (shutdown, shutdown_rx) = watch::channel(false);
        let guard = runtime.enter();
        let listener =
            TcpListener::from_std(listener).map_err(|error| ProxyError::Bind(error.to_string()))?;
        drop(guard);
        let (engine_link, signals) = EngineLink::new(
            &http_ingress::live_state::register_for(&origin), shutdown_rx.clone(),
        );
        in_process::register(&origin, &context, runtime.handle().clone());
        let in_process = Arc::downgrade(&context);
        runtime.spawn(accept_loop(listener, context, shutdown_rx, signals));
        register_host_capability(&origin, BridgeProxyCredentials {
            capability: host_capability.clone(),
            message_contract,
        });

        Ok(Self {
            origin,
            origin_source: bound.source,
            bootstrap_capability,
            host_capability,
            jar,
            shutdown,
            runtime: Some(runtime),
            engine_link,
            in_process,
        })
    }

    /// The origin WebView2 loads. Every command in `src/commands/` re-checks this
    /// exact value before acting, so it is also the shell's authority boundary.
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// Whether [`Self::origin`] is the installation's recorded one.
    pub fn origin_source(&self) -> origin::OriginSource {
        self.origin_source
    }

    /// The one URL Tauri loads before the Studio exists. The proxy consumes the
    /// query capability and redirects to the clean path while setting an
    /// HttpOnly browser capability; the sidecar and renderer never see it.
    pub fn bootstrap_url(&self, path: &str) -> String {
        let path = if path == "/studio" { path } else { "/studio" };
        format!(
            "{}{path}?{CLIENT_BOOTSTRAP_QUERY}={}",
            self.origin, self.bootstrap_capability,
        )
    }

    /// The single holder of the session credential for this launch.
    pub fn jar(&self) -> &Arc<SessionCookieJar> {
        &self.jar
    }

    /// Credential-free lifecycle projection for the existing native
    /// diagnostics command. A live `AuthenticatedProxy` owns the listener,
    /// client capability and host capability; none of those values cross this
    /// boundary.
    pub fn diagnostic_state(&self) -> &'static str {
        if self.runtime.is_some() {
            "authenticated"
        } else {
            "stopped"
        }
    }
}

impl Drop for AuthenticatedProxy {
    fn drop(&mut self) {
        unregister_host_capability(&self.origin, &self.host_capability);
        in_process::unregister(&self.origin, &self.in_process);
        if let Some(routes) = BACKEND_LIFECYCLES.get() { if let Ok(mut routes) = routes.lock() { routes.remove(&self.origin); } }
        // The recovery handle goes with the listener it belonged to: a dropped
        // proxy's origin must not keep a closure over a runtime that is gone.
        if let Some(restarts) = SERVICE_RESTARTS.get() { if let Ok(mut restarts) = restarts.lock() { restarts.remove(&self.origin); } }
        let _ = self.shutdown.send(true);
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_timeout(Duration::from_millis(750));
        }
    }
}

async fn accept_loop(
    listener: TcpListener,
    context: Arc<ProxyContext>,
    mut shutdown: watch::Receiver<bool>,
    mut signals: tokio::sync::mpsc::Receiver<()>,
) {
    loop {
        let connection_permit = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                continue;
            }
            acquired = context.connections.clone().acquire_owned() => {
                let Ok(permit) = acquired else { return };
                permit
            }
        };

        let accepted = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                continue;
            }
            // No request, session or network traffic. With no spare
            // connection slot the probe waits along with real clients.
            Some(()) = signals.recv() => continue,
            accepted = listener.accept() => accepted,
        };
        let Ok((stream, _peer)) = accepted else {
            continue;
        };
        // Nagle would hold a small SSE frame back waiting for company.
        let _ = stream.set_nodelay(true);
        let connection_context = context.clone();
        let header_read_timeout = context.client_header_read_timeout;
        tokio::spawn(async move {
            let _connection_permit = connection_permit;
            let service = service_fn(move |request| handle(request, connection_context.clone()));
            let mut server = hyper::server::conn::http1::Builder::new();
            server
                .keep_alive(true)
                // Stated rather than inherited: the head is the one part
                // of a request the shell has to buffer before it can
                // decide anything, so its bound belongs next to the body
                // bound instead of in a dependency's defaults.
                .max_headers(MAX_REQUEST_HEADERS)
                .max_buf_size(MAX_HEAD_BYTES)
                .timer(TokioTimer::new())
                .header_read_timeout(header_read_timeout);
            let _ = server
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades()
                .await;
        });
    }
}

/// Background polls mark themselves; only a safe read can opt out of waking Node.
const BACKGROUND_DEMAND_HEADER: &str = "x-codevalanche-demand";

fn is_background_demand(method: &Method, headers: &HeaderMap) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
        && headers
            .get(BACKGROUND_DEMAND_HEADER)
            .is_some_and(|value| value.as_bytes() == b"background")
}

fn refusal(status: StatusCode, code: &'static str) -> Response<ProxyBody> {
    let mut response = Response::new(full_body(Bytes::from_static(code.as_bytes())));
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Which typed answer an unreachable sidecar deserves, and whether the request
/// should wait for a replacement first.
///
/// Split out from the async connect so the POLICY is testable without a socket:
/// a supervisor that is mid-restart earns a wait and then a retry; a supervisor
/// that has given up, and a launch with no supervisor at all, earn an immediate
/// typed refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnreachableSidecar {
    /// Nothing is coming back. `502 sidecar_unavailable`, as before.
    Unavailable,
    /// A replacement is being started. Wait, then retry once.
    Recovering,
    /// The supervisor exhausted its restart budget. The renderer is told this
    /// is terminal rather than being left to poll a 502 forever.
    Unrecoverable,
}

fn classify_unreachable(
    status: Option<&crate::sidecar_supervisor::SidecarStatus>,
) -> UnreachableSidecar {
    let Some(status) = status else {
        return UnreachableSidecar::Unavailable;
    };
    let snapshot = status.snapshot();
    if snapshot.is_recovering() {
        return UnreachableSidecar::Recovering;
    }
    match snapshot.phase {
        crate::sidecar_supervisor::SidecarPhase::Dead => UnreachableSidecar::Unrecoverable,
        _ => UnreachableSidecar::Unavailable,
    }
}

/// The page a WINDOW is answered with once the background service has stopped
/// for good, shipped beside the shell's own two documents.
///
/// OWNER DECISION, 2026-09-21: the application stays open after the restart
/// budget is exhausted, so something has to be on screen that a person can act
/// on. It is served from HERE, as the body of the typed 503 the proxy already
/// answers with, rather than as a local document the window is navigated to:
/// the window never leaves the proxy origin, so no navigation gate widens, no
/// capability moves, and recovering is the same navigation as failing.
pub const SERVICE_STOPPED_DOCUMENT: &str = "studio-service-stopped.html";

/// Embedded rather than read at the moment it is needed: by then the local
/// runtime is already gone, and a disk read is one more thing that can fail.
const SERVICE_STOPPED_PAGE: &str = include_str!("../../shell-assets/studio-service-stopped.html");

/// Exactly what an English reader is shown on this platform (see
/// [`stopped_page`] for the other languages). Public so the tests can read it.
pub fn service_stopped_page() -> String {
    stopped_page::render(SERVICE_STOPPED_PAGE, PageLanguage::English, false)
}

/// The same-origin path the stopped page's one control navigates to.
///
/// WHY THE PAGE NEEDED A CONTROL AT ALL. The first version of the page told the
/// reader to use `Help ▸ Restart Sidecar`. On Windows that menu is drawn by the
/// workspace page itself, and the navigation that puts this page on screen
/// replaces the workspace — so the menu is gone at precisely the moment the
/// page names it. The macOS menu bar lives outside the engine and was always
/// fine. This path is what makes the page's instruction followable on every
/// platform.
///
/// WHY A PATH AND NOT A COMMAND. The page runs nothing (`script-src 'none'`),
/// so it cannot invoke anything; a link, on the other hand, is a navigation,
/// and a navigation is exactly what this shell already knows how to answer. No
/// new renderer-facing command, no manifest entry and no access-control change
/// came with it.
///
/// WHY NOTHING ELSE CAN REACH IT — the whole argument, in one place:
///
/// 1. The listener is bound by [`origin::bind_studio_listener`] to a private
///    loopback address, so nothing off this machine has a route to it in the
///    first place.
/// 2. [`handle`] refuses every request that carries neither the HttpOnly,
///    `SameSite=Strict`, `Path=/` browser capability cookie nor the host-only
///    capability header, with `403 proxy_client_unauthorized`. The branch for
///    this path sits AFTER that gate, never before it. The cookie is minted
///    once, into the window the shell itself opened, by the one-shot bootstrap
///    navigation; `HttpOnly` keeps every script on the machine from reading it
///    and `SameSite=Strict` keeps any cross-site navigation from carrying it.
/// 3. Only a top-level GET document navigation is honoured
///    ([`is_document_navigation`]). An `<img>`, a stylesheet, a `fetch` or a
///    `POST` — anything a page could issue without a person deciding to — gets
///    the typed plain-text refusal and asks the shell for nothing.
///
/// So the only thing that can start a recovery here is a person clicking a link
/// in a document this shell put on its own origin.
pub const SERVICE_RESTART_PATH: &str = "/__codevalanche/service/restart";

/// Where a window is sent once the service is answering again.
///
/// The startup URL is this path plus the one-shot bootstrap capability, which
/// has been spent since the first navigation of the launch; what authorises the
/// window afterwards is the browser capability cookie, which is why the plain
/// path is the same destination. See [`AuthenticatedProxy::bootstrap_url`].
const STUDIO_PATH: &str = "/studio";

/// The one line of the page that changes once a recovery has been accepted.
///
/// A replacement rather than a second document: two files would be two sets of
/// words to keep true, and the difference is one sentence.
const SERVICE_STOPPED_LEAD: &str =
    "Use the button below to start it again, or close and reopen the app.";
const SERVICE_RESTARTING_LEAD: &str =
    "Restarting&hellip; the workspace will come back on its own in a moment.";

/// The page as it reads after the control has been used.
pub fn service_restarting_page() -> String {
    stopped_page::render(SERVICE_STOPPED_PAGE, PageLanguage::English, true)
}

/// What the shell does when the window asks for the background service to be
/// started again: [`crate::sidecar_supervisor::SidecarSupervisor::request_manual_restart`],
/// reached through the runtime the shell owns.
///
/// A closure and not a handle to the supervisor itself, because the supervisor
/// is owned by the bootstrap runtime that is built AFTER this proxy — and
/// because the proxy has no business knowing what a supervisor is.
pub type ServiceRestartHandle =
    Arc<dyn Fn() -> crate::sidecar_supervisor::ManualRestartOutcome + Send + Sync>;

/// Routing cell only, keyed by proxy origin, exactly like [`BACKEND_LIFECYCLES`]
/// above: the recovery itself lives in the shell's one runtime.
static SERVICE_RESTARTS: OnceLock<Mutex<HashMap<String, ServiceRestartHandle>>> = OnceLock::new();

/// Wire the page's control to the shell. Called once per launch, from
/// `attach_runtime`, with the origin this proxy is serving.
///
/// Host-only by construction: this is a Rust function on the shell crate. There
/// is no command, no bridge method and no access-control entry that reaches it,
/// and a launch that never calls it simply answers the control with the page
/// unchanged.
pub fn register_service_restart(origin: &str, handle: ServiceRestartHandle) {
    if let Ok(mut registered) = SERVICE_RESTARTS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    {
        registered.insert(origin.to_owned(), handle);
    }
}

fn service_restart(origin: &str) -> Option<ServiceRestartHandle> {
    SERVICE_RESTARTS.get()?.lock().ok()?.get(origin).cloned()
}

/// The 503 a navigation gets while the service is stopped: same status, same
/// `no-store`, a page instead of a code.
fn service_stopped_response(language: PageLanguage) -> Response<ProxyBody> {
    let mut response = Response::new(full_body(stopped_page::render(
        SERVICE_STOPPED_PAGE, language, false,
    )));
    *response.status_mut() = StatusCode::SERVICE_UNAVAILABLE;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// The answer to the page's own control.
///
/// Three outcomes, three answers, and none of them is a new surface:
///
/// * `Accepted` — the same page with its one line rewritten, plus a `Refresh`
///   header at the startup URL, so the window walks back to the workspace by
///   itself once the service answers. `Refresh` and not a meta element: the
///   document on disk stays free of anything that names a destination, which is
///   what the shell's document scan is there to keep true.
/// * `AlreadyRunning` — there is a workspace to go back to, so go back to it.
///   A `302` and not a page: a person who reached this path while the service
///   is up asked for the workspace, not for a report.
/// * `Stopped` — the application is going away and there is nothing to
///   recover. The page, unchanged, with the status it always had.
///
/// A launch with no handle wired at all is answered as `Stopped` for the same
/// reason: nothing here can recover it.
fn service_restart_answer(
    context: &ProxyContext,
    method: &Method,
    headers: &HeaderMap,
) -> Response<ProxyBody> {
    if !is_document_navigation(method, headers) {
        // Reached by something that is not a window: a script, a subresource,
        // a POST. It gets a code and the shell is asked for nothing.
        return refusal(
            StatusCode::BAD_REQUEST,
            "service_restart_requires_navigation",
        );
    }
    use crate::sidecar_supervisor::ManualRestartOutcome;
    let language = PageLanguage::of_window(headers);
    let outcome = match service_restart(&context.proxy_origin) {
        Some(restart) => restart(),
        None => ManualRestartOutcome::Stopped,
    };
    match outcome {
        ManualRestartOutcome::Accepted => service_restarting_response(context, language),
        ManualRestartOutcome::AlreadyRunning => studio_redirect(context),
        ManualRestartOutcome::Stopped => service_stopped_response(language),
    }
}

/// The startup URL as an absolute address on this proxy's own origin.
fn studio_url(context: &ProxyContext) -> String {
    format!("{}{STUDIO_PATH}", context.proxy_origin)
}

/// `Accepted`: the page, one line different, and a walk back to the workspace.
///
/// One second, not zero: the supervisor publishes `restarting` on the calling
/// thread and launches on its own, so a navigation that leaves immediately
/// would arrive before the transition it is waiting for. The request it then
/// makes rides out the same bounded restart grace every other request does
/// ([`connect_to_sidecar`]), and if even that is not enough the shell's own
/// surface navigates the window back the moment the service reports healthy
/// (`window::ServiceStoppedSurface`). Three chances, none of which is a poll.
fn service_restarting_response(context: &ProxyContext, language: PageLanguage) -> Response<ProxyBody> {
    let mut response = Response::new(full_body(stopped_page::render(SERVICE_STOPPED_PAGE, language, true)));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(value) = HeaderValue::from_str(&format!("1; url={}", studio_url(context))) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("refresh"), value);
    }
    response
}

/// `AlreadyRunning`: the workspace is there, so send the window to it.
fn studio_redirect(context: &ProxyContext) -> Response<ProxyBody> {
    let mut response = Response::new(empty_body());
    *response.status_mut() = StatusCode::FOUND;
    if let Ok(value) = HeaderValue::from_str(&studio_url(context)) {
        response.headers_mut().insert(LOCATION, value);
    }
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `wants_document` is the language of the WINDOW that asked, or `None` for
/// everything that is not a window.
fn unreachable_refusal(kind: UnreachableSidecar, wants_document: Option<PageLanguage>) -> Response<ProxyBody> {
    match kind {
        UnreachableSidecar::Unavailable => refusal(StatusCode::BAD_GATEWAY, "sidecar_unavailable"),
        // 503 + Retry-After, not 502: the difference between "gone" and "back
        // in a moment" is the whole point of the supervisor, and a renderer
        // that cannot tell them apart cannot do anything sensible either.
        UnreachableSidecar::Recovering => {
            let mut response = refusal(StatusCode::SERVICE_UNAVAILABLE, "sidecar_restarting");
            response
                .headers_mut()
                .insert(http::header::RETRY_AFTER, HeaderValue::from_static("1"));
            response
        }
        // The one state that is not going to change by itself, so the one
        // state that gets words rather than a code — and only for the window
        // that would otherwise render the code as its whole page.
        UnreachableSidecar::Unrecoverable => match wants_document {
            Some(language) => service_stopped_response(language),
            None => refusal(StatusCode::SERVICE_UNAVAILABLE, "sidecar_restart_limit_reached"),
        },
    }
}

fn bootstrap_response(context: &ProxyContext) -> Response<ProxyBody> {
    let mut response = Response::new(empty_body());
    *response.status_mut() = StatusCode::SEE_OTHER;
    response
        .headers_mut()
        .insert(LOCATION, HeaderValue::from_static("/studio"));
    if let Ok(value) = HeaderValue::from_str(&format!(
        "{}; HttpOnly; SameSite=Strict; Path=/",
        context.client_capability.cookie_pair(),
    )) {
        response.headers_mut().insert(SET_COOKIE, value);
    }
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    if context.static_studio.is_some() {
        // Commit a same-site document before the clean navigation. WebKit
        // withholds a freshly stored Strict cookie across the initial redirect
        // from the native splash; its next same-site navigation sends it.
        // WebKit retains this document while the final page's render-blocking
        // styles load. Paint the same local mark as the native first frame,
        // then prefer a compositor opportunity before the clean navigation.
        // The script bounds that visual wait only AFTER DOMContentLoaded: the
        // committed same-site cookie document remains the authorization step,
        // even when the compositor withholds callbacks. No asset request or
        // Node process is needed to draw it.
        const SCRIPT: &str = include_str!("bootstrap_handoff.js");
        let mut document = include_str!("../../shell-assets/studio-skeleton.html").to_owned();
        let meta_start = document.find("<meta http-equiv=\"Content-Security-Policy\"")
            .expect("canonical splash policy");
        let meta_end = meta_start + document[meta_start..].find('>').expect("canonical splash policy end") + 1;
        document.replace_range(meta_start..meta_end, "");
        let style_start = document.find("<style>").expect("canonical splash style") + "<style>".len();
        let style_end = style_start + document[style_start..].find("</style>").expect("canonical splash style end");
        use base64::Engine;
        use sha2::Digest;
        let script_digest = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(SCRIPT.as_bytes()));
        let style_digest = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(document[style_start..style_end].as_bytes()));
        document = document.replace("</body>", &format!("<script>{SCRIPT}</script></body>"));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().remove(LOCATION);
        response.headers_mut().insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
        response.headers_mut().insert(HeaderName::from_static("x-content-type-options"), HeaderValue::from_static("nosniff"));
        response.headers_mut().insert(HeaderName::from_static("content-security-policy"), HeaderValue::from_str(&format!("default-src 'none'; script-src 'sha256-{script_digest}'; style-src 'sha256-{style_digest}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")).expect("fixed bootstrap policy"));
        *response.body_mut() = full_body(document);
    }
    response
}

fn has_valid_host_capability(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(HOST_CAPABILITY_HEADER)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|candidate| secure_eq(expected, candidate))
}

fn private_lifecycle_refusal(status: StatusCode, error: &str) -> Response<ProxyBody> {
    Response::builder().status(status).header("content-type", "application/json").header(CACHE_CONTROL, "no-store")
        .body(full_body(serde_json::json!({"ok":false,"error":error}).to_string())).expect("private refusal")
}
/// Same bounds as an admitted callback body; the bytes are discarded.
async fn drain_lifecycle_body(body: Incoming) {
    let _ = tokio::time::timeout(Duration::from_secs(2), http_body_util::Limited::new(body, MAX_BROWSER_WIRE_BODY_BYTES).collect()).await;
}
async fn handle(
    mut request: Request<Incoming>,
    context: Arc<ProxyContext>,
) -> Result<Response<ProxyBody>, Infallible> {
    // Exact native-only callback terminates here, before browser/host credential
    // admission and before every upstream forwarding path. It has its own small
    // concurrency/body/time bounds and cannot invoke arbitrary host methods.
    if request.uri().path() == CALLBACK_PATH {
        return browser_callback::serve(request, context).await;
    }

    let terminal_request = request.uri().path().starts_with(terminal::PREFIX);
    if terminal_request {
        if !terminal::admitted(request.headers(), &context.proxy_origin, &context.launch_token)
            || context.jar.current(cookies::now_ms()).is_none()
        { return Ok(refusal(StatusCode::FORBIDDEN, "terminal_unauthorized")); }
        let terminal_epoch = context.jar.current_bound(cookies::now_ms()).map(|(_,epoch)|epoch.opaque_id());
        if request.uri().path() == "/__codevalanche/terminal/open" && request.method() == Method::POST && request.uri().query().is_none() {
            let collected = tokio::time::timeout(Duration::from_secs(2), http_body_util::Limited::new(request.into_body(), 410_000).collect()).await;
            let value = match collected {
                Ok(Ok(body)) => serde_json::from_slice::<serde_json::Value>(&body.to_bytes()).ok(),
                _ => None,
            };
            let Some(value) = value.filter(terminal::valid_open) else { return Ok(refusal(StatusCode::BAD_REQUEST, "terminal_open_invalid")); };
            let Some(epoch) = terminal_epoch.filter(|epoch|terminal::session_current(&context.jar,*epoch)) else { return Ok(refusal(StatusCode::FORBIDDEN,"terminal_session_changed")); };
            let accepted = terminal::open(&context.proxy_origin, value, epoch);
            return Ok(private_lifecycle_refusal(if accepted { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE }, if accepted { "" } else { "terminal_window_unavailable" }).map(|_| full_body(serde_json::json!({"ok":accepted}).to_string())));
        }
        let target = request.uri().path_and_query().map(|value| value.as_str()).unwrap_or("");
        let Some(path) = terminal::forward_path(request.method(), target) else { return Ok(refusal(StatusCode::FORBIDDEN, "terminal_route_refused")); };
        *request.uri_mut() = path.parse().expect("validated terminal route");
    }

    if request.method() == Method::CONNECT {
        return Ok(refusal(StatusCode::METHOD_NOT_ALLOWED, "connect_refused"));
    }

    if terminal_request || context
        .client_capability
        .has_valid_cookie(request.headers())
        || has_valid_host_capability(request.headers(), &context.host_capability)
    {
        // Authorized below.
    } else if context
        .client_capability
        .consume_bootstrap(request.method(), request.uri())
    {
        return Ok(bootstrap_response(&context));
    } else {
        return Ok(refusal(StatusCode::FORBIDDEN, "proxy_client_unauthorized"));
    }

    // THE STOPPED PAGE'S OWN CONTROL. Answered here, by the shell, and never
    // forwarded: the whole point of this path is that it works when there is
    // nothing upstream to forward it to. Deliberately BELOW the admission
    // above — see [`SERVICE_RESTART_PATH`] for why that ordering is the whole
    // reachability argument — and above the concurrency permit, because it
    // opens no upstream connection and must not queue behind requests that are
    // waiting out a restart it has not started yet.
    if request.uri().path() == SERVICE_RESTART_PATH {
        return Ok(service_restart_answer(
            &context,
            request.method(),
            request.headers(),
        ));
    }

    // A queued mutation belongs to the session present when it was admitted.
    // Reads may resolve the freshly restored account; writes cannot silently
    // move to another identity while waiting for wake/preparation.
    let mutation_session = if browser::admission_requires_mutation_pin(&context, request.uri().path())
        && !matches!(*request.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        Some(context.jar.current_bound(cookies::now_ms()).map(|(_, epoch)| epoch.mutation_id()))
    } else { None };

    if !matches!(*request.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        let epoch = context.jar.current_bound(cookies::now_ms()).map(|(_, epoch)| epoch.mutation_id());
        request.extensions_mut().insert(http_ingress::native::MutationAdmission(epoch));
    }

    // Slow answers are named in main.log (`slow_answers.rs`).
    let answer_started = std::time::Instant::now();
    let memory_before = slow_answers::private_bytes();
    let answer_method = request.method().clone();
    let answer_path = request.uri().path().to_owned();
    // Held for the whole authorized request: an unauthenticated local flood
    // never consumes a permit or reaches the sidecar.
    let stop_capacity = context.http_ingress.as_ref().and_then(|ingress| {
        ingress.stop_request_capacity(request.method(), request.uri().path())
    });
    let capacity = stop_capacity.unwrap_or(&context.concurrency);
    let permit = match capacity.clone().acquire_owned().await {
        Ok(permit) => permit,
        Err(_) => return Ok(refusal(StatusCode::SERVICE_UNAVAILABLE, "proxy_stopping")),
    };

    // Evaluate the same effective headers that Next would receive. The shell
    // still owns credential injection; renderer headers cannot replace it.
    if let Some(ingress) = context.http_ingress.as_ref() {
        let effective = forwarding::build_native_headers(
            request.headers(),
            &context,
            request.method(),
            request.uri().path(),
            policy::should_inject_launch_token(request.uri().path()),
        );
        if let Some(mut answer) = http_ingress::with_stop_capacity(
            stop_capacity.is_some(),
            http_ingress::native::answer(ingress, &context, &mut request, &effective),
        ).await {
            // n10 H3.3 + 28 Nov: a route's own marks (held on purpose, its step
            // times) are for the slow line only; they never leave the shell.
            let (held, steps) = slow_answers::take_route_marks(&mut answer.headers);
            log_slow_answer("native", &answer_method, &answer_path, answer.status, answer_started.elapsed(), held, steps);
            slow_answers::log_answer_memory("native", &answer_method, &answer_path, memory_before);
            let body = match answer.stream {
                Some(stream) => {
                    bodies::event_stream_for_webkit(&answer.headers, bodies::native_stream_body(stream))
                }
                None => full_body(answer.body),
            };
            let mut response = Response::new(bodies::hold_permit(body, permit));
            *response.status_mut() = StatusCode::from_u16(answer.status).expect("native refusal status");
            apply_downstream_response_policy(
                response.headers_mut(), &answer.headers,
                request.uri().path(), &context, false, answer.credentialed,
            );
            return Ok(response);
        }
    }

    // Browser routes terminate in Rust after capability and ingress admission.
    // A native refusal never falls through into Node demand or forwarding.
    if context.browser.as_ref().is_some_and(|browser|browser.handles(request.uri().path())) {
        return Ok(browser::serve(request,context,permit,mutation_session).await);
    }

    // Static reads share the admitted-request bound and run outside the async
    // executor. Retain the permit with blocking IO and the complete body.
    if request.uri().path() == state_notifications::PATH {
        if request.method() != Method::GET { return Ok(refusal(StatusCode::METHOD_NOT_ALLOWED, "notification_method_refused")); }
        if request.uri().query().is_some() || request.headers().get(ORIGIN).is_some_and(|v|v.as_bytes() != context.proxy_origin.as_bytes()) {
            return Ok(refusal(StatusCode::FORBIDDEN, "notification_origin_refused"));
        }
        let Some(notifications) = context.state_notifications.as_ref() else { return Ok(refusal(StatusCode::NOT_FOUND, "notification_disabled")); };
        let Some(body) = notifications.body(context.jar.clone(), permit) else { return Ok(refusal(StatusCode::SERVICE_UNAVAILABLE, "notification_observation_unavailable")); };
        crate::logging::info("state_notifications_admitted", Some(serde_json::json!({"transport":"native","sourceCount":state_notifications::SOURCES.len()})));
        let response = Response::builder().status(StatusCode::OK).header("content-type", "text/event-stream")
            .header(CACHE_CONTROL, "no-store").header("x-content-type-options", "nosniff").body(body).expect("notification response");
        let (parts, body) = response.into_parts();
        let body = bodies::event_stream_for_webkit(&parts.headers, body);
        return Ok(Response::from_parts(parts, body));
    }
    if let Some(studio) = context.static_studio.as_ref().filter(|studio|studio.handles(request.method(), request.uri())) {
        let studio = studio.clone();
        let method = request.method().clone();
        let uri = request.uri().clone();
        let headers = request.headers().clone();
        let completed = tokio::task::spawn_blocking(move || (studio.answer(&method, &uri, &headers), permit)).await;
        let Ok((Some(answer), permit)) = completed else {
            return Ok(refusal(StatusCode::SERVICE_UNAVAILABLE, "studio_static_unavailable"));
        };
        log_slow_answer("static", &answer_method, &answer_path, answer.status, answer_started.elapsed(), false, None);
        let mut response = Response::builder().status(answer.status);
        for (name, value) in answer.headers { response = response.header(name, value); }
        return Ok(response.body(bodies::static_file_body(answer.body, permit)).expect("validated static response"));
    }

    // All admitted product requests terminate in a native owner or the static
    // Studio. An unknown path is not a reason to wake or forward to Node.
    Ok(refusal(StatusCode::NOT_FOUND, "native_route_not_found"))
}

pub(crate) mod slow_answers;
use slow_answers::log_slow_answer;

#[cfg(test)]
#[path="lifecycle_tests.rs"]
mod lifecycle_tests;
#[cfg(all(test, feature = "native-route-test-hooks"))]
#[path = "native_backpressure_tests.rs"]
mod native_backpressure_tests;
#[cfg(test)]
#[path = "mod_tests.rs"]
mod tests;

#[cfg(test)]
mod engine_link_tests;
