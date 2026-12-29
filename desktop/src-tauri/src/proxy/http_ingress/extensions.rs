//! Routes a later lot answers in the shell without editing `proxy/*`. A lot
//! adds one [`Registration`] row to `crate::native_route_extensions` and
//! keeps its adapter there; dispatch consults these routes only after the
//! built-in table, under the same gate, session, fence and blocking bound,
//! and every refusal relays to Node unchanged.
//!
//! A request body reaches a handler only for a method whose
//! [`ExtensionHandler::max_body`] allows one, at most [`BODY_CEILING`] bytes,
//! read after the jar showed a session and while [`BODY_BUDGET`] bytes of all
//! such reads have room. Any request that then relays resumes upstream with
//! the bytes already read sent first (`bodies::ReadPrefix`).
use super::{envelope, refusal, session::AdmittedSession, NativeAnswer};
use crate::proxy::bodies::ReadPrefix;
use bytes::{Bytes, BytesMut};
use http::{
    header::{CONTENT_LENGTH, CONTENT_SECURITY_POLICY, TRANSFER_ENCODING, VARY},
    HeaderMap, HeaderName, HeaderValue, Method, Uri,
};
use http_body_util::BodyExt;
use std::{collections::HashMap, sync::Arc, time::Duration};

/// No route reads more than this; a larger allowance is clamped to it.
pub const BODY_CEILING: usize = 24 * 1024 * 1024;
/// The bytes all routes may hold at once, reserved before reading: a declared
/// length, or the route's whole allowance for a chunked body, held until the
/// handler finishes or a relay hands the bytes upstream. A request that finds
/// no room relays unread. A read may pass its reservation by the one frame
/// that crossed it, which the relay still needs.
pub const BODY_BUDGET: usize = 64 * 1024 * 1024;
/// A body still arriving after this relays with what was read.
pub const BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// One lot's route: built from the sidecar environment when its flag is `1`.
pub struct Registration {
    /// The counter key for its answers.
    pub name: &'static str,
    /// Its own default-off flag, read from the same environment.
    pub flag: &'static str,
    pub build: fn(&HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamCheck {
    /// Same live session and cookie generation. No network or renewal.
    Continuity,
    /// Authorize data or an effect. Only on a blocking worker.
    Authorize,
    /// The authorization is still current at the point of delivery. Local only.
    Ready,
}

pub type StreamSession = Arc<dyn Fn(StreamCheck) -> bool + Send + Sync>;

/// Out-of-band producer state. A payload can never be mistaken for a pulse.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum StreamProgress {
    Quiet,
    Authorizing,
    KeepAlive,
}

/// Keep the *admitting* session beside the body even after its producer ends.
#[derive(Clone)]
pub struct StreamDelivery {
    pub current: StreamSession,
    pub revoked: fn() -> Vec<u8>,
    pub progress: tokio::sync::watch::Sender<StreamProgress>,
}

impl StreamDelivery {
    pub fn check(&self, check: StreamCheck) -> bool {
        use crate::fn7_auth::custody::traffic::{self, Reason};
        let reason = match check {
            StreamCheck::Continuity => Reason::StreamWait,
            StreamCheck::Authorize | StreamCheck::Ready => Reason::StreamData,
        };
        traffic::during(reason, || (self.current)(check))
    }

