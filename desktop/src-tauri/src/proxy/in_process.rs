//! The shell's native routes, called in process (owner, 17 Dec 2026: the
//! phone bridge in Rust).
//!
//! The Node bridge reached `/api/codevalanche-desktop/*` over loopback HTTP
//! through this proxy, with the private host capability header
//! (`nativeProxy.mjs`). The Rust bridge lives in this process, so it calls
//! the same admission and native dispatch [`handle`](super::handle) runs for
//! that request, without a socket: the same effective headers
//! (`build_native_headers`, so the current desktop session is injected exactly
//! as before), the same mutation pin, the same request permit, the same
//! message-contract generation on the message routes. Nothing here accepts a
//! credential from the caller: it is the local owner's own process.
use super::{forwarding, http_ingress, policy, ProxyContext, HOST_CAPABILITY_HEADER};
use bytes::Bytes;
use http::header::{ACCEPT, CONTENT_LENGTH, CONTENT_TYPE, HOST};
use http::{Method, Request};
use http_body_util::Full;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// A local provenance marker for the one shared read. A window, phone or
/// network request cannot select the owner-approved browser catalog.
pub(crate) const WEB_CATALOG: &str = "x-codevalanche-native-web-catalog";

/// One native call.
#[derive(Clone, Debug)]
pub(crate) struct NativeCall {
    pub method: Method,
    /// Path and query, e.g. `/api/codevalanche-desktop/agent/runs`.
    pub path: String,
    pub body: Option<Bytes>,
    /// `/agent/runs...` and `/agent/admissions/receipt` carry the message
    /// contract generation, as `nativeProxy.mjs` sent it.
    pub message_route: bool,
    pub browser_catalog: bool,
    /// The bridge's command id and its sender scope, set after the native
    /// headers are built (nothing else is accepted here).
    pub command: Option<(String, String)>,
}

/// What a native route answered.
#[derive(Clone, Debug)]
pub(crate) struct NativeReply {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Bytes,
    /// Answered from the engine's command receipt, not run again.
    pub command_replayed: bool,
}

type Entry = (Weak<ProxyContext>, tokio::runtime::Handle);

static PROXIES: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();

fn proxies() -> std::sync::MutexGuard<'static, HashMap<String, Entry>> {
    PROXIES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A running proxy makes its native routes callable for its origin.
pub(super) fn register(origin: &str, context: &Arc<ProxyContext>, runtime: tokio::runtime::Handle) {
    proxies().insert(origin.to_owned(), (Arc::downgrade(context), runtime));
}

/// The proxy for `origin` is gone (only if it is the one registered).
pub(super) fn unregister(origin: &str, context: &Weak<ProxyContext>) {
    let mut proxies = proxies();
    if proxies.get(origin).is_some_and(|(current, _)| current.ptr_eq(context)) {
        proxies.remove(origin);
    }
}

/// Whether a proxy serves `origin` in this process.
pub(crate) fn available(origin: &str) -> bool {
    proxies().get(origin).is_some_and(|(context, _)| context.strong_count() > 0)
}

fn json_reply(status: u16, error: &str) -> NativeReply {
    NativeReply {
        status,
        content_type: Some("application/json".into()),
        body: Bytes::from(serde_json::json!({ "ok": false, "error": error }).to_string()),
        command_replayed: false,
    }
}

/// Call the native route on the proxy serving `origin`, on that proxy's own
/// runtime. `Err` is a transport failure ("upstream unreachable"); a route's
/// own refusal is an `Ok` answer with its status.
pub(crate) async fn call(origin: &str, call: NativeCall) -> Result<NativeReply, &'static str> {
    let (context, runtime) = {
        let proxies = proxies();
        let (context, runtime) = proxies.get(origin).ok_or("native_proxy_unavailable")?;
        (context.upgrade().ok_or("native_proxy_unavailable")?, runtime.clone())
    };
    runtime
        .spawn(serve(context, call))
        .await
        .map_err(|_| "native_proxy_unavailable")?
}

async fn serve(context: Arc<ProxyContext>, call: NativeCall) -> Result<NativeReply, &'static str> {
    let Some(ingress) = context.http_ingress.clone() else {
        return Ok(json_reply(404, "native_route_not_found"));
    };
    let authority = context
        .proxy_origin
        .strip_prefix("http://")
        .unwrap_or(&context.proxy_origin)
        .to_owned();
    let body = call.body.clone().unwrap_or_default();
    let mut builder = Request::builder()
        .method(call.method.clone())
        .uri(&call.path)
        .header(HOST, authority)
        .header(ACCEPT, "application/json")
        // What the Node bridge presented; the native headers are built from it
        // exactly as for that request (it never reaches a route).
        .header(HOST_CAPABILITY_HEADER, &context.host_capability);
    if call.body.is_some() {
        builder = builder
            .header(CONTENT_TYPE, "application/json")
            .header(CONTENT_LENGTH, body.len());
    }
    if call.message_route {
        if let Some(marker) = context
            .static_studio
            .as_ref()
            .and_then(|studio| studio.message_contract_marker())
        {
            builder = builder.header(codevalanche_static_pages::MESSAGE_CONTRACT_HEADER, marker);
        }
    }
    let mut request = builder
        .body(Full::new(body))
        .map_err(|_| "native_request_invalid")?;
    if !matches!(call.method, Method::GET | Method::HEAD | Method::OPTIONS) {
        let epoch = context
            .jar
            .current_bound(super::cookies::now_ms())
            .map(|(_, epoch)| epoch.mutation_id());
        request
            .extensions_mut()
            .insert(http_ingress::native::MutationAdmission(epoch));
    }
    let _permit = context
        .concurrency
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| "proxy_stopping")?;
    let path = request.uri().path().to_owned();
    let mut effective = forwarding::build_native_headers(
        request.headers(),
        &context,
        request.method(),
        &path,
        policy::should_inject_launch_token(&path),
    );
    if call.browser_catalog && call.method == Method::GET && call.path == crate::native_route_extensions::agents::COMPANION {
        effective.insert(WEB_CATALOG, http::HeaderValue::from_static("1"));
    }
    if let Some((id, scope)) = call.command.as_ref().filter(|_| call.method == Method::POST) {
        if let (Ok(id), Ok(scope)) = (http::HeaderValue::from_str(id), http::HeaderValue::from_str(scope)) {
            effective.insert(forwarding::COMMAND_ID_HEADER, id);
            effective.insert(forwarding::COMMAND_SCOPE_HEADER, scope);
        }
    }
    let Some(answer) = http_ingress::native::answer(&ingress, &context, &mut request, &effective).await else {
        return Ok(json_reply(404, "native_route_not_found"));
    };
    if answer.stream.is_some() {
        // No phone route reads a native stream: the bridge polls.
        return Err("native_stream_unsupported");
    }
    let content_type = answer
        .headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let command_replayed = answer
        .headers
        .get(forwarding::COMMAND_REPLAYED_HEADER)
        .is_some_and(|value| value.as_bytes() == b"1");
    Ok(NativeReply {
        status: answer.status,
        content_type,
        body: Bytes::from(answer.body),
        command_replayed,
    })
}
