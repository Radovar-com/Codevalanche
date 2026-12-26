//! Real HTTP against the real proxy.
//!
//! WHY THESE ARE NOT UNIT TESTS. `src/proxy/policy.rs` decides what SHOULD
//! happen; these tests prove what DOES, over a socket, with a real client
//! standing in for WebView2. Bounded bodies, event streams, upgrades, redirects,
//! cache semantics and the Accounts cookie lifecycle are all things only a live
//! connection can show.
//!
//! The proxy answers every address itself and forwards none. [`Native`] is a
//! route registered the way the product registers its own; it records what
//! reached it, so the hostile-origin and token-leak claims are checked from BOTH
//! ends: what the page could not send, and what the page could not read back.
//! [`StubSidecar`] listens where the background service would, and is there to
//! prove that no request ever arrives at it.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use codevalanche_desktop_shell::proxy::cookies::{SessionAuthority, SessionCookieJar};
use codevalanche_desktop_shell::proxy::http_ingress::extensions::{
    Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionRoute,
    ExtensionStream, PreSessionRequest, StreamFrame,
};
use codevalanche_desktop_shell::proxy::http_ingress::{HttpIngress, NativeRoutesConfig};
use codevalanche_desktop_shell::proxy::{origin, AuthenticatedProxy, ProxyConfig};

const LAUNCH_TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SESSION_SECRET: &str = "fedcba9876543210fedcba9876543210";

/// What the stub sidecar saw on one request.
#[derive(Debug, Clone, Default)]
struct SeenRequest {
    method: String,
    target: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

impl SeenRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

/// A hand-written HTTP/1.1 server standing in for the Next sidecar.
///
/// Hand-written on purpose: a framework would normalise headers, and the point of
/// several of these tests is exactly which bytes arrive.
struct StubSidecar {
    origin: String,
    seen: Arc<Mutex<Vec<SeenRequest>>>,
    stop: Arc<AtomicBool>,
    /// The accept loop, joined on drop so the PORT IS ACTUALLY RELEASED before
    /// the stub is considered gone. The restart tests bind the same port again
    /// immediately afterwards, and on Windows a second bind while the first
    /// socket is still open simply fails.
    accepting: Option<thread::JoinHandle<()>>,
}

impl StubSidecar {
    fn start<F>(responder: F) -> Self
    where
        F: Fn(&SeenRequest, &mut TcpStream) + Send + Sync + 'static,
    {
        Self::start_on(0, responder)
    }

    /// Bind a CHOSEN port, so a stub can be stopped and another one put back on
    /// the same address — which is exactly what a supervised sidecar restart
    /// does, and what lets the proxy in front of it stay bound to one origin.
    fn start_on<F>(port: u16, responder: F) -> Self
    where
        F: Fn(&SeenRequest, &mut TcpStream) + Send + Sync + 'static,
    {
        let listener =
            TcpListener::bind(("127.0.0.1", port)).expect("stub bind");
        listener.set_nonblocking(true).expect("stub nonblocking");
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_seen = seen.clone();
        let thread_stop = stop.clone();
        let responder = Arc::new(responder);
        let accepting = thread::spawn(move || {
            while !thread_stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).ok();
                        let seen = thread_seen.clone();
                        let responder = responder.clone();
                        thread::spawn(move || {
                            if let Some(request) = read_request(&mut stream) {
                                seen.lock().unwrap().push(request.clone());
                                responder(&request, &mut stream);
                            }
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            origin: format!("http://127.0.0.1:{port}"),
            seen,
            stop,
            accepting: Some(accepting),
        }
    }

    fn seen(&self) -> Vec<SeenRequest> {
        self.seen.lock().unwrap().clone()
    }
}

impl Drop for StubSidecar {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(accepting) = self.accepting.take() {
            let _ = accepting.join();
        }
    }
}

/// What a [`Native`] route answers one request with.
enum Reply {
    Whole(u16, Vec<(String, String)>, Vec<u8>),
    Stream(Box<dyn ExtensionStream>),
}

fn reply(status: u16, headers: &[(&str, &str)], body: &str) -> Reply {
    let headers = headers
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    Reply::Whole(status, headers, body.as_bytes().to_vec())
}

type NativeResponder = dyn Fn(&SeenRequest) -> Reply + Send + Sync;

struct NativeRoute {
    respond: Arc<NativeResponder>,
    seen: Arc<Mutex<Vec<SeenRequest>>>,
    admission: Admission,
}

impl NativeRoute {
    fn answer(
        &self,
        method: &http::Method,
        uri: &http::Uri,
        headers: &http::HeaderMap,
        body: &[u8],
    ) -> (ExtensionResponse, Option<Box<dyn ExtensionStream>>) {
        let request = SeenRequest {
            method: method.to_string(),
            target: uri.to_string(),
            headers: headers
                .iter()
                .map(|(name, value)| {
                    (name.to_string(), value.to_str().expect("text header").to_owned())
                })
                .collect(),
            body: body.to_vec(),
        };
        self.seen.lock().unwrap().push(request.clone());
        let (status, headers, body, stream) = match (self.respond)(&request) {
            Reply::Whole(status, headers, body) => (status, headers, body, None),
            Reply::Stream(stream) => (
                200,
                vec![("content-type".to_owned(), "text/event-stream".to_owned())],
                Vec::new(),
                Some(stream),
            ),
        };
        (ExtensionResponse { status, headers, body }, stream)
    }
}

impl ExtensionHandler for NativeRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.read"), ("POST", "workspace.write")]
    }
    fn matches(&self, path: &str) -> bool {
        ["/studio/", "/api/codevalanche/probe/", "/_next/static/probe/"]
            .iter()
            .any(|prefix| path.starts_with(prefix))
            || path == "/studio"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        1024 * 1024
    }
    fn admission(&self, _: &http::Method, _: &'static str) -> Admission {
        self.admission
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        unreachable!("every answer comes from serve_stream")
    }
    fn serve_stream(
        &self,
        request: &ExtensionRequest<'_>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        Some(Ok(self.answer(request.method, request.uri, request.headers, request.body)))
    }
    fn serve_pre_session(
        &self,
        request: &PreSessionRequest<'_>,
    ) -> Result<ExtensionResponse, &'static str> {
        Ok(self.answer(request.method, request.uri, request.headers, request.body).0)
    }
}

/// The native route table of a packaged launch, with one route that records
/// what reached it and answers as the test says.
struct Native {
    ingress: Arc<HttpIngress>,
    seen: Arc<Mutex<Vec<SeenRequest>>>,
    _profile: tempfile::TempDir,
}

impl Native {
    fn start(respond: impl Fn(&SeenRequest) -> Reply + Send + Sync + 'static) -> Self {
        Self::admitting(Admission::Session, respond)
    }

    fn admitting(
        admission: Admission,
        respond: impl Fn(&SeenRequest) -> Reply + Send + Sync + 'static,
    ) -> Self {
        let profile = tempfile::tempdir().expect("profile");
        let folder = |name: &str| {
            let path = profile.path().join(name);
            std::fs::create_dir_all(&path).expect("profile folder");
            path.to_str().expect("text path").to_owned()
        };
        let standalone = folder("standalone");
        // Present, so the launch names a service host as a packaged one does.
        let kernel_host = profile.path().join("kernel-host");
        std::fs::write(&kernel_host, b"").expect("service host");
        let environment: BTreeMap<String, String> = [
            ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie".to_owned()),
            ("NODE_ENV", "production".to_owned()),
            ("CODEVALANCHE_SESSION_SECRET", SESSION_SECRET.to_owned()),
            (
                "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
                kernel_host.to_str().expect("text path").to_owned(),
            ),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", folder("user-data")),
            ("CODEVALANCHE_WORKSPACE_ROOT", folder("workspaces")),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut routes = NativeRoutesConfig::from_values(
            Some("1"),
            &environment,
            Some(std::path::Path::new(&standalone)),
        )
        .expect("native routes");
        routes.extensions.routes.push(ExtensionRoute {
            name: "probe",
            handler: Arc::new(NativeRoute {
                respond: Arc::new(respond),
                seen: seen.clone(),
                admission,
            }),
        });
        let ingress = HttpIngress::from_values(Some("1"), &environment)
            .expect("native ingress")
            .with_native_routes(Some(routes));
        Self { ingress, seen, _profile: profile }
    }

    fn seen(&self) -> Vec<SeenRequest> {
        self.seen.lock().unwrap().clone()
    }

    fn config(&self, sidecar_origin: &str) -> ProxyConfig {
        ProxyConfig::new(sidecar_origin, LAUNCH_TOKEN).with_http_ingress(Some(self.ingress.clone()))
    }

    fn proxy(&self, sidecar_origin: &str) -> AuthenticatedProxy {
        proxy_from(self.config(sidecar_origin))
    }
}

fn proxy_from(config: ProxyConfig) -> AuthenticatedProxy {
    AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start")
}

/// A background service that must never hear from the proxy.
fn silent_sidecar() -> StubSidecar {
    StubSidecar::start(|_request, stream| respond(stream, "200 OK", &[], "forwarded"))
}

fn read_request(stream: &mut TcpStream) -> Option<SeenRequest> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line).ok()?;
    let mut fields = request_line.split_whitespace();
    let method = fields.next()?.to_owned();
    let target = fields.next()?.to_owned();

    let mut headers = BTreeMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            break;
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }

    let mut body = Vec::new();
    if let Some(length) = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
    {
        body.resize(length, 0);
        reader.read_exact(&mut body).ok()?;
    } else if headers
        .get("transfer-encoding")
        .map(|value| value.eq_ignore_ascii_case("chunked"))
        .unwrap_or(false)
    {
        loop {
            let mut size_line = String::new();
            if reader.read_line(&mut size_line).ok()? == 0 {
                break;
            }
            let size = usize::from_str_radix(size_line.trim(), 16).unwrap_or(0);
            if size == 0 {
                break;
            }
            let mut chunk = vec![0_u8; size];
            if reader.read_exact(&mut chunk).is_err() {
                break;
            }
            body.extend_from_slice(&chunk);
            let mut terminator = [0_u8; 2];
            if reader.read_exact(&mut terminator).is_err() {
                break;
            }
        }
    }

    Some(SeenRequest {
        method,
        target,
        headers,
        body,
    })
}