    // The session watcher normally resolves a first refusal before the next
    // attempt. Also allow a retry here after sleep or a missed wake-up.
    pub const RETRY: Duration =
        Duration::from_millis(crate::fn7_auth::custody::RECHECK_WINDOW_MS as u64);
}

pub trait ExtensionHandler: Send + Sync {
    /// Each method this route answers, with the action Node wraps it in.
    fn methods(&self) -> &'static [(&'static str, &'static str)];
    /// Whether `path`, the raw request path, is this route's.
    fn matches(&self, path: &str) -> bool;
    /// The most body bytes this route reads for `method`; `0`, the default,
    /// relays every request that carries a body.
    fn max_body(&self, _method: &Method, _action: &'static str) -> usize {
        0
    }
    /// [`ExtensionHandler::max_body`] for the request path, for a handler that
    /// owns several paths with different bounds. Dispatch consults this one.
    fn max_body_at(&self, _path: &str, method: &Method, action: &'static str) -> usize {
        self.max_body(method, action)
    }
    /// What `method` needs before the handler runs. [`Admission::Session`],
    /// the default, admits it through the jar's session as every built-in
    /// route does.
    fn admission(&self, _method: &Method, _action: &'static str) -> Admission {
        Admission::Session
    }
    /// Whether `method` signs the jar's session out or replaces it (logout,
    /// a session grant, a revocation). The request then holds a revocation
    /// fence from before its session is read until its answer was handled,
    /// as a sign-out relayed to Node does, and the handler is admitted with
    /// the value the jar held before that fence. Its answer must carry the
    /// session deletion, or the new session, as a `set-cookie` the shell
    /// takes into the jar; without either the old value stays fenced, so no
    /// native route admits it again. Writing the revocation record stays
    /// the handler's: the shell never writes one.
    fn revokes_session(&self, _method: &Method, _action: &'static str) -> bool {
        false
    }
    /// The answer, or the reason Node answers instead. Runs on a blocking
    /// thread with an admitted session; a safe method's answer is dropped and
    /// relayed if the session moved while it ran.
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str>;
    /// The answer to a method whose admission is [`Admission::PreSession`];
    /// by default every such request relays.
    fn serve_pre_session(
        &self,
        _request: &PreSessionRequest<'_>,
    ) -> Result<ExtensionResponse, &'static str> {
        Err("extension_pre_session")
    }
    /// A route whose answer is produced while it is sent (an event stream):
    /// `None`, the default, leaves the request to [`ExtensionHandler::serve`].
    /// Admitted and re-checked exactly as `serve`; the head is the returned
    /// response (its body ignored) and the body is the stream's frames.
    fn serve_stream(
        &self,
        _request: &ExtensionRequest<'_>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        None
    }
    /// Streaming handlers may retain a verifier for the session which admitted
    /// their request (`Some` when the shell serves it). Ordinary routes never
    /// construct or retain one.
    fn serve_stream_live(
        &self,
        request: &ExtensionRequest<'_>,
        _session: Option<&dyn Fn() -> StreamSession>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        self.serve_stream(request)
    }
}

/// One read of a streamed answer body.
pub enum StreamFrame {
    Data(Vec<u8>),
    /// Nothing within the wait; the stream is still open.
    Pending,
    End,
}
/// The producer of a streamed answer body. The shell polls it from its own
/// thread while the client reads; dropping it detaches the producer (the
/// client went away), which never stops productive work behind it.
pub trait ExtensionStream: Send {
    fn next_frame(&mut self, wait: std::time::Duration) -> StreamFrame;
    fn delivery(&self) -> Option<StreamDelivery> {
        None
    }
}

/// What a request must show before its handler runs or its body is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Admission {
    /// An admitted session from the jar, unfenced.
    Session,
    /// No session: sign-in, its callback and grant, or a stop or terminal
    /// call that carries its own proof. The request already passed the
    /// proxy's client authorization and the desktop guard; a method with
    /// effects must also come from the proxy's own page ([`same_page`]).
    /// The handler checks the route's own factors (CSRF state, launch
    /// token, allowlist) as Node does and never sees the jar's value.
    PreSession,
}

pub struct PreSessionRequest<'a> {
    pub method: &'a Method,
    pub uri: &'a Uri,
    pub headers: &'a HeaderMap,
    pub action: &'static str,
    /// The whole request body; empty when none was sent.
    pub body: &'a [u8],
}

/// Whether a pre-session request may be answered here: a method without
/// effects always, any other only from the proxy's own page, by its
/// `origin` or by a fetch the browser marked same-origin. Anything else
/// relays, and Node judges it as today.
pub fn same_page(method: &Method, headers: &HeaderMap, proxy_origin: &str) -> bool {
    if safe(method) {
        return true;
    }
    let single = |name: &str| {
        let mut values = headers.get_all(name).iter();
        match (values.next(), values.next()) {
            (Some(value), None) => Some(value.to_str().ok()),
            (None, _) => None,
            _ => Some(None),
        }
    };
    let origin = single("origin");
    let site = single("sec-fetch-site");
    if matches!(origin, Some(None)) || matches!(site, Some(None)) {
        return false;
    }
    let origin_ok = origin.flatten().map(|value| value == proxy_origin);
    let site_ok = site
        .flatten()
        .map(|value| value.eq_ignore_ascii_case("same-origin"));
    match (origin_ok, site_ok) {
        (Some(false), _) | (_, Some(false)) => false,
        (None, None) => false,
        _ => true,
    }
}

