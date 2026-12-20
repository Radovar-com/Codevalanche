//! The seam between the socket and the routes: one request in, one response out.
//!
//! Port of the `safeHandleRequest` contract in `desktop/bridge/server.mjs`: the
//! SAME handler sits behind either protocol (TLS changes what the socket speaks,
//! never what the routes allow), and a handler that fails answers
//! `500 {"ok":false,"error":"internal_error"}` instead of tearing the
//! connection down silently.

use std::convert::Infallible;
use std::error::Error as StdError;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::header::{HeaderValue, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::{Request, Response, StatusCode};
use serde_json::Value;

/// Any error a body can carry.
pub type BoxError = Box<dyn StdError + Send + Sync + 'static>;

/// The request body a handler reads. Boxed so a request can come from the
/// socket (hyper's `Incoming`), from the relay tunnel, or from a test.
pub type RequestBody = BoxBody<Bytes, BoxError>;

/// The response body a handler returns. Boxed so long polls and streams fit.
pub type ResponseBody = BoxBody<Bytes, BoxError>;

/// What a handler receives.
pub type BridgeRequest = Request<RequestBody>;

/// What a handler answers.
pub type BridgeResponse = Response<ResponseBody>;

/// A boxed, sendable future. `'static` so the listener can run each request on
/// its own task and turn a panic into a 500 rather than a dead connection.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// Who is on the other end of the socket, attached to every request as an
/// extension (`request.extensions().get::<ConnectionInfo>()`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConnectionInfo {
    /// The peer address as the socket reports it.
    pub remote: SocketAddr,
    /// The address this listener accepted on.
    pub local: SocketAddr,
    /// Whether the socket speaks TLS (the per-install certificate).
    pub tls: bool,
}

/// The routes. Part (c) implements this; the listener only transports.
///
/// Implementations clone what they need into the returned future: it must be
/// `'static` so each request runs on its own task.
pub trait BridgeHandler: Send + Sync + 'static {
    fn handle(&self, request: BridgeRequest) -> BoxFuture<BridgeResponse>;
}

/// Any `Fn(BridgeRequest) -> future` is a handler (tests, small adapters).
impl<F, Fut> BridgeHandler for F
where
    F: Fn(BridgeRequest) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = BridgeResponse> + Send + 'static,
{
    fn handle(&self, request: BridgeRequest) -> BoxFuture<BridgeResponse> {
        Box::pin(self(request))
    }
}

/// A complete body from bytes.
pub fn full_body(bytes: impl Into<Bytes>) -> ResponseBody {
    Full::new(bytes.into())
        .map_err(|never: Infallible| match never {})
        .boxed()
}

/// `sendJson` in server.mjs: the status, the JSON, its exact length, and
/// `Cache-Control: no-store` (nothing a phone receives may sit in a cache).
pub fn json_response(status: StatusCode, payload: &Value) -> BridgeResponse {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let length = body.len();
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(CONTENT_LENGTH, HeaderValue::from(length));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// The answer to a handler that panicked or failed outside its own error path.
pub fn internal_error_response() -> BridgeResponse {
    json_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        &serde_json::json!({ "ok": false, "error": "internal_error" }),
    )
}

/// `GET /health`, answered by the listener itself before the routes see the
/// request (server.mjs `route.id === "health"`).
///
/// It is the phone's "am I home?" probe: the app uses the LAN only if this
/// answers over the pinned TLS socket within 1.5 s, else it goes through the
/// relay. So it stays unsigned and cheap: no signature, no engine round trip,
/// no registry write, one in-memory read. It names neither the desktop nor its
/// phones (SEC-08): exactly the five fields the Node bridge returns.
pub fn health_response(pairing_open: bool) -> BridgeResponse {
    json_response(
        StatusCode::OK,
        &serde_json::json!({
            "ok": true,
            "service": "codevalanche-bridge",
            // Kept for shipped phones that read them: a paired phone may write.
            "readOnly": false,
            "writes": true,
            // Every shipped phone gates QR pairing on it.
            "pairingOpen": pairing_open,
        }),
    )
}

fn is_health_probe(request: &BridgeRequest) -> bool {
    request.method() == hyper::Method::GET && request.uri().path() == "/health"
}

/// Wraps the routes with the `/health` fast path.
pub struct WithHealth<H: ?Sized> {
    pairing_open: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    routes: std::sync::Arc<H>,
}

impl<H: ?Sized> WithHealth<H> {
    pub fn new(
        pairing_open: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
        routes: std::sync::Arc<H>,
    ) -> Self {
        Self {
            pairing_open,
            routes,
        }
    }
}

impl<H: BridgeHandler + ?Sized> BridgeHandler for WithHealth<H> {
    fn handle(&self, request: BridgeRequest) -> BoxFuture<BridgeResponse> {
        if is_health_probe(&request) {
            let response = health_response((self.pairing_open)());
            return Box::pin(async move { response });
        }
        self.routes.handle(request)
    }
}