fn respond(stream: &mut TcpStream, status: &str, headers: &[(&str, &str)], body: &str) {
    let mut response = format!("HTTP/1.1 {status}\r\n");
    for (name, value) in headers {
        response.push_str(&format!("{name}: {value}\r\n"));
    }
    response.push_str(&format!("Content-Length: {}\r\n", body.len()));
    response.push_str("Connection: close\r\n\r\n");
    response.push_str(body);
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// A minimal client response, read straight off the socket.
#[derive(Debug)]
struct ClientResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl ClientResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(header, _)| header.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn headers_all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(header, _)| header.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
            .collect()
    }
}

fn request(origin: &str, raw: &str) -> ClientResponse {
    let authority = origin.trim_start_matches("http://");
    let mut stream = TcpStream::connect(authority).expect("proxy connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream.write_all(raw.as_bytes()).expect("write request");
    stream.flush().unwrap();
    let mut raw_response = Vec::new();
    let _ = stream.read_to_end(&mut raw_response);
    parse_response(&raw_response)
}

fn raw_exchange(origin: &str, raw: &str) -> Vec<u8> {
    let authority = origin.trim_start_matches("http://");
    let mut stream = TcpStream::connect(authority).expect("proxy connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream.write_all(raw.as_bytes()).expect("write request");
    stream.flush().unwrap();
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let mut response = Vec::new();
    let _ = stream.read_to_end(&mut response);
    response
}

fn bootstrap_request(proxy: &AuthenticatedProxy) -> ClientResponse {
    let bootstrap = url::Url::parse(&proxy.bootstrap_url("/studio")).expect("bootstrap URL");
    let target = match bootstrap.query() {
        Some(query) => format!("{}?{query}", bootstrap.path()),
        None => bootstrap.path().to_owned(),
    };
    let authority = format!(
        "{}:{}",
        bootstrap.host_str().expect("bootstrap host"),
        bootstrap.port().expect("bootstrap port"),
    );
    request(
        proxy.origin(),
        &format!(
            "GET {target} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            authority,
        ),
    )
}

fn bootstrap_client(proxy: &AuthenticatedProxy) -> String {
    let response = bootstrap_request(proxy);
    assert_eq!(response.status, 303, "bootstrap did not redirect");
    assert_eq!(response.header("location"), Some("/studio"));
    assert_eq!(response.header("referrer-policy"), Some("no-referrer"));
    assert!(response.body.is_empty());
    let set_cookie = response.header("set-cookie").expect("client cookie");
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    assert!(!set_cookie.contains("__codevalanche_proxy_capability"));
    set_cookie
        .split(';')
        .next()
        .expect("cookie pair")
        .to_owned()
}

#[derive(Clone)]
struct BrowserClient {
    cookie: String,
    authority: String,
}

impl BrowserClient {
    fn new(proxy: &AuthenticatedProxy) -> Self {
        Self {
            cookie: bootstrap_client(proxy),
            authority: proxy.origin().trim_start_matches("http://").to_owned(),
        }
    }

    fn authorize(&self, raw: &str) -> String {
        let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw, ""));
        let mut carried = false;
        let mut lines = Vec::new();
        for line in head.split("\r\n") {
            if line
                .split_once(':')
                .is_some_and(|(name, _)| name.eq_ignore_ascii_case("cookie"))
            {
                lines.push(format!("{line}; {}", self.cookie));
                carried = true;
            } else if line == "Host: proxy" {
                lines.push(format!("Host: {}", self.authority));
            } else {
                lines.push(line.to_owned());
            }
        }
        if !carried {
            lines.push(format!("Cookie: {}", self.cookie));
        }
        format!("{}\r\n\r\n{body}", lines.join("\r\n"))
    }

    fn request(&self, proxy: &AuthenticatedProxy, raw: &str) -> ClientResponse {
        request(proxy.origin(), &self.authorize(raw))
    }
}

fn parse_response(raw: &[u8]) -> ClientResponse {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("response head");
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status code");
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_owned(), value.trim().to_owned()))
        .collect();
    ClientResponse {
        status,
        headers,
        body: decode_body(&raw[split + 4..], &headers_of(&head)),
    }
}

fn headers_of(head: &str) -> Vec<(String, String)> {
    head.split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect()
}

/// Undo chunked framing so a test can assert on the payload rather than on the
/// transfer encoding.
fn decode_body(raw: &[u8], headers: &[(String, String)]) -> Vec<u8> {
    let chunked = headers
        .iter()
        .any(|(name, value)| name == "transfer-encoding" && value.eq_ignore_ascii_case("chunked"));
    if !chunked {
        return raw.to_vec();
    }
    let mut decoded = Vec::new();
    let mut cursor = 0;
    while cursor < raw.len() {
        let Some(line_end) = raw[cursor..]
            .windows(2)
            .position(|window| window == b"\r\n")
            .map(|offset| cursor + offset)
        else {
            break;
        };
        let size =
            usize::from_str_radix(String::from_utf8_lossy(&raw[cursor..line_end]).trim(), 16)
                .unwrap_or(0);
        if size == 0 {
            break;
        }
        let start = line_end + 2;
        let end = (start + size).min(raw.len());
        decoded.extend_from_slice(&raw[start..end]);
        cursor = end + 2;
    }
    decoded
}

fn local_owner_proxy(sidecar_origin: &str) -> AuthenticatedProxy {
    AuthenticatedProxy::start(
        ProxyConfig::new(sidecar_origin, LAUNCH_TOKEN),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start")
}

#[test]
fn only_canonical_literal_loopback_http_origins_can_receive_credentials() {
    let corpus: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/proxy-security-corpus.json"))
            .expect("proxy security corpus json");
    for origin in corpus["rejectedOrigins"].as_array().unwrap() {
        let origin = origin.as_str().unwrap();
        let started = AuthenticatedProxy::start(
            ProxyConfig::new(origin, LAUNCH_TOKEN),
            Arc::new(SessionCookieJar::new(SessionAuthority::Accounts)),
        );
        assert!(started.is_err(), "accepted unsafe sidecar origin {origin}");
    }
}

#[test]
fn deterministic_proxy_security_corpus_replays_every_pure_boundary_case() {
    let corpus: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/proxy-security-corpus.json"))
            .expect("proxy security corpus json");
    assert_eq!(corpus["version"], 1);

    for case in corpus["canonicalPaths"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        assert_eq!(
            codevalanche_desktop_shell::proxy::policy::canonicalize_request_path(input).as_deref(),
            case["canonical"].as_str(),
            "canonical path case {input}"
        );
        assert_eq!(
            codevalanche_desktop_shell::proxy::policy::should_inject_launch_token(input),
            case["injectLaunchToken"].as_bool().unwrap(),
            "launch-token case {input}"
        );
    }

    for case in corpus["connectionOptions"].as_array().unwrap() {
        let mut headers = http::HeaderMap::new();
        for value in case["values"].as_array().unwrap() {
            headers.append(
                http::header::CONNECTION,
                http::HeaderValue::from_str(value.as_str().unwrap()).unwrap(),
            );
        }
        let mut actual: Vec<String> =
            codevalanche_desktop_shell::proxy::policy::connection_option_header_names(&headers)
                .into_iter()
                .map(|name| name.as_str().to_owned())
                .collect();
        actual.sort_unstable();
        let mut expected: Vec<String> = case["nominated"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect();
        expected.sort_unstable();
        assert_eq!(actual, expected, "connection options {case}");
    }

    for case in corpus["cookies"].as_array().unwrap() {
        assert_eq!(
            codevalanche_desktop_shell::proxy::policy::merge_cookie_header(
                case["browser"].as_str(),
                case["session"].as_str(),
            )
            .as_deref(),
            case["forwarded"].as_str(),
            "cookie case {case}"
        );
    }

    for case in corpus["redirects"].as_array().unwrap() {
        assert_eq!(
            codevalanche_desktop_shell::proxy::policy::rewrite_location(
                case["location"].as_str().unwrap(),
                case["sidecar"].as_str().unwrap(),
                case["proxy"].as_str().unwrap(),
            ),
            case["rewritten"].as_str().unwrap(),
            "redirect case {case}"
        );
    }
}

#[test]
fn ambiguous_http_framing_corpus_is_rejected_before_any_upstream_request() {
    let sidecar = StubSidecar::start(|_request, stream| {
        respond(stream, "200 OK", &[], "unexpected");
    });
    let proxy = local_owner_proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);
    let corpus: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/proxy-security-corpus.json"))
            .expect("proxy security corpus json");

    for case in corpus["framingRequests"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let raw = browser.authorize(case["request"].as_str().unwrap());
        let response = raw_exchange(proxy.origin(), &raw);
        assert!(
            sidecar.seen().is_empty(),
            "ambiguous framing reached sidecar: {name}"
        );
        if !response.is_empty() {
            let status = String::from_utf8_lossy(&response)
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|value| value.parse::<u16>().ok())
                .expect("framing rejection status");
            assert!((400..500).contains(&status), "{name} returned {status}");
        }
    }
}

// ---------------------------------------------------------------------------

#[test]
fn a_raw_local_client_without_the_webview_capability_is_refused() {
    let sidecar = StubSidecar::start(|_request, stream| {
        respond(stream, "200 OK", &[], "must not be reached");
    });
    let proxy = local_owner_proxy(&sidecar.origin);

    let response = request(
        proxy.origin(),
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 403);
    assert_eq!(response.body, b"proxy_client_unauthorized");
    assert!(
        sidecar.seen().is_empty(),
        "an unauthenticated local client reached the sidecar",
    );

    let forged = request(
        proxy.origin(),
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nCookie: codevalanche_proxy_client=forged\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(forged.status, 403);
    assert!(sidecar.seen().is_empty());
}

#[test]
fn incomplete_pre_auth_connections_are_bounded_and_expire_before_blocking_the_proxy() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[], "authorized"));
    let mut config = native.config(&sidecar.origin);
    config.max_concurrent_connections = 1;
    config.client_header_read_timeout = Duration::from_millis(300);
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start");
    let browser = BrowserClient::new(&proxy);
    let authority = proxy.origin().trim_start_matches("http://");

    let mut incomplete = TcpStream::connect(authority).expect("incomplete client connect");
    incomplete
        .write_all(b"GET /studio HTTP/1.1\r\nHost: proxy\r\n")
        .unwrap();
    incomplete.flush().unwrap();
    thread::sleep(Duration::from_millis(50));

    let mut waiting = TcpStream::connect(authority).expect("authorized client connect");
    waiting
        .set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    waiting
        .write_all(
            browser
                .authorize("GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .unwrap();
    waiting.flush().unwrap();

    let mut byte = [0_u8; 1];
    let initially_blocked = waiting.read(&mut byte);
    assert!(
        matches!(
            &initially_blocked,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                )
        ),
        "the connection bound did not keep a second socket queued: {initially_blocked:?}"
    );
    assert!(
        native.seen().is_empty(),
        "an authorized request bypassed the occupied connection bound"
    );

    waiting
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut response = Vec::new();
    waiting
        .read_to_end(&mut response)
        .expect("authorized response after incomplete-header deadline");
    assert_eq!(parse_response(&response).status, 200);
    assert_eq!(native.seen().len(), 1);
    assert!(sidecar.seen().is_empty());

    incomplete
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    assert!(
        matches!(incomplete.read(&mut byte), Ok(0)),
        "the incomplete connection remained open after its header deadline"
    );
}