pub struct ExtensionRequest<'a> {
    pub method: &'a Method,
    pub uri: &'a Uri,
    pub headers: &'a HeaderMap,
    pub action: &'static str,
    pub session: &'a AdmittedSession,
    /// The whole request body; empty when none was sent.
    pub body: &'a [u8],
}

pub struct ExtensionResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl ExtensionResponse {
    /// What a route that acted answers when its own answer cannot be sent.
    pub fn internal_error() -> Self {
        Self {
            status: 500,
            headers: vec![("content-type".into(), "application/json".into())],
            body: br#"{"ok":false,"error":"extension_answer_invalid"}"#.to_vec(),
        }
    }
}

pub struct ExtensionRoute {
    pub name: &'static str,
    pub handler: Arc<dyn ExtensionHandler>,
}

#[derive(Default)]
pub struct ExtensionTable {
    pub routes: Vec<ExtensionRoute>,
}
impl ExtensionTable {
    pub fn from_values(registered: &[Registration], environment: &HashMap<&str, &str>) -> Self {
        let routes = registered
            .iter()
            .filter(|row| super::enabled(environment.get(row.flag).copied()))
            .filter_map(|row| {
                (row.build)(environment).map(|handler| ExtensionRoute {
                    name: row.name,
                    handler,
                })
            })
            .collect();
        Self { routes }
    }

    /// The first route whose path matches, in registration order.
    pub fn route_for(&self, path: &str) -> Option<&ExtensionRoute> {
        self.routes.iter().find(|route| route.handler.matches(path))
    }
}

/// Why this request relays before any session or blocking slot is touched,
/// or the action its method is wrapped in.
pub fn admissible(route: &ExtensionRoute, method: &Method) -> Result<&'static str, &'static str> {
    route
        .handler
        .methods()
        .iter()
        .find_map(|(name, action)| (*name == method.as_str()).then_some(*action))
        .ok_or("extension_method")
}

/// The bytes to reserve and read for this request's body, `None` without
/// one, or why it relays unread. `max_request_bytes` is the proxy's own
/// bound: a body over it is never answered natively.
pub fn body_allowance(
    route: &ExtensionRoute,
    path: &str,
    method: &Method,
    action: &'static str,
    headers: &HeaderMap,
    max_request_bytes: u64,
) -> Result<Option<usize>, &'static str> {
    let chunked = headers.contains_key(TRANSFER_ENCODING);
    let mut lengths = headers.get_all(CONTENT_LENGTH).iter().map(|value| {
        value
            .to_str()
            .ok()
            .and_then(|text| text.trim().parse::<u64>().ok())
    });
    let declared = match (lengths.next(), chunked) {
        (None, false) => return Ok(None),
        (None, true) => None,
        (Some(Some(first)), false) if lengths.all(|next| next == Some(first)) => Some(first),
        _ => return Err("extension_body"),
    };
    if declared == Some(0) {
        return Ok(None);
    }
    let limit = route
        .handler
        .max_body_at(path, method, action)
        .min(BODY_CEILING)
        .min(usize::try_from(max_request_bytes).unwrap_or(usize::MAX));
    if limit == 0 {
        return Err("extension_body");
    }
    match declared {
        Some(length) if length > limit as u64 => Err("extension_body_large"),
        Some(length) => Ok(Some(length as usize)),
        None => Ok(Some(limit)),
    }
}

pub enum BodyRead {
    Complete(Bytes),
    /// What was read before the reason it stopped, for the relay to resume.
    Declined(ReadPrefix, &'static str),
}

/// Reads the whole body, at most `limit` bytes, within [`BODY_READ_TIMEOUT`].
pub async fn read_body<B>(body: &mut B, limit: usize) -> BodyRead
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    read_body_within(body, limit, BODY_READ_TIMEOUT).await
}

