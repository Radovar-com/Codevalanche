//! Header shaping across the proxy boundary: what the sidecar receives from a
//! browser request, and what the browser receives from a sidecar response.

use http::header::{
    HeaderMap, HeaderName, HeaderValue, CACHE_CONTROL, CONNECTION, COOKIE, HOST, LOCATION,
    ORIGIN, REFERER, SET_COOKIE, UPGRADE,
};
use http::Response;
use hyper::body::Incoming;

use super::bodies::{self, empty_body, stream_body, ProxyBody};
use super::{cookies, policy, ProxyContext, CLIENT_BOOTSTRAP_QUERY};

/// Native handlers receive the shell's current session, never a session cookie
/// supplied by the caller. Keep supplied browser provenance truthful, including
/// the Host against which the desktop gate checks Origin. Only the private
/// queue wake may preserve an internal caller's absent Origin.
/// The engine's command receipt headers (`codevalanche-agent-runtime`
/// `http/runs/command_receipts.rs`).
pub(crate) const COMMAND_ID_HEADER: &str = "x-codevalanche-command-id";
pub(crate) const COMMAND_SCOPE_HEADER: &str = "x-codevalanche-command-scope";
pub(crate) const COMMAND_REPLAYED_HEADER: &str = "x-codevalanche-command-replayed";

pub(super) fn build_native_headers(
    incoming: &HeaderMap,
    context: &ProxyContext,
    method: &http::Method,
    path: &str,
    inject_token: bool,
) -> HeaderMap {
    fn preserve(incoming: &HeaderMap, native: &mut HeaderMap, name: HeaderName) {
        native.remove(&name);
        for value in incoming.get_all(&name).iter() {
            native.append(name.clone(), value.clone());
        }
    }
    let cookie = context.jar.current(cookies::now_ms());
    let mut native = build_upstream_headers(incoming, context, inject_token, cookie.as_deref(), None);
    native.remove(super::in_process::WEB_CATALOG);
    preserve(incoming, &mut native, HOST);
    // Re-author just a passive display hint after stripping the caller's
    // private headers. It grants no access and never goes to the sidecar.
    if method == http::Method::GET && path == "/api/codevalanche-desktop/providers/inventory"
        && super::is_background_demand(method, incoming)
        && incoming.get_all(super::BACKGROUND_DEMAND_HEADER).iter().count() == 1
        && !policy::connection_option_header_names(incoming).contains(&HeaderName::from_static(super::BACKGROUND_DEMAND_HEADER))
    {
        native.insert(super::BACKGROUND_DEMAND_HEADER, HeaderValue::from_static("background"));
    }
    // The authenticated client supplies this end-to-end marker to native ingress.
    let contract_header = HeaderName::from_static(codevalanche_static_pages::MESSAGE_CONTRACT_HEADER);
    if incoming.contains_key(&contract_header)
        && !policy::connection_option_header_names(incoming).contains(&contract_header)
    {
        preserve(incoming, &mut native, contract_header);
    }
    // One command id per user action (17 Dec 2026): the window's own Stop,
    // approval and answer ids reach the engine's receipts. Only one value,
    // never a scope (the window's commands are scoped "desktop" by the engine).
    let command_header = HeaderName::from_static(COMMAND_ID_HEADER);
    if method == http::Method::POST
        && incoming.get_all(&command_header).iter().count() == 1
        && !policy::connection_option_header_names(incoming).contains(&command_header)
    {
        preserve(incoming, &mut native, command_header);
    }
    if incoming.contains_key(ORIGIN) {
        preserve(incoming, &mut native, ORIGIN);
    } else if matches!(path,
        "/api/codevalanche-desktop/prompt-queue/tick" | "/api/creator-desktop/prompt-queue/tick")
        && super::has_valid_host_capability(incoming, &context.host_capability) {
        native.remove(ORIGIN);
    } else if let Ok(origin) = HeaderValue::from_str(&context.proxy_origin) {
        native.insert(ORIGIN, origin);
    }
    preserve(incoming, &mut native, REFERER);
    // The first page after launch names the one-time window capability in its
    // address. A route still learns that a page asked, never the capability.
    if native.get_all(REFERER).iter().any(|value| {
        String::from_utf8_lossy(value.as_bytes()).contains(CLIENT_BOOTSTRAP_QUERY)
    }) {
        match HeaderValue::from_str(&format!("{}/studio", context.proxy_origin)) {
            Ok(page) => { native.insert(REFERER, page); }
            Err(_) => { native.remove(REFERER); }
        }
    }
    if is_native_private_census(incoming, context, path) {
        // The shell's own update census (`observe_update_idle`) is answered by
        // FN-7 only for a private caller: launch token AND admission secret,
        // and no browser marker at all (`native_route_fn7::NativeFn7::admit`).
        // Shaping it like a page request added Origin and the jar's Cookie and
        // dropped the admission header, so it was refused `fn7_private_caller`
        // and every "Restart to update" said "could not check what is
        // running" (1.1.75.3 and 1.1.76, drum-40, 27 Nov 2026). Only a caller
        // holding the shell's host capability reaches this branch; a page
        // cannot, so a page asking the same route is still refused.
        native.remove(ORIGIN);
        native.remove(COOKIE);
        preserve(incoming, &mut native, HeaderName::from_static(policy::ADMISSION_HEADER));
    }
    native
}

/// The native-only census reads: a GET with no Origin, no Cookie and the
/// shell's host capability. Anything else is shaped as a page request.
fn is_native_private_census(incoming: &HeaderMap, context: &ProxyContext, path: &str) -> bool {
    path == "/api/codevalanche-desktop/update/idle"
        && !incoming.contains_key(ORIGIN)
        && !incoming.contains_key(COOKIE)
        && super::has_valid_host_capability(incoming, &context.host_capability)
}