#[test]
fn the_webview_bootstrap_reaches_studio_without_exposing_shell_credentials() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| {
        reply(
            200,
            &[
                ("content-type", "text/html"),
                ("set-cookie", "codevalanche_proxy_client=forged; Path=/"),
            ],
            "studio",
        )
    });
    let proxy = native.proxy(&sidecar.origin);
    let proxy_host = url::Url::parse(proxy.origin())
        .expect("proxy origin")
        .host_str()
        .expect("proxy host")
        .parse::<std::net::Ipv4Addr>()
        .expect("IPv4 proxy host");
    assert!(proxy_host.is_loopback());
    assert_ne!(proxy_host, std::net::Ipv4Addr::LOCALHOST);
    let client_cookie = bootstrap_client(&proxy);
    let bootstrap_referer = proxy.bootstrap_url("/studio");

    let response = request(
        proxy.origin(),
        &format!(
            "GET /studio HTTP/1.1\r\nHost: {}\r\nCookie: {client_cookie}\r\nReferer: {bootstrap_referer}\r\nConnection: close\r\n\r\n",
            proxy.origin().trim_start_matches("http://"),
        ),
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"studio");

    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        seen[0].header("x-codevalanche-desktop-launch-token"),
        Some(LAUNCH_TOKEN),
    );
    let native_cookie = seen[0].header("cookie").expect("session cookie");
    assert!(native_cookie.contains("codevalanche_session="));
    assert!(!native_cookie.contains("codevalanche_proxy_client="));
    assert_eq!(
        seen[0].header("referer"),
        Some(format!("{}/studio", proxy.origin()).as_str()),
        "the one-time capability reached a route through the referer"
    );
    assert!(!response.headers_all("set-cookie").iter().any(|value| {
        value.starts_with("codevalanche_session=")
            || value.starts_with("codevalanche_proxy_client=")
    }));
    assert_eq!(bootstrap_request(&proxy).status, 403, "bootstrap replayed");
}

// ---------------------------------------------------------------------------
// One Studio origin per installation (live register #30)
// ---------------------------------------------------------------------------

fn installed_proxy(sidecar_origin: &str, record: &std::path::Path) -> AuthenticatedProxy {
    AuthenticatedProxy::start(
        ProxyConfig::new(sidecar_origin, LAUNCH_TOKEN).with_origin_record(record.to_path_buf()),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start")
}

fn studio_get(origin: &str, target: &str, cookie: Option<&str>) -> ClientResponse {
    let authority = origin.trim_start_matches("http://");
    let cookie = cookie.map(|pair| format!("Cookie: {pair}\r\n")).unwrap_or_default();
    request(
        origin,
        &format!("GET {target} HTTP/1.1\r\nHost: {authority}\r\n{cookie}Connection: close\r\n\r\n"),
    )
}

/// The browser engine keys `localStorage`, `sessionStorage` and IndexedDB by
/// origin. A restart that moves the origin opens the Studio on empty storage,
/// which is what every launch did until 10 Oct 2026 (346 dead origins).
#[test]
fn two_launches_of_one_installation_load_one_origin() {
    let profile = tempfile::tempdir().expect("profile");
    let record = origin::studio_origin_record(profile.path());

    let first = installed_proxy("http://127.0.0.1:9", &record);
    let origin = first.origin().to_owned();
    // A launch that served a page, so the restart re-binds a used address.
    assert_eq!(bootstrap_request(&first).status, 303);
    drop(first);
    let second = installed_proxy("http://127.0.0.1:9", &record);

    assert_eq!(
        second.origin(),
        origin,
        "the restart moved the Studio to a new origin, so its storage was empty",
    );
    assert_eq!(second.origin_source(), origin::OriginSource::Recorded);
    let host = url::Url::parse(&origin)
        .expect("proxy origin")
        .host_str()
        .expect("proxy host")
        .parse::<std::net::Ipv4Addr>()
        .expect("IPv4 proxy host");
    assert!(host.is_loopback());
    assert_ne!(host, std::net::Ipv4Addr::LOCALHOST, "127.0.0.1 shares cookies with every dev server");
}

/// The fallback when the recorded address is taken: one new origin, recorded,
/// so the launch after it is stable again — never a new origin per launch.
#[test]
fn a_taken_recorded_address_moves_the_origin_once_and_the_next_launch_keeps_it() {
    let profile = tempfile::tempdir().expect("profile");
    let record = origin::studio_origin_record(profile.path());
    let first = installed_proxy("http://127.0.0.1:9", &record);
    let recorded = first.origin().to_owned();
    drop(first);

    let squatter = TcpListener::bind(recorded.trim_start_matches("http://"))
        .expect("another program takes the recorded address");
    let second = installed_proxy("http://127.0.0.1:9", &record);
    assert_ne!(second.origin(), recorded);
    assert_eq!(second.origin_source(), origin::OriginSource::Rehomed);
    let moved = second.origin().to_owned();
    drop(second);
    drop(squatter);

    let third = installed_proxy("http://127.0.0.1:9", &record);
    assert_eq!(third.origin(), moved, "the move was not recorded");
    assert_eq!(third.origin_source(), origin::OriginSource::Recorded);
}

/// The small windows get their page from the Studio's cookie, never from an
/// exception for their address. A window without it shows these bare words.
#[test]
fn the_small_windows_pages_are_refused_without_the_studio_cookie() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[("content-type", "text/html")], "page"));
    let proxy = native.proxy(&sidecar.origin);
    let cookie = bootstrap_client(&proxy);
    for route in ["computer-use-glow", "computer-use-bar", "computer-use-pip", "quick-ask"] {
        let path = format!("/studio/{route}");
        let bare = studio_get(proxy.origin(), &path, None);
        assert_eq!((bare.status, bare.body.as_slice()), (403, b"proxy_client_unauthorized".as_slice()), "{route}");
        assert!(native.seen().is_empty(), "{route} reached a page without the cookie");
    }
    let admitted = studio_get(proxy.origin(), "/studio/computer-use-bar", Some(&cookie));
    assert_eq!((admitted.status, admitted.body.as_slice()), (200, b"page".as_slice()));
    assert!(sidecar.seen().is_empty());
}

/// What the per-launch random origin used to imply, kept explicitly: on the
/// same origin, the previous launch's browser cookie and bootstrap URL open
/// nothing, and never reach a route.
#[test]
fn a_previous_launch_credentials_open_nothing_on_the_same_origin() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[("content-type", "text/html")], "studio"));
    let profile = tempfile::tempdir().expect("profile");
    let record = origin::studio_origin_record(profile.path());

    let launch = || proxy_from(native.config(&sidecar.origin).with_origin_record(record.clone()));
    let first = launch();
    let old_cookie = bootstrap_client(&first);
    let old_bootstrap = url::Url::parse(&first.bootstrap_url("/studio")).expect("bootstrap URL");
    let old_target = format!("/studio?{}", old_bootstrap.query().expect("capability query"));
    let origin = first.origin().to_owned();
    drop(first);
    let second = launch();
    assert_eq!(second.origin(), origin);

    let stale = studio_get(second.origin(), "/studio", Some(&old_cookie));
    assert_eq!(stale.status, 403, "yesterday's cookie was accepted");
    assert_eq!(stale.body, b"proxy_client_unauthorized");
    assert_eq!(studio_get(second.origin(), &old_target, None).status, 403, "yesterday's bootstrap was accepted");
    assert!(native.seen().is_empty(), "a previous launch's credential reached a route");

    let new_cookie = bootstrap_client(&second);
    assert_ne!(new_cookie, old_cookie);
    let fresh = studio_get(second.origin(), "/studio", Some(&new_cookie));
    assert_eq!(fresh.status, 200);
    assert_eq!(fresh.body, b"studio");
    assert!(sidecar.seen().is_empty());
}

#[test]
fn a_host_authority_can_call_through_without_exposing_its_capability() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| {
        reply(
            200,
            &[("content-type", "application/json")],
            r#"{"ok":true}"#,
        )
    });
    let proxy = native.proxy(&sidecar.origin);

    let response = codevalanche_desktop_shell::commands::authorities::sidecar_http::request_json(
        proxy.origin(),
        "/api/codevalanche/probe/status",
        None,
        Some(Duration::from_secs(5)),
    )
    .expect("host request");
    assert_eq!(response.status, 200);
    assert_eq!(response.body, Some(serde_json::json!({ "ok": true })));

    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    assert_eq!(seen.len(), 1);
    assert!(seen[0]
        .header("x-codevalanche-proxy-host-capability")
        .is_none());
    assert_eq!(
        seen[0].header("x-codevalanche-desktop-launch-token"),
        Some(LAUNCH_TOKEN),
    );
}

#[test]
fn a_protected_route_is_reached_carrying_the_launch_token_and_the_session() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[("content-type", "text/html")], "studio"));
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let response = browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"studio");

    assert!(sidecar.seen().is_empty(), "a native answer was also forwarded");
    let seen = native.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        seen[0].header("x-codevalanche-desktop-launch-token"),
        Some(LAUNCH_TOKEN)
    );
    assert!(seen[0]
        .header("cookie")
        .unwrap()
        .starts_with("codevalanche_session="));
    // The route is told the address the window really opened.
    assert_eq!(
        seen[0].header("host").unwrap(),
        proxy.origin().trim_start_matches("http://")
    );
    assert_eq!(seen[0].header("origin"), Some(proxy.origin()));
}