async fn read_body_within<B>(body: &mut B, limit: usize, timeout: Duration) -> BodyRead
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    let deadline = tokio::time::Instant::now() + timeout;
    let mut data = BytesMut::new();
    let declined = |data: BytesMut, trailers, error, reason| {
        BodyRead::Declined(
            ReadPrefix {
                data: data.freeze(),
                trailers,
                error,
                reservation: None,
            },
            reason,
        )
    };
    loop {
        let frame = match tokio::time::timeout_at(deadline, body.frame()).await {
            Err(_) => return declined(data, None, None, "extension_body_slow"),
            Ok(None) => return BodyRead::Complete(data.freeze()),
            Ok(Some(Err(error))) => {
                return declined(data, None, Some(error.to_string()), "extension_body_failed")
            }
            Ok(Some(Ok(frame))) => frame,
        };
        match frame.into_data() {
            Ok(chunk) => {
                data.extend_from_slice(&chunk);
                if data.len() > limit {
                    return declined(data, None, None, "extension_body_large");
                }
            }
            Err(frame) => {
                if let Ok(trailers) = frame.into_trailers() {
                    return declined(data, Some(trailers), None, "extension_body_trailers");
                }
            }
        }
    }
}

/// Whether the shell may drop a finished answer and relay instead: only a
/// method without side effects.
pub fn safe(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

/// The handler's headers, then the request id, API policy and `vary` Node's
/// `proxy()` adds, as [`envelope::finish`] does for the built-in routes.
pub fn finish(
    request_headers: &HeaderMap,
    response: ExtensionResponse,
) -> Result<NativeAnswer, &'static str> {
    if !(200..=599).contains(&response.status) {
        return Err("extension_status");
    }
    let mut headers = HeaderMap::new();
    for (name, value) in response.headers {
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "extension_header")?;
        let value = HeaderValue::from_str(&value).map_err(|_| "extension_header")?;
        headers.append(name, value);
    }
    // A handler that already named the request in its body (Node's
    // `resolveRequestId`, minted when none came in) keeps that id on the
    // answer, as Node's route and its `proxy()` agree on one; the incoming
    // id rule applies to it.
    let named = headers
        .get("x-request-id")
        .filter(|id| refusal::request_id(&HeaderMap::from_iter([(HeaderName::from_static("x-request-id"), (*id).clone())])).as_bytes() == id.as_bytes())
        .cloned();
    headers.insert(
        "x-request-id",
        named.unwrap_or_else(|| HeaderValue::from_str(&refusal::request_id(request_headers)).expect("valid request id")),
    );
    if !headers.contains_key(CONTENT_SECURITY_POLICY) {
        headers.insert(
            CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(refusal::api_policy()),
        );
    }
    headers.insert(VARY, HeaderValue::from_static(envelope::VARY));
    Ok(NativeAnswer {
        status: response.status,
        headers,
        body: response.body,
        credentialed: true,
        stream: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Echo;
    impl ExtensionHandler for Echo {
        fn methods(&self) -> &'static [(&'static str, &'static str)] {
            &[
                ("GET", "workspace.read"),
                ("DELETE", "workspace.delete"),
                ("POST", "workspace.write"),
            ]
        }
        fn matches(&self, path: &str) -> bool {
            path == "/api/codevalanche/echo"
        }
        fn max_body(&self, method: &Method, _: &'static str) -> usize {
            if *method == Method::POST {
                8
            } else {
                0
            }
        }
        fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
            Err("unused")
        }
    }

    /// One handler, two paths, two bounds.
    struct TwoPaths;
    impl ExtensionHandler for TwoPaths {
        fn methods(&self) -> &'static [(&'static str, &'static str)] {
            &[("POST", "workspace.write")]
        }
        fn matches(&self, path: &str) -> bool {
            path == "/api/codevalanche/small" || path == "/api/codevalanche/large"
        }
        fn max_body(&self, _: &Method, _: &'static str) -> usize {
            8
        }
        fn max_body_at(&self, path: &str, _: &Method, _: &'static str) -> usize {
            if path == "/api/codevalanche/large" { 1 << 20 } else { 8 }
        }
        fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
            Err("unused")
        }
    }

    #[test]
    fn a_handler_may_bound_each_of_its_paths_on_its_own() {
        let table = ExtensionTable {
            routes: vec![ExtensionRoute { name: "two", handler: Arc::new(TwoPaths) }],
        };
        let route = &table.routes[0];
        let allow = |path: &str, length: &'static str| {
            let action = admissible(route, &Method::POST).unwrap();
            body_allowance(route, path, &Method::POST, action, &headers(&[("content-length", length)]), 1 << 30)
        };
        assert_eq!(allow("/api/codevalanche/small", "8"), Ok(Some(8)));
        assert_eq!(allow("/api/codevalanche/small", "9"), Err("extension_body_large"));
        assert_eq!(allow("/api/codevalanche/large", "9"), Ok(Some(9)));
        assert_eq!(allow("/api/codevalanche/large", "1048577"), Err("extension_body_large"));
    }

    const ROWS: &[Registration] = &[Registration {
        name: "echo",
        flag: "CODEVALANCHE_TEST_ECHO",
        build: |_| Some(Arc::new(Echo)),
    }];

    #[test]
    fn a_row_is_served_only_under_its_own_flag() {
        let off = ExtensionTable::from_values(ROWS, &HashMap::new());
        assert!(off.route_for("/api/codevalanche/echo").is_none());
        let on =
            ExtensionTable::from_values(ROWS, &HashMap::from([("CODEVALANCHE_TEST_ECHO", "1")]));
        assert_eq!(
            on.route_for("/api/codevalanche/echo")
                .map(|route| route.name),
            Some("echo")
        );
        assert!(on.route_for("/api/codevalanche/echo/").is_none());
    }

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_static(value));
        }
        map
    }

    #[test]
    fn undeclared_methods_relay() {
        let table =
            ExtensionTable::from_values(ROWS, &HashMap::from([("CODEVALANCHE_TEST_ECHO", "1")]));
        let route = table.route_for("/api/codevalanche/echo").unwrap();
        assert_eq!(admissible(route, &Method::GET), Ok("workspace.read"));
        assert_eq!(admissible(route, &Method::DELETE), Ok("workspace.delete"));
        assert_eq!(admissible(route, &Method::PUT), Err("extension_method"));
    }

    #[test]
    fn a_body_is_read_only_within_the_route_allowance() {
        let table =
            ExtensionTable::from_values(ROWS, &HashMap::from([("CODEVALANCHE_TEST_ECHO", "1")]));
        let route = table.route_for("/api/codevalanche/echo").unwrap();
        let allow = |method: Method, pairs: &[(&'static str, &'static str)], max: u64| {
            let action = admissible(route, &method).unwrap();
            body_allowance(route, "/api/codevalanche/echo", &method, action, &headers(pairs), max)
        };
        let chunked = ("transfer-encoding", "chunked");
        let big = 1 << 30;
        assert_eq!(allow(Method::GET, &[], big), Ok(None));
        assert_eq!(
            allow(Method::GET, &[("content-length", "0")], big),
            Ok(None)
        );
        // A route that reads no body relays every request that has one.
        assert_eq!(
            allow(Method::DELETE, &[("content-length", "2")], big),
            Err("extension_body")
        );
        assert_eq!(allow(Method::GET, &[chunked], big), Err("extension_body"));
        assert_eq!(
            allow(Method::POST, &[("content-length", "8")], big),
            Ok(Some(8))
        );
        assert_eq!(
            allow(Method::POST, &[("content-length", "9")], big),
            Err("extension_body_large")
        );
        assert_eq!(allow(Method::POST, &[chunked], big), Ok(Some(8)));
        // The proxy's own bound is never exceeded natively.
        assert_eq!(allow(Method::POST, &[chunked], 4), Ok(Some(4)));
        assert_eq!(
            allow(Method::POST, &[("content-length", "5")], 4),
            Err("extension_body_large")
        );
        // Framing Node or hyper must judge relays unread.
        assert_eq!(
            allow(Method::POST, &[("content-length", "2"), chunked], big),
            Err("extension_body")
        );
        assert_eq!(
            allow(
                Method::POST,
                &[("content-length", "2"), ("content-length", "3")],
                big
            ),
            Err("extension_body")
        );
        assert_eq!(
            allow(Method::POST, &[("content-length", "two")], big),
            Err("extension_body")
        );
    }

    /// Frames handed back in order, then trailers or an error if given.
    struct Frames(std::collections::VecDeque<Result<hyper::body::Frame<Bytes>, String>>);
    impl hyper::body::Body for Frames {
        type Data = Bytes;
        type Error = String;
        fn poll_frame(
            mut self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Result<hyper::body::Frame<Bytes>, String>>> {
            std::task::Poll::Ready(self.0.pop_front())
        }
    }
    fn frames(chunks: &[&'static [u8]]) -> Frames {
        Frames(
            chunks
                .iter()
                .map(|chunk| Ok(hyper::body::Frame::data(Bytes::from_static(chunk))))
                .collect(),
        )
    }

    #[tokio::test]
    async fn a_read_keeps_every_byte_for_the_relay_when_it_stops() {
        let BodyRead::Complete(all) = read_body(&mut frames(&[b"ab", b"cd"]), 4).await else {
            panic!("a body within the bound is read whole")
        };
        assert_eq!(&all[..], b"abcd");
        let BodyRead::Declined(prefix, reason) =
            read_body(&mut frames(&[b"ab", b"cde", b"f"]), 4).await
        else {
            panic!("a body over the bound stops")
        };
        assert_eq!(
            (&prefix.data[..], reason),
            (&b"abcde"[..], "extension_body_large")
        );
        let mut failing = frames(&[b"ab"]);
        failing.0.push_back(Err("reset".into()));
        let BodyRead::Declined(prefix, reason) = read_body(&mut failing, 4).await else {
            panic!("a failed read stops")
        };
        assert_eq!(
            (&prefix.data[..], prefix.error.as_deref(), reason),
            (&b"ab"[..], Some("reset"), "extension_body_failed")
        );
        let mut trailed = frames(&[b"ab"]);
        trailed
            .0
            .push_back(Ok(hyper::body::Frame::trailers(headers(&[("x-sum", "1")]))));
        let BodyRead::Declined(prefix, reason) = read_body(&mut trailed, 4).await else {
            panic!("trailers stop the read")
        };
        assert_eq!(prefix.trailers.unwrap()["x-sum"], "1");
        assert_eq!(reason, "extension_body_trailers");
    }

    #[test]
    fn the_envelope_keeps_a_route_policy_and_adds_the_proxy_headers() {
        let answer = finish(
            &HeaderMap::new(),
            ExtensionResponse {
                status: 200,
                headers: vec![
                    ("content-type".into(), "application/json".into()),
                    (
                        "content-security-policy".into(),
                        "default-src 'none'".into(),
                    ),
                ],
                body: b"{}".to_vec(),
            },
        )
        .unwrap();
        assert_eq!(
            answer.headers[CONTENT_SECURITY_POLICY],
            "default-src 'none'"
        );
        assert_eq!(answer.headers[VARY], envelope::VARY);
        assert!(answer.headers.contains_key("x-request-id"));
        assert!(answer.credentialed);
    }

    /// Never yields a frame after the ones it was given.
    struct Stalled(Option<Bytes>);
    impl hyper::body::Body for Stalled {
        type Data = Bytes;
        type Error = String;
        fn poll_frame(
            mut self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Result<hyper::body::Frame<Bytes>, String>>> {
            match self.0.take() {
                Some(data) => std::task::Poll::Ready(Some(Ok(hyper::body::Frame::data(data)))),
                None => std::task::Poll::Pending,
            }
        }
    }

    #[tokio::test]
    async fn a_body_still_arriving_at_the_deadline_relays_with_what_was_read() {
        let mut slow = Stalled(Some(Bytes::from_static(b"ab")));
        let BodyRead::Declined(prefix, reason) =
            read_body_within(&mut slow, 8, Duration::from_millis(20)).await
        else {
            panic!("a stalled body stops at the deadline")
        };
        assert_eq!(
            (&prefix.data[..], reason),
            (&b"ab"[..], "extension_body_slow")
        );
    }

    #[test]
    fn a_handler_named_request_id_is_kept_only_when_well_formed() {
        let answer = |id: &str| {
            finish(
                &HeaderMap::new(),
                ExtensionResponse { status: 200, headers: vec![("x-request-id".into(), id.into())], body: vec![] },
            )
            .unwrap()
            .headers["x-request-id"]
            .to_str()
            .unwrap()
            .to_owned()
        };
        assert_eq!(answer("req_0123456789ab"), "req_0123456789ab");
        let refused = answer("not valid!");
        assert!(refused.starts_with("req_") && refused != "not valid!");
        let incoming = finish(
            &headers(&[("x-request-id", "abc")]),
            ExtensionResponse { status: 200, headers: vec![], body: vec![] },
        )
        .unwrap();
        assert_eq!(incoming.headers["x-request-id"], "abc");
    }

    #[test]
    fn a_status_outside_the_answerable_range_is_not_framed() {
        for status in [101, 199, 600, 999] {
            let response = ExtensionResponse {
                status,
                headers: vec![],
                body: vec![],
            };
            assert_eq!(
                finish(&HeaderMap::new(), response).err(),
                Some("extension_status")
            );
        }
    }
}