/// The request the sidecar sees.
///
/// Everything the browser said about identity is discarded and re-authored here.
/// A page that forges `x-codevalanche-desktop-launch-token`, `Cookie` or
/// `Authorization` gets those headers dropped, not merged.
pub(super) fn build_upstream_headers(
    incoming: &HeaderMap,
    context: &ProxyContext,
    inject_token: bool,
    session_cookie: Option<&str>,
    upgrade: Option<&'static str>,
) -> HeaderMap {
    let mut forwarded = HeaderMap::new();
    let connection_options = policy::connection_option_header_names(incoming);
    for (name, value) in incoming {
        if policy::is_stripped_request_header(name.as_str()) || connection_options.contains(name) {
            continue;
        }
        forwarded.append(name.clone(), value.clone());
    }

    if let Ok(host) = HeaderValue::from_str(&context.sidecar_authority) {
        forwarded.insert(HOST, host);
    }
    if let Ok(origin) = HeaderValue::from_str(&context.sidecar_origin) {
        forwarded.insert(ORIGIN, origin);
    }
    if let Some(referer) = incoming
        .get(REFERER)
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.contains(CLIENT_BOOTSTRAP_QUERY))
    {
        if let Some(rewritten) =
            policy::rewrite_referer(referer, &context.proxy_origin, &context.sidecar_origin)
        {
            if let Ok(value) = HeaderValue::from_str(&rewritten) {
                forwarded.insert(REFERER, value);
            }
        }
    }

    let browser_cookie = incoming.get(COOKIE).and_then(|value| value.to_str().ok());
    match policy::merge_cookie_header(browser_cookie, session_cookie) {
        Some(cookie) => {
            if let Ok(value) = HeaderValue::from_str(&cookie) {
                forwarded.insert(COOKIE, value);
            }
        }
        None => {
            forwarded.remove(COOKIE);
        }
    }

    if inject_token {
        if let Ok(value) = HeaderValue::from_str(&context.launch_token) {
            forwarded.insert(HeaderName::from_static(policy::LAUNCH_TOKEN_HEADER), value);
        }
    }

    if let Some(protocol) = upgrade {
        forwarded.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
        if let Ok(value) = HeaderValue::from_str(protocol) {
            forwarded.insert(UPGRADE, value);
        }
    }

    forwarded
}

/// The response the browser sees.
pub(super) fn build_downstream_response(
    parts: (http::response::Parts, Incoming),
    request_path: &str,
    context: &ProxyContext,
    request_was_credentialed: bool,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> Response<ProxyBody> {
    let (parts, body) = parts;
    let status = parts.status;
    let body = if policy::status_forbids_body(status.as_u16()) {
        empty_body()
    } else {
        bodies::event_stream_for_webkit(&parts.headers, stream_body(body))
    };
    let mut response = Response::new(bodies::hold_permit(body, permit));
    *response.status_mut() = status;

    apply_downstream_response_policy(
        response.headers_mut(),
        &parts.headers,
        request_path,
        context,
        false,
        request_was_credentialed,
    );

    response
}

pub(super) fn apply_downstream_response_policy(
    response: &mut HeaderMap,
    upstream: &HeaderMap,
    request_path: &str,
    context: &ProxyContext,
    preserve_upgrade: bool,
    request_was_credentialed: bool,
) {
    let connection_options = policy::connection_option_header_names(upstream);
    let now_ms = cookies::now_ms();
    let mut response_is_credentialed = request_was_credentialed;

    for (name, value) in upstream.iter() {
        let required_upgrade_header = preserve_upgrade && (name == CONNECTION || name == UPGRADE);
        if policy::is_stripped_response_header(name.as_str()) && !required_upgrade_header {
            continue;
        }
        if connection_options.contains(name) && !required_upgrade_header {
            continue;
        }
        if leaks_launch_token(name, value, &context.launch_token) {
            continue;
        }
        if name == SET_COOKIE {
            // The shell takes the session credential out of the stream; the
            // browser keeps every other cookie the sidecar sets, except the
            // proxy-client capability that only this proxy may author.
            if let Ok(text) = value.to_str() {
                if policy::is_proxy_client_set_cookie(text) {
                    continue;
                }
                if context.jar.adopt_set_cookie(text, now_ms) {
                    response_is_credentialed = true;
                    continue;
                }
            }
            response.append(name.clone(), value.clone());
            continue;
        }
        if name == LOCATION {
            if let Ok(text) = value.to_str() {
                let rewritten =
                    policy::rewrite_location(text, &context.sidecar_origin, &context.proxy_origin);
                if let Ok(rewritten) = HeaderValue::from_str(&rewritten) {
                    response.append(LOCATION, rewritten);
                    continue;
                }
            }
        }
        response.append(name.clone(), value.clone());
    }

    if policy::requires_no_store(request_path, response_is_credentialed) {
        response.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
}

/// True when a response header would hand the per-launch token back to the page.
///
/// The header name is the obvious case; the value scan catches a sidecar that
/// echoes what it received under a different name. This is a header-level
/// guarantee only - a response BODY that quotes the token is the sidecar's
/// contract to keep, exactly as it is under Electron today.
pub(super) fn leaks_launch_token(name: &HeaderName, value: &HeaderValue, launch_token: &str) -> bool {
    if name
        .as_str()
        .eq_ignore_ascii_case(policy::LAUNCH_TOKEN_HEADER)
    {
        return true;
    }
    if launch_token.is_empty() {
        return false;
    }
    let needle = launch_token.as_bytes();
    let haystack = value.as_bytes();
    haystack.len() >= needle.len()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}