#[test]
fn an_unprotected_route_never_carries_the_launch_token() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[], "ok"));
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    // A credential the page made up is removed where none is due.
    for forged in ["", "x-codevalanche-desktop-launch-token: forged\r\n"] {
        browser.request(
            &proxy,
            &format!("GET /_next/static/probe/public.js HTTP/1.1\r\nHost: proxy\r\n{forged}Connection: close\r\n\r\n"),
        );
    }
    for unprotected in ["/api/health", "/_next/static/chunk.js"] {
        browser.request(
            &proxy,
            &format!("GET {unprotected} HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n"),
        );
    }

    let seen = native.seen();
    assert_eq!(seen.len(), 2, "the route was never asked, so nothing was proven");
    for seen in seen {
        assert!(
            seen.header("x-codevalanche-desktop-launch-token").is_none(),
            "{} carried the launch token",
            seen.target
        );
    }
    assert!(sidecar.seen().is_empty());
}

#[test]
fn a_hostile_page_cannot_forge_a_credential_and_cannot_read_one_back() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| {
        // A route that echoes what it received is the worst case: if the proxy
        // let the token through as a response header, this is where it would
        // come back.
        reply(
            200,
            &[
                ("x-codevalanche-desktop-launch-token", LAUNCH_TOKEN),
                ("x-debug-echo", LAUNCH_TOKEN),
                ("x-safe", "kept"),
            ],
            "echo",
        )
    });
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let forged = |origin: &str| {
        format!(
            "GET /studio HTTP/1.1\r\nHost: proxy\r\n\
             Cookie: theme=dark; codevalanche_session=forged\r\n\
             Authorization: Bearer forged\r\n\
             X-Codevalanche-Tenant-Id: attacker\r\n\
             x-codevalanche-desktop-launch-token: {}\r\n\
             {origin}Connection: close\r\n\r\n",
            "f".repeat(64)
        )
    };

    // Another page's request does not get as far as a route.
    let foreign = browser.request(
        &proxy,
        &forged("Origin: https://evil.example\r\nReferer: https://evil.example/attack\r\n"),
    );
    assert_eq!(foreign.status, 403);
    assert!(native.seen().is_empty(), "a foreign page reached a route");

    // The same forgery without a declared origin gets there stripped.
    let response = browser.request(&proxy, &forged(""));

    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    assert_eq!(seen.len(), 1);
    // Forged in.
    assert_eq!(
        seen[0].header("x-codevalanche-desktop-launch-token"),
        Some(LAUNCH_TOKEN),
        "the forged token was not replaced by the runtime-scoped one"
    );
    assert!(seen[0].header("authorization").is_none());
    assert!(seen[0].header("x-codevalanche-tenant-id").is_none());
    assert_eq!(seen[0].header("origin"), Some(proxy.origin()));
    assert!(seen[0].header("referer").is_none());
    let cookie = seen[0].header("cookie").unwrap();
    assert!(cookie.starts_with("theme=dark; codevalanche_session="));
    assert!(!cookie.contains("codevalanche_session=forged"));

    // Leaked back out.
    assert_eq!(response.status, 200);
    assert!(response
        .header("x-codevalanche-desktop-launch-token")
        .is_none());
    assert!(response.header("x-debug-echo").is_none());
    assert_eq!(response.header("x-safe"), Some("kept"));
    for (_, value) in &response.headers {
        assert!(
            !value.contains(LAUNCH_TOKEN),
            "a response header carried the launch token"
        );
    }
}

#[test]
fn connection_nominated_headers_never_cross_either_proxy_hop() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| {
        reply(
            200,
            &[
                ("connection", "X-Internal-Only"),
                ("x-internal-only", "route-secret"),
                ("x-safe", "kept"),
            ],
            "ok",
        )
    });
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let response = browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close, X-Rewrite-URL\r\nX-Rewrite-URL: /admin\r\n\r\n",
    );

    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    assert_eq!(seen.len(), 1);
    assert!(seen[0].header("x-rewrite-url").is_none());
    assert!(response.header("x-internal-only").is_none());
    assert_eq!(response.header("x-safe"), Some("kept"));
}

/// Three frames, each one a while after the last.
struct Ticks(usize);
impl ExtensionStream for Ticks {
    fn next_frame(&mut self, _wait: Duration) -> StreamFrame {
        if self.0 == 3 {
            return StreamFrame::End;
        }
        if self.0 > 0 {
            thread::sleep(Duration::from_millis(300));
        }
        let frame = format!("data: tick-{}\n\n", self.0);
        self.0 += 1;
        StreamFrame::Data(frame.into_bytes())
    }
}

/// One frame, then open until the test releases it.
struct Holding {
    sent: bool,
    release: Arc<AtomicBool>,
}
impl ExtensionStream for Holding {
    fn next_frame(&mut self, wait: Duration) -> StreamFrame {
        if !std::mem::replace(&mut self.sent, true) {
            return StreamFrame::Data(b"data: holding\n\n".to_vec());
        }
        if self.release.load(Ordering::Acquire) {
            return StreamFrame::End;
        }
        thread::park_timeout(wait.min(Duration::from_millis(5)));
        StreamFrame::Pending
    }
}

#[test]
fn server_sent_events_arrive_as_they_are_produced_rather_than_at_the_end() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| Reply::Stream(Box::new(Ticks(0))));
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let authority = proxy.origin().trim_start_matches("http://");
    let mut stream = TcpStream::connect(authority).expect("proxy connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
        .write_all(
            browser
                .authorize(
                    "GET /api/codevalanche/probe/stream HTTP/1.1\r\nHost: proxy\r\nAccept: text/event-stream\r\n\r\n",
                )
                .as_bytes(),
        )
        .unwrap();
    stream.flush().unwrap();

    let mut reader = BufReader::new(stream);
    let mut head = String::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" || line.is_empty() {
            break;
        }
        head.push_str(&line);
    }
    assert!(head.to_lowercase().contains("text/event-stream"));

    // The first frame has to arrive well before the stream ends, or the proxy is
    // buffering and SSE is broken however correct the final bytes look.
    let started = Instant::now();
    let mut seen_first = None;
    let mut frames = 0;
    let deadline = started + Duration::from_secs(8);
    while frames < 3 && Instant::now() < deadline {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        if line.contains("data: tick-") {
            frames += 1;
            if seen_first.is_none() {
                seen_first = Some(started.elapsed());
            }
        }
    }
    assert_eq!(frames, 3, "every SSE frame must arrive");
    let first = seen_first.expect("a first frame");
    assert!(
        first < Duration::from_millis(600),
        "the first SSE frame arrived after {first:?}; the proxy is buffering the stream"
    );
    assert!(
        started.elapsed() >= Duration::from_millis(600),
        "all three frames arrived at once, so they were not streamed"
    );
    assert!(sidecar.seen().is_empty());
}

#[test]
fn an_open_sse_response_holds_its_request_permit_until_the_stream_ends() {
    let release_stream = Arc::new(AtomicBool::new(false));
    let responder_release = release_stream.clone();
    let sidecar = silent_sidecar();
    let native = Native::start(move |request| {
        if request.target == "/api/codevalanche/probe/stream" {
            return Reply::Stream(Box::new(Holding { sent: false, release: responder_release.clone() }));
        }
        reply(200, &[], "after-stream")
    });

    let mut config = native.config(&sidecar.origin);
    config.max_concurrent_requests = 1;
    config.client_header_read_timeout = Duration::from_millis(100);
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start");
    let browser = BrowserClient::new(&proxy);
    let authority = proxy.origin().trim_start_matches("http://");

    let mut stream = TcpStream::connect(authority).expect("SSE connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream
        .write_all(
            browser
                .authorize(
                    "GET /api/codevalanche/probe/stream HTTP/1.1\r\nHost: proxy\r\nAccept: text/event-stream\r\nConnection: close\r\n\r\n",
                )
                .as_bytes(),
        )
        .unwrap();
    stream.flush().unwrap();
    let mut reader = BufReader::new(stream);
    let mut saw_frame = false;
    for _ in 0..32 {
        let mut line = String::new();
        reader.read_line(&mut line).expect("SSE read");
        if line.contains("data: holding") {
            saw_frame = true;
            break;
        }
    }
    assert!(saw_frame, "the open stream did not reach the browser");

    let mut waiting = TcpStream::connect(authority).expect("waiting request connect");
    waiting
        .set_read_timeout(Some(Duration::from_millis(250)))
        .unwrap();
    waiting
        .write_all(
            browser
                .authorize(
                    "GET /studio/after-stream HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
                )
                .as_bytes(),
        )
        .unwrap();
    waiting.flush().unwrap();

    let mut probe = [0_u8; 1];
    let blocked = waiting.read(&mut probe);
    assert!(
        matches!(
            &blocked,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                )
        ),
        "a second request completed while the SSE stream still owned the only permit: {blocked:?}"
    );
    assert!(
        native
            .seen()
            .iter()
            .all(|request| request.target != "/studio/after-stream"),
        "the second request reached its route before the SSE lifetime ended"
    );

    release_stream.store(true, Ordering::Release);
    let mut rest = Vec::new();
    reader.read_to_end(&mut rest).expect("finish SSE");
    waiting
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut response = Vec::new();
    waiting
        .read_to_end(&mut response)
        .expect("waiting response");
    let response = parse_response(&response);
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"after-stream");
    assert!(sidecar.seen().is_empty());
}

/// A page asking to turn its connection into a WebSocket.
const UPGRADE_REQUEST: &str = "GET /api/codevalanche/probe/socket HTTP/1.1\r\nHost: proxy\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";

/// The proxy joins no two sockets: nothing in the application opens a WebSocket
/// through it. An upgrade is refused with an ordinary answer, never `101`, and
/// neither a route nor the background service hears about it.
#[test]
fn a_websocket_upgrade_is_refused_and_no_second_socket_is_joined() {
    let sidecar = StubSidecar::start(|_request, stream| {
        let _ = stream.write_all(
            b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
    });
    let native = Native::start(|_| reply(200, &[], "route"));
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    for target in ["/api/codevalanche/probe/socket", "/api/codevalanche/no-such-route"] {
        let response = browser.request(
            &proxy,
            &UPGRADE_REQUEST
                .replace("/api/codevalanche/probe/socket", target)
                .replace("Connection: Upgrade", "Connection: Upgrade, close"),
        );
        assert!(
            (400..500).contains(&response.status),
            "{target}: an upgrade was answered {}",
            response.status
        );
        assert!(response.header("upgrade").is_none(), "{target}");
        assert!(response.header("sec-websocket-accept").is_none(), "{target}");
    }
    assert!(native.seen().is_empty(), "a route ran for an upgrade request");
    assert!(sidecar.seen().is_empty(), "the upgrade was forwarded");

    // Control: the same address without the upgrade does answer.
    let plain = browser.request(
        &proxy,
        "GET /api/codevalanche/probe/socket HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!((plain.status, plain.body.as_slice()), (200, b"route".as_slice()));
}

/// A page that asks for an upgrade and then keeps its socket open must not keep
/// the request permit with it: with a single permit, the next request is served.
#[test]
fn a_refused_websocket_gives_its_request_permit_back_while_its_socket_stays_open() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[], "after-socket"));
    let mut config = native.config(&sidecar.origin);
    config.max_concurrent_requests = 1;
    let proxy = proxy_from(config);
    let browser = BrowserClient::new(&proxy);
    let authority = proxy.origin().trim_start_matches("http://");

    let mut websocket = TcpStream::connect(authority).expect("websocket connect");
    websocket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    websocket
        .write_all(browser.authorize(UPGRADE_REQUEST).as_bytes())
        .unwrap();
    websocket.flush().unwrap();
    let mut head = Vec::new();
    let mut byte = [0_u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        assert_ne!(websocket.read(&mut byte).expect("handshake read"), 0);
        head.push(byte[0]);
    }
    assert!(!String::from_utf8_lossy(&head).starts_with("HTTP/1.1 101"));

    let after = browser.request(
        &proxy,
        "GET /studio/after-socket HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(after.status, 200);
    assert_eq!(after.body, b"after-socket");
    drop(websocket);
    assert!(sidecar.seen().is_empty());
}

/// Every answer goes through one response policy, whatever its status: the
/// session is taken into the shell, a replacement for the window's own cookie is
/// refused, connection headers and echoed tokens are dropped, and ordinary
/// cookies are kept.
#[test]
fn an_answer_of_any_status_goes_through_the_response_credential_policy() {
    for status in [200, 302, 409, 500] {
        let sidecar = silent_sidecar();
        let native = Native::admitting(Admission::PreSession, move |_| {
            reply(
                status,
                &[
                    ("set-cookie", "codevalanche_session=socket.session; Path=/; HttpOnly; Max-Age=3600"),
                    ("set-cookie", "codevalanche_proxy_client=forged; Path=/"),
                    ("set-cookie", "theme=dark; Path=/"),
                    ("keep-alive", "timeout=60"),
                    ("upgrade", "websocket"),
                    ("x-debug-echo", LAUNCH_TOKEN),
                    ("cache-control", "public, max-age=60"),
                ],
                "",
            )
        });
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
        let proxy = AuthenticatedProxy::start(native.config(&sidecar.origin), jar.clone())
            .expect("proxy start");
        let browser = BrowserClient::new(&proxy);

        let response = browser.request(
            &proxy,
            "GET /api/codevalanche/probe/grant HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
        );

        assert_eq!(response.status, status);
        assert_eq!(
            response.headers_all("set-cookie"),
            vec!["theme=dark; Path=/"],
            "{status}: the shell must capture the session, refuse proxy-client replacement, and retain ordinary cookies"
        );
        assert!(response.header("keep-alive").is_none(), "{status}");
        assert!(response.header("upgrade").is_none(), "{status}");
        assert!(response.header("x-debug-echo").is_none(), "{status}");
        assert_eq!(response.header("cache-control"), Some("no-store"), "{status}");
        assert_eq!(
            jar.current(codevalanche_desktop_shell::proxy::cookies::now_ms())
                .as_deref(),
            Some("socket.session"),
            "{status}"
        );
        assert!(sidecar.seen().is_empty());
    }
}

#[test]
fn a_declared_body_over_the_limit_is_refused_before_any_route_runs() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[], "ok"));
    let mut config = native.config(&sidecar.origin);
    config.max_request_bytes = 64;
    let proxy = proxy_from(config);
    let browser = BrowserClient::new(&proxy);

    let send = |length: usize| {
        let body = "x".repeat(length);
        browser.request(
            &proxy,
            &format!(
                "POST /api/codevalanche/probe/upload HTTP/1.1\r\nHost: proxy\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
            ),
        )
    };
    for over in [65, 128] {
        assert_eq!(send(over).status, 413);
    }
    assert!(native.seen().is_empty(), "the route ran anyway");
    assert!(sidecar.seen().is_empty(), "the body was forwarded anyway");

    // The limit itself still goes through.
    assert_eq!(send(64).status, 200);
    assert_eq!(native.seen().len(), 1);
}

#[test]
fn a_body_inside_the_limit_streams_through_intact() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[], "stored"));
    let mut config = native.config(&sidecar.origin);
    config.max_request_bytes = 4096;
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start");
    let browser = BrowserClient::new(&proxy);

    let body: String = ("0123456789abcdef").repeat(128);
    let response = browser.request(
        &proxy,
        &format!(
            "POST /api/codevalanche/probe/upload HTTP/1.1\r\nHost: proxy\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ),
    );
    assert_eq!(response.status, 200);
    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].body, body.as_bytes());
    assert_eq!(seen[0].method, "POST");
}

#[test]
fn a_redirect_is_handed_to_the_window_rather_than_followed_and_its_location_moves_to_the_proxy_origin() {
    let sidecar = silent_sidecar();
    let origin = sidecar.origin.clone();
    let native = Native::start(move |request| match request.target.as_str() {
        "/studio" => reply(302, &[("location", &format!("{origin}/studio/chat?next=1"))], ""),
        "/api/codevalanche/probe/start" => reply(
            302,
            &[("location", "https://accounts.example/authorize?x=1")],
            "",
        ),
        _ => reply(200, &[], "followed"),
    });
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let response = browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 302, "the redirect must not be followed");
    assert_eq!(
        response.header("location").unwrap(),
        format!("{}/studio/chat?next=1", proxy.origin())
    );
    assert_eq!(
        native.seen().len(),
        1,
        "following the redirect would have produced a second request"
    );

    // An external destination is passed through untouched: rewriting it onto the
    // proxy origin would make the shell a proxy for the whole internet.
    let external = browser.request(
        &proxy,
        "GET /api/codevalanche/probe/start HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(
        external.header("location"),
        Some("https://accounts.example/authorize?x=1")
    );
    assert!(sidecar.seen().is_empty());
}

#[test]
fn every_credentialed_response_is_non_storable_even_when_its_route_says_public() {
    let sidecar = silent_sidecar();
    let native = Native::start(|request| match request.target.as_str() {
        "/api/codevalanche/probe/asset" => reply(
            200,
            &[("cache-control", "public, max-age=31536000, immutable")],
            "asset",
        ),
        "/api/codevalanche/probe/runs" => reply(200, &[], "runs"),
        _ => reply(200, &[("cache-control", "max-age=60")], "declared"),
    });
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let credentialed = browser.request(
        &proxy,
        "GET /api/codevalanche/probe/runs HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(credentialed.body, b"runs");
    assert_eq!(credentialed.header("cache-control"), Some("no-store"));

    let asset = browser.request(
        &proxy,
        "GET /api/codevalanche/probe/asset HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(asset.body, b"asset");
    assert_eq!(asset.header("cache-control"), Some("no-store"));

    // A route's own cache intent never overrides a response tied to a launch or
    // session credential.
    let declared = browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(declared.body, b"declared");
    assert_eq!(declared.header("cache-control"), Some("no-store"));
    assert!(sidecar.seen().is_empty());
}

#[test]
fn the_accounts_session_is_captured_from_set_cookie_and_never_reaches_the_browser() {
    let sidecar = silent_sidecar();
    let native = Native::admitting(Admission::PreSession, |request| {
        if request.target == "/api/codevalanche/probe/callback" {
            return reply(
                200,
                &[
                    (
                        "set-cookie",
                        "codevalanche_session=oidc.value; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600",
                    ),
                    ("set-cookie", "theme=dark; Path=/"),
                    ("cache-control", "public, max-age=60"),
                ],
                "signed-in",
            );
        }
        reply(200, &[], "after")
    });
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
    let proxy = AuthenticatedProxy::start(native.config(&sidecar.origin), jar)
        .expect("proxy start");
    let browser = BrowserClient::new(&proxy);

    let callback = browser.request(
        &proxy,
        "GET /api/codevalanche/probe/callback HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    let set_cookies = callback.headers_all("set-cookie");
    assert_eq!(
        set_cookies,
        vec!["theme=dark; Path=/"],
        "the session cookie must not reach the browser; other cookies must"
    );
    assert_eq!(callback.header("cache-control"), Some("no-store"));

    // The very next request carries the identity the route just issued, even
    // though the client never stored or sent it.
    browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    let studio = seen.iter().find(|entry| entry.target == "/studio").unwrap();
    assert_eq!(
        studio.header("cookie"),
        Some("codevalanche_session=oidc.value")
    );
}

#[test]
fn an_accounts_sign_out_empties_the_shell_held_session() {
    let sidecar = silent_sidecar();
    let native = Native::admitting(Admission::PreSession, |request| match request.target.as_str() {
        "/api/codevalanche/probe/callback" => reply(
            200,
            &[(
                "set-cookie",
                "codevalanche_session=oidc.value; Path=/; Max-Age=3600",
            )],
            "in",
        ),
        "/api/codevalanche/probe/sign-out" => reply(
            200,
            &[(
                "set-cookie",
                "codevalanche_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
            )],
            "out",
        ),
        _ => reply(200, &[], "after"),
    });
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
    let proxy = AuthenticatedProxy::start(native.config(&sidecar.origin), jar)
        .expect("proxy start");
    let browser = BrowserClient::new(&proxy);

    for target in [
        "/api/codevalanche/probe/callback",
        "/studio/signed-in",
        "/api/codevalanche/probe/sign-out",
        "/studio",
    ] {
        browser.request(
            &proxy,
            &format!("GET {target} HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n"),
        );
    }

    assert!(sidecar.seen().is_empty());
    let seen = native.seen();
    let signed_in = seen.iter().find(|entry| entry.target == "/studio/signed-in").unwrap();
    assert_eq!(
        signed_in.header("cookie"),
        Some("codevalanche_session=oidc.value"),
        "there was no session to sign out of"
    );
    let studio = seen.iter().find(|entry| entry.target == "/studio").unwrap();
    assert!(
        studio.header("cookie").is_none(),
        "the session survived a sign-out"
    );
}

#[test]
fn a_burst_waits_for_a_permit_instead_of_all_landing_on_a_route_at_once() {
    let in_flight = Arc::new(Mutex::new(0_usize));
    let watermark = Arc::new(Mutex::new(0_usize));
    let responder_in_flight = in_flight.clone();
    let responder_watermark = watermark.clone();
    let sidecar = silent_sidecar();
    let native = Native::start(move |_| {
        {
            let mut current = responder_in_flight.lock().unwrap();
            *current += 1;
            let mut peak = responder_watermark.lock().unwrap();
            *peak = (*peak).max(*current);
        }
        thread::sleep(Duration::from_millis(200));
        *responder_in_flight.lock().unwrap() -= 1;
        reply(200, &[], "slow")
    });

    let mut config = native.config(&sidecar.origin);
    config.max_concurrent_requests = 2;
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start");
    let browser = BrowserClient::new(&proxy);

    let origin = proxy.origin().to_owned();
    let authorized =
        browser.authorize("GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n");
    let callers: Vec<_> = (0..8)
        .map(|_| {
            let origin = origin.clone();
            let authorized = authorized.clone();
            thread::spawn(move || request(&origin, &authorized).status)
        })
        .collect();

    // Backpressure, not rejection: every caller is served, just not all at once.
    for caller in callers {
        assert_eq!(caller.join().unwrap(), 200);
    }
    assert_eq!(native.seen().len(), 8);
    assert!(sidecar.seen().is_empty());
    let peak = *watermark.lock().unwrap();
    assert!(
        peak <= 2,
        "the route saw {peak} concurrent requests; the permit bound did not hold"
    );
}

#[test]
fn an_unreachable_sidecar_neither_hangs_nor_fails_an_answer() {
    // A port nothing is listening on: the stub is started and immediately
    // dropped so the address is real and closed.
    let origin = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())
    };
    let native = Native::start(|_| reply(200, &[], "studio"));
    let proxy = native.proxy(&origin);
    let browser = BrowserClient::new(&proxy);
    let started = Instant::now();
    let response = browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"studio");
    assert_eq!(response.header("cache-control"), Some("no-store"));

    // An address nobody owns keeps a typed answer of its own.
    let unknown = browser.request(
        &proxy,
        "GET /api/codevalanche/no-such-route HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(unknown.status, 404);
    assert_eq!(unknown.body, b"native_route_not_found");
    assert_eq!(unknown.header("cache-control"), Some("no-store"));
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "an answer waited for a service it does not need"
    );
}

/// A route that dies before it answered is a typed failure for its caller, and
/// for nobody else.
#[test]
fn a_route_that_dies_before_answering_keeps_a_typed_failure() {
    let sidecar = silent_sidecar();
    let native = Native::start(|request| {
        assert_ne!(request.target, "/api/codevalanche/probe/dies", "the route dies here");
        reply(200, &[], "alive")
    });
    let proxy = native.proxy(&sidecar.origin);
    let browser = BrowserClient::new(&proxy);

    let read = browser.request(
        &proxy,
        "GET /api/codevalanche/probe/dies HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(read.status, 503);
    let body: serde_json::Value = serde_json::from_slice(&read.body).expect("a typed refusal");
    assert_eq!(body["error"], "native_route_unavailable");
    assert_eq!(body["reason"], "extension_panicked");

    // A write may have acted, so it is never reported as merely unavailable.
    let write = browser.request(
        &proxy,
        "POST /api/codevalanche/probe/dies HTTP/1.1\r\nHost: proxy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(write.status, 500);
    assert_eq!(native.seen().len(), 2, "a request that died was repeated");
    assert!(sidecar.seen().is_empty());

    let next = browser.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!((next.status, next.body.as_slice()), (200, b"alive".as_slice()));
}

#[test]
fn dropping_the_proxy_closes_the_listener() {
    let sidecar = silent_sidecar();
    let native = Native::start(|_| reply(200, &[], "ok"));
    let origin = {
        let proxy = native.proxy(&sidecar.origin);
        let origin = proxy.origin().to_owned();
        let browser = BrowserClient::new(&proxy);
        assert_eq!(
            browser
                .request(
                    &proxy,
                    "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n"
                )
                .status,
            200
        );
        origin
    };
    // Give the runtime shutdown a moment to release the socket.
    thread::sleep(Duration::from_millis(300));
    let authority = origin.trim_start_matches("http://");
    assert!(
        TcpStream::connect_timeout(&authority.parse().unwrap(), Duration::from_millis(500))
            .and_then(|mut stream| {
                stream.write_all(b"GET /studio HTTP/1.1\r\nHost: proxy\r\n\r\n")?;
                let mut buffer = Vec::new();
                stream.read_to_end(&mut buffer)?;
                Ok(buffer)
            })
            .map(|buffer| buffer.is_empty())
            .unwrap_or(true),
        "the proxy still answers after being dropped"
    );
}

// -- Item 11: a sidecar crash must not brick the running application --------
//
// `HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 11: the shell owned one immutable
// sidecar child and the proxy answered `sidecar_unavailable` for every request
// from the moment Node died until relaunch. The proxy now answers without that
// child. These tests run the REAL supervisor and the REAL proxy over real
// sockets, with a stub standing in for the sidecar process, and prove that an
// answer survives the restart, a slow restart and a service that is gone, and
// that the window can still be told what happened.

/// A supervised "process" whose liveness the test controls, holding the stub
/// server that is standing in for it.
struct StubChild {
    pid: u32,
    exit: Arc<Mutex<Option<u32>>>,
    _stub: StubSidecar,
}

impl codevalanche_desktop_shell::sidecar_supervisor::SupervisedChild for StubChild {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn exit_code(&self) -> Option<u32> {
        *self.exit.lock().unwrap()
    }
}

fn ok_responder(_request: &SeenRequest, stream: &mut TcpStream) {
    respond(stream, "200 OK", &[("content-type", "text/plain")], "alive");
}

/// A loopback port that is free right now. The stub binds it, is stopped, and a
/// replacement binds it again - the same thing a supervised restart does.
fn reserve_loopback_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("port reservation");
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    port
}

fn wait_until_port_is_closed(port: u16) {
    let address: std::net::SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&address, Duration::from_millis(100)).is_err() {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
    panic!("the stub sidecar never released port {port}");
}

fn supervisor_policy(
    backoff: Duration,
) -> codevalanche_desktop_shell::sidecar_supervisor::SupervisorPolicy {
    use codevalanche_desktop_shell::sidecar_supervisor::{
        SupervisorPolicy, MAX_SIDECAR_RESTARTS, SIDECAR_RESTART_WINDOW,
    };
    SupervisorPolicy {
        poll_interval: Duration::from_millis(5),
        backoff: [backoff; MAX_SIDECAR_RESTARTS as usize],
        // The SHIPPED window: these tests are about the proxy riding out a
        // restart, and a short one here would let the budget age out mid-test
        // and change what they are measuring.
        restart_window: SIDECAR_RESTART_WINDOW,
    }
}

fn fast_supervisor_policy() -> codevalanche_desktop_shell::sidecar_supervisor::SupervisorPolicy {
    supervisor_policy(Duration::from_millis(5))
}

/// Block until the supervisor has actually noticed the crash, so what happens
/// next is a statement about the proxy and not about scheduling.
fn wait_for_restarting(
    supervisor: &codevalanche_desktop_shell::sidecar_supervisor::SidecarSupervisor,
) {
    use codevalanche_desktop_shell::sidecar_supervisor::SidecarPhase;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if supervisor.snapshot().phase == SidecarPhase::Restarting {
            return;
        }
        thread::sleep(Duration::from_millis(2));
    }
    panic!(
        "the supervisor never entered a restart: {:?}",
        supervisor.snapshot()
    );
}

/// THE CORE CLAIM OF ITEM 11. A request issued while the sidecar is being
/// replaced is not a permanent `502`: it is answered, and does not wait for the
/// replacement.
#[test]
fn a_request_during_a_sidecar_restart_is_answered_without_waiting_for_it() {
    use codevalanche_desktop_shell::sidecar_supervisor::{SidecarSupervisor, SupervisedChild};

    let port = reserve_loopback_port();
    let first_exit = Arc::new(Mutex::new(None));
    let adopted = Box::new(StubChild {
        pid: 4_242,
        exit: first_exit.clone(),
        _stub: StubSidecar::start_on(port, ok_responder),
    }) as Box<dyn SupervisedChild>;

    // The launcher puts a NEW stub on the SAME port, which is what the shipped
    // launcher does: the same spawn environment carries the same `PORT`.
    let launcher: codevalanche_desktop_shell::sidecar_supervisor::SidecarLaunch =
        Arc::new(move |_stop: &AtomicBool| {
            Ok(Box::new(StubChild {
                pid: 4_243,
                exit: Arc::new(Mutex::new(None)),
                _stub: StubSidecar::start_on(port, ok_responder),
            }) as Box<dyn SupervisedChild>)
        });

    // A backoff long enough that the request below definitely arrives while the
    // sidecar is still gone.
    let supervisor = SidecarSupervisor::adopt_with_policy(
        adopted,
        launcher,
        supervisor_policy(Duration::from_millis(400)),
    );
    let native = Native::start(|_| reply(200, &[], "alive"));
    let proxy = proxy_from(
        native
            .config(&format!("http://127.0.0.1:{port}"))
            .supervised_by(supervisor.status()),
    );
    let client = BrowserClient::new(&proxy);

    let before = client.request(&proxy, "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n");
    assert_eq!(before.status, 200, "the proxy did not answer");

    // THE CRASH. The supervisor drops the child, which takes the listener with
    // it, so the port really is closed while the request below is in flight.
    *first_exit.lock().unwrap() = Some(1);
    wait_for_restarting(&supervisor);
    wait_until_port_is_closed(port);

    let during = client.request(&proxy, "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n");
    assert_eq!(
        during.status,
        200,
        "a request during a bounded restart was refused instead of recovered: {}",
        String::from_utf8_lossy(&during.body)
    );
    assert_eq!(String::from_utf8_lossy(&during.body), "alive");

    assert!(
        // Short on purpose: Windows retries a refused loopback connect for two seconds, long
        // enough to reach the replacement.
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(100)).is_err(),
        "the replacement was already up, so this proved nothing about the gap"
    );

    // The replacement still arrives, on its own.
    let deadline = Instant::now() + Duration::from_secs(10);
    while supervisor.snapshot().pid != 4_243 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
    let snapshot = supervisor.snapshot();
    assert_eq!(snapshot.restart_attempt, 1);
    assert_eq!(snapshot.pid, 4_243, "the replacement is a different process");
}

/// And when the restart takes longer than any grace, requests are still answered
/// at once, and an address nobody owns is still `404`: a missing route is never
/// dressed up as a service that will come back.
#[test]
fn a_restart_that_outlasts_the_grace_changes_no_answer() {
    use codevalanche_desktop_shell::sidecar_supervisor::{SidecarSupervisor, SupervisedChild};

    let port = reserve_loopback_port();
    let exit = Arc::new(Mutex::new(None));
    let adopted = Box::new(StubChild {
        pid: 6_100,
        exit: exit.clone(),
        _stub: StubSidecar::start_on(port, ok_responder),
    }) as Box<dyn SupervisedChild>;
    let launcher: codevalanche_desktop_shell::sidecar_supervisor::SidecarLaunch =
        Arc::new(move |_stop: &AtomicBool| {
            Ok(Box::new(StubChild {
                pid: 6_101,
                exit: Arc::new(Mutex::new(None)),
                _stub: StubSidecar::start_on(port, ok_responder),
            }) as Box<dyn SupervisedChild>)
        });

    let native = Native::start(|_| reply(200, &[], "alive"));
    let mut config = native.config(&format!("http://127.0.0.1:{port}"));
    config.restart_grace = Duration::from_millis(150);
    // The restart deliberately takes longer than the grace.
    let supervisor = SidecarSupervisor::adopt_with_policy(
        adopted,
        launcher,
        supervisor_policy(Duration::from_secs(3)),
    );
    let proxy = proxy_from(config.supervised_by(supervisor.status()));
    let client = BrowserClient::new(&proxy);

    *exit.lock().unwrap() = Some(1);
    wait_for_restarting(&supervisor);
    wait_until_port_is_closed(port);

    let started = Instant::now();
    let response = client.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"alive");
    let unknown = client.request(
        &proxy,
        "GET /api/codevalanche/no-such-route HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(unknown.status, 404);
    assert_eq!(unknown.body, b"native_route_not_found");
    assert!(unknown.header("retry-after").is_none());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "an answer waited for the restart"
    );
    assert_eq!(
        supervisor.snapshot().phase,
        codevalanche_desktop_shell::sidecar_supervisor::SidecarPhase::Restarting,
        "the restart was already over, so this proved nothing about it"
    );
}

#[test]
fn a_sidecar_that_never_comes_back_leaves_answers_working_and_a_readable_page() {
    use codevalanche_desktop_shell::sidecar_supervisor::{
        SidecarPhase, SidecarSupervisor, SupervisedChild,
    };

    let port = reserve_loopback_port();
    let exit = Arc::new(Mutex::new(None));
    let adopted = Box::new(StubChild {
        pid: 5_100,
        exit: exit.clone(),
        _stub: StubSidecar::start_on(port, ok_responder),
    }) as Box<dyn SupervisedChild>;

    // Every relaunch fails, the way a broken payload or an unbindable port
    // would.
    let launcher: codevalanche_desktop_shell::sidecar_supervisor::SidecarLaunch =
        Arc::new(|_stop: &AtomicBool| Err("sidecar_readiness_failed:http_503".to_owned()));

    let native = Native::start(|_| reply(200, &[], "alive"));
    let mut config = native.config(&format!("http://127.0.0.1:{port}"));
    // Shorten the wait so the test does not spend the full production grace
    // proving something the supervisor has already decided.
    config.restart_grace = Duration::from_millis(500);
    let supervisor =
        SidecarSupervisor::adopt_with_policy(adopted, launcher, fast_supervisor_policy());
    let proxy = proxy_from(config.supervised_by(supervisor.status()));
    let client = BrowserClient::new(&proxy);

    *exit.lock().unwrap() = Some(9);
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline && supervisor.snapshot().phase != SidecarPhase::Dead {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        supervisor.snapshot().phase,
        SidecarPhase::Dead,
        "the supervisor never gave up"
    );
    wait_until_port_is_closed(port);

    // The workspace does not need the service that is gone.
    let response = client.request(
        &proxy,
        "GET /studio HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"alive");

    // TASK 2 (b) + (d), OWNER DECISION 2026-09-21. The application stays open
    // now, so a WINDOW that asks for the service, when the service cannot be
    // started any more, must come back with something a person can read.
    let navigation = stopped_page(
        &proxy,
        &client,
        &navigating_to(codevalanche_desktop_shell::proxy::SERVICE_RESTART_PATH),
    );
    assert_eq!(navigation.status, 503);
    assert_eq!(
        navigation.header("content-type"),
        Some("text/html; charset=utf-8"),
        "a navigation must be answered with a page"
    );
    assert_eq!(navigation.header("cache-control"), Some("no-store"));
    let page = String::from_utf8_lossy(&navigation.body).into_owned();
    assert!(page.contains("<!DOCTYPE html"));
    assert!(
        page.contains("background service stopped"),
        "the page must say what happened"
    );
    // N2 S1 (13 Oct 2026): the menu row is named only where it is still on
    // screen, the macOS menu bar; on Windows this page replaced it.
    assert_eq!(
        page.contains("Restart Sidecar"),
        cfg!(target_os = "macos"),
        "the page must name the menu item only where the reader can see it"
    );

    // ADDED 2026-09-21, SECOND ROUND. The page carries its own control, so the
    // instruction above it is followable on Windows too, where the menu it
    // names is drawn by the workspace page that this page has just replaced.
    // Exactly one destination, and nothing the engine would go and fetch.
    assert!(
        page.contains(&format!(
            "href=\"{}\">Restart the background service</a>",
            codevalanche_desktop_shell::proxy::SERVICE_RESTART_PATH
        )),
        "the page must carry the control that starts the service again"
    );
    assert_eq!(
        page.matches("href=").count(),
        1,
        "one control, and no other destination"
    );
    assert!(!page.contains("src="), "the page must fetch nothing");

    // (d) Nothing from inside the machine reaches the reader. "Restart
    // Sidecar" is allowed exactly once, and only because it is the NAME OF THE
    // MENU ITEM they have to click.
    let readable = page.replace("Restart Sidecar", "").to_ascii_lowercase();
    for forbidden in [
        "sidecar",
        "503",
        "502",
        "sidecar_restart_limit_reached",
        "restart_limit",
        "proxy",
        "supervisor",
        "node.exe",
        "panic",
        "stack trace",
        "exit code",
    ] {
        assert!(
            !readable.contains(forbidden),
            "the served page shows the user {forbidden:?}"
        );
    }
}

/// The window's own navigation to the recovery address, with a recovery that can
/// no longer be started: the page that says the service stopped.
fn stopped_page(proxy: &AuthenticatedProxy, client: &BrowserClient, raw: &str) -> ClientResponse {
    use codevalanche_desktop_shell::sidecar_supervisor::ManualRestartOutcome;
    codevalanche_desktop_shell::proxy::register_service_restart(
        proxy.origin(),
        Arc::new(|| ManualRestartOutcome::Stopped),
    );
    client.request(proxy, raw)
}

/// A supervisor that has already given up, a live proxy in front of it, and a
/// counter wrapped around the ONE recovery the page's control can ask for.
///
/// The counter wraps the REAL `SidecarSupervisor::request_manual_restart` - the
/// same function the Help menu's recovery row reaches through the shell's
/// runtime - so these tests prove the path starts the real recovery exactly
/// once, and not that a stub was called.
fn a_service_that_gave_up() -> (
    AuthenticatedProxy,
    BrowserClient,
    Arc<codevalanche_desktop_shell::sidecar_supervisor::SidecarSupervisor>,
    Arc<std::sync::atomic::AtomicUsize>,
) {
    use codevalanche_desktop_shell::sidecar_supervisor::{
        SidecarPhase, SidecarSupervisor, SupervisedChild,
    };

    let port = reserve_loopback_port();
    let exit = Arc::new(Mutex::new(None));
    let adopted = Box::new(StubChild {
        pid: 5_300,
        exit: exit.clone(),
        _stub: StubSidecar::start_on(port, ok_responder),
    }) as Box<dyn SupervisedChild>;
    // Every relaunch fails, so the supervisor reaches the state the page
    // describes and stays in it.
    let launcher: codevalanche_desktop_shell::sidecar_supervisor::SidecarLaunch =
        Arc::new(|_stop: &AtomicBool| Err("sidecar_readiness_failed:http_503".to_owned()));

    let mut config = ProxyConfig::new(format!("http://127.0.0.1:{port}"), LAUNCH_TOKEN);
    config.restart_grace = Duration::from_millis(200);
    let supervisor = Arc::new(SidecarSupervisor::adopt_with_policy(
        adopted,
        launcher,
        fast_supervisor_policy(),
    ));
    let proxy = AuthenticatedProxy::start(
        config.supervised_by(supervisor.status()),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start");
    let client = BrowserClient::new(&proxy);

    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = asked.clone();
    let recovering = supervisor.clone();
    codevalanche_desktop_shell::proxy::register_service_restart(
        proxy.origin(),
        Arc::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
            recovering.request_manual_restart()
        }),
    );

    *exit.lock().unwrap() = Some(9);
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline && supervisor.snapshot().phase != SidecarPhase::Dead {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        supervisor.snapshot().phase,
        SidecarPhase::Dead,
        "the supervisor never gave up"
    );
    wait_until_port_is_closed(port);
    (proxy, client, supervisor, asked)
}

/// What a WINDOW sends when a person clicks a link.
fn navigating_to(path: &str) -> String {
    format!(
        "GET {path} HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\
         Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8\r\n\r\n"
    )
}

/// OWNER DECISION 2026-09-21. The page the window is left on can now ask for
/// the background service itself, without running a line of script.
///
/// One click, one recovery, and an answer that walks the window back to the
/// workspace on its own.
#[test]
fn the_stopped_page_can_ask_for_the_service_itself_and_asks_exactly_once() {
    let (proxy, client, _supervisor, asked) = a_service_that_gave_up();
    let restart_path = codevalanche_desktop_shell::proxy::SERVICE_RESTART_PATH;

    let answer = client.request(&proxy, &navigating_to(restart_path));

    assert_eq!(
        asked.load(Ordering::SeqCst),
        1,
        "one navigation must start exactly one recovery"
    );
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(answer.header("cache-control"), Some("no-store"));

    // The window returns to the address it was on, which is what makes the
    // recovery invisible: the same navigation that failed now succeeds.
    let startup = format!("1; url={}/studio", proxy.origin());
    assert_eq!(
        answer.header("refresh"),
        Some(startup.as_str()),
        "the accepted recovery must send the window back to the startup URL"
    );

    // The same page, one line different.
    let page = String::from_utf8_lossy(&answer.body).into_owned();
    assert!(page.contains("<!DOCTYPE html"));
    assert!(
        page.contains("Restarting&hellip; the workspace will come back on its own in a moment."),
        "the reader must be told the click did something"
    );
    assert!(
        !page.contains("Use the button below to start it again"),
        "the line that changed must not still be there"
    );
    assert!(
        page.contains("background service stopped"),
        "everything else about the page is unchanged"
    );

    // And nothing from inside the machine reached the reader, here either.
    let readable = page.replace("Restart Sidecar", "").to_ascii_lowercase();
    for forbidden in [
        "sidecar",
        "503",
        "502",
        "restart_limit",
        "proxy",
        "supervisor",
        "node.exe",
        "panic",
        "stack trace",
        "exit code",
    ] {
        assert!(
            !readable.contains(forbidden),
            "the served page shows the user {forbidden:?}"
        );
    }
}

/// Nothing but a WINDOW may start a recovery.
///
/// A script's `fetch`, a subresource, a `POST` from anywhere: a typed
/// plain-text refusal, and the supervisor is not asked for anything. This is
/// the half of the reachability argument that the loopback bind and the
/// capability cookie do not cover on their own - those say WHO can reach the
/// path, this says WHAT KIND of request is allowed to act.
#[test]
fn only_a_window_may_ask_the_restart_path_for_anything() {
    let (proxy, client, _supervisor, asked) = a_service_that_gave_up();
    let restart_path = codevalanche_desktop_shell::proxy::SERVICE_RESTART_PATH;

    for raw in [
        // What `fetch` and every script-issued request sends.
        format!(
            "GET {restart_path} HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\nAccept: */*\r\n\r\n"
        ),
        // A subresource.
        format!(
            "GET {restart_path} HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\
             Accept: image/avif,image/webp,*/*\r\n\r\n"
        ),
        // A method that cannot be a navigation, however it is dressed.
        format!(
            "POST {restart_path} HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\
             Accept: text/html,*/*;q=0.8\r\nContent-Length: 0\r\n\r\n"
        ),
    ] {
        let refused = client.request(&proxy, &raw);
        assert_eq!(refused.status, 400, "{raw:?}");
        assert_eq!(
            String::from_utf8_lossy(&refused.body),
            "service_restart_requires_navigation",
            "a non-navigation keeps a machine-readable answer"
        );
        assert_eq!(
            refused.header("content-type"),
            Some("text/plain; charset=utf-8")
        );
    }

    assert_eq!(
        asked.load(Ordering::SeqCst),
        0,
        "nothing but a window may start a recovery"
    );
}

/// The path is not a second way to restart a HEALTHY service.
///
/// A window that reaches it while the workspace is up asked for the workspace,
/// not for a report: the supervisor answers `AlreadyRunning` and the window is
/// redirected to the startup URL. Deliberately not a second child.
#[test]
fn the_restart_path_sends_a_healthy_window_back_to_the_workspace() {
    use codevalanche_desktop_shell::sidecar_supervisor::{
        SidecarPhase, SidecarSupervisor, SupervisedChild,
    };

    let port = reserve_loopback_port();
    let adopted = Box::new(StubChild {
        pid: 5_400,
        exit: Arc::new(Mutex::new(None)),
        _stub: StubSidecar::start_on(port, ok_responder),
    }) as Box<dyn SupervisedChild>;
    let launcher: codevalanche_desktop_shell::sidecar_supervisor::SidecarLaunch =
        Arc::new(|_stop: &AtomicBool| Err("sidecar_readiness_failed:http_503".to_owned()));

    let supervisor = Arc::new(SidecarSupervisor::adopt_with_policy(
        adopted,
        launcher,
        fast_supervisor_policy(),
    ));
    assert_eq!(
        supervisor.snapshot().phase,
        SidecarPhase::Healthy,
        "the service is up, which is the whole premise"
    );
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(format!("http://127.0.0.1:{port}"), LAUNCH_TOKEN)
            .supervised_by(supervisor.status()),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            SESSION_SECRET,
        ))),
    )
    .expect("proxy start");
    let client = BrowserClient::new(&proxy);

    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = asked.clone();
    let recovering = supervisor.clone();
    codevalanche_desktop_shell::proxy::register_service_restart(
        proxy.origin(),
        Arc::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
            recovering.request_manual_restart()
        }),
    );

    let answer = client.request(
        &proxy,
        &navigating_to(codevalanche_desktop_shell::proxy::SERVICE_RESTART_PATH),
    );

    assert_eq!(answer.status, 302);
    let startup = format!("{}/studio", proxy.origin());
    assert_eq!(answer.header("location"), Some(startup.as_str()));
    assert_eq!(answer.header("cache-control"), Some("no-store"));
    assert_eq!(
        asked.load(Ordering::SeqCst),
        1,
        "the supervisor is the one that decides there is nothing to recover"
    );
    assert_eq!(
        supervisor.snapshot().phase,
        SidecarPhase::Healthy,
        "a healthy service must not have been restarted"
    );
}

/// N2 release readiness S1 (13 Oct 2026). The stopped page is read in the
/// window's own language, and it names only what is on the reader's screen.
///
/// LANGUAGE. The shell keeps no UI locale of its own; the one it is told on
/// this path is the window engine's `Accept-Language`, so that is what picks
/// the words (the Studio's own languages); any other reads in English.
///
/// THE MENU. On Windows and Linux the `Help ▸ Restart Sidecar` row lives in the
/// workspace's own titlebar, and the navigation that puts this page on screen
/// has just replaced that titlebar, so the page stops naming it there. The
/// macOS menu bar outlives the page, so that build keeps the sentence.
#[test]
fn the_stopped_page_speaks_the_window_language_and_names_only_what_is_on_screen() {
    let (proxy, client, _supervisor, asked) = a_service_that_gave_up();
    let speaking = |language: &str, path: &str| {
        navigating_to(path).replacen(
            "\r\n\r\n",
            &format!("\r\nAccept-Language: {language}\r\n\r\n"),
            1,
        )
    };
    let restart_path = codevalanche_desktop_shell::proxy::SERVICE_RESTART_PATH;

    // The recovery the click starts is asked for first: asking for
    // the stopped page replaces the handle that starts it.
    let restarting = client.request(&proxy, &speaking("ro", restart_path));

    let romanian = stopped_page(
        &proxy,
        &client,
        &speaking("ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7", restart_path),
    );
    assert_eq!(romanian.status, 503);
    let page = String::from_utf8_lossy(&romanian.body).into_owned();
    assert!(page.contains("<html lang=\"ro\">"), "the page must say which language it is in");
    assert!(page.contains("Serviciul de fundal Codevalanche s-a oprit"));
    assert!(page.contains(&format!(
        "href=\"{restart_path}\">Repornește serviciul de fundal</a>"
    )));
    assert!(page.contains("<b>logs/main.log</b>"), "file names stay as they are on disk");
    for english in ["background service stopped", "Use the button below", "Everything that had already finished"] {
        assert!(!page.contains(english), "English left in the Romanian page: {english:?}");
    }
    assert_eq!(
        page.contains("Restart Sidecar"),
        cfg!(target_os = "macos"),
        "the page names the menu row only where the menu is still on screen"
    );
    // The same document in every language: one control, nothing fetched, the
    // policy untouched.
    assert_eq!(page.matches("href=").count(), 1);
    assert!(page.contains("script-src 'none'") && page.contains("form-action 'none'"));
    assert!(!page.contains("src="));

    // A language turned on later is answered in its own words too.
    let dutch = stopped_page(&proxy, &client, &speaking("nl-NL,nl;q=0.9", restart_path));
    let page = String::from_utf8_lossy(&dutch.body).into_owned();
    assert!(page.contains("<html lang=\"nl\">"));
    assert!(page.contains("De achtergrondservice van Codevalanche is gestopt"));
    assert!(!page.contains("background service stopped"), "English left in the Dutch page");

    for (language, why) in [(None, "no header"), (Some("is-IS,is;q=0.9"), "no words for Icelandic")] {
        let raw = language.map_or_else(|| navigating_to(restart_path), |tag| speaking(tag, restart_path));
        let page = String::from_utf8_lossy(&stopped_page(&proxy, &client, &raw).body).into_owned();
        assert!(page.contains("<html lang=\"en\">"), "{why}: English is the fallback");
        assert!(page.contains("background service stopped"), "{why}");
        assert_eq!(page.contains("Restart Sidecar"), cfg!(target_os = "macos"), "{why}");
    }

    assert_eq!(restarting.status, 200);
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    let page = String::from_utf8_lossy(&restarting.body).into_owned();
    assert!(page.contains("<html lang=\"ro\">"));
    assert!(page.contains("Se repornește&hellip;"), "the click is answered in the same language");
    assert!(!page.contains("Folosește butonul de mai jos"), "the line that changed is gone");
}
