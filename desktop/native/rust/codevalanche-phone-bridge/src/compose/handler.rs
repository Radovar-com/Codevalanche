//! `handleRequest` (server.mjs): one phone request, from the socket to the
//! routes, in Node's order. `/health` is answered by the listener before this
//! runs ([`crate::listener::WithHealth`]).
//!
//! 1. `OPTIONS` is refused by method alone (no CORS in production).
//! 2. Every data route is checked BEFORE anything else is revealed: the
//!    device headers, a paired device and a fresh timestamp; a read's whole
//!    signature (its body is empty) is checked here too. A refusal is a 401
//!    that names nothing but a stale clock, and closes the connection.
//! 3. `/pair` (unsigned, bounded body, the registry write).
//! 4. Route resolution against the closed table (plus the two bridge-local
//!    routes: the phone's own audit view and its push token).
//! 5. A write's body is read under its route's cap (413 past it), and the
//!    signature is verified over exactly those bytes.
//! 6. A browser enrolment pauses while Web remote is on; the browser catalog
//!    is for browser enrolments only; then a route refusal is answered.
//! 7. A write's signature is claimed once (409 `signature_already_used`,
//!    audited as `replay_refused`), BEFORE any side effect.
//! 8. `lastSeenAt` and the User-Agent platform are stamped.
//! 9. The dispatcher answers. If the device is revoked meanwhile, a request
//!    still waiting answers 401 at once and a stream ends.
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::header::{HeaderValue, CONNECTION};
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Value};

use super::audit_chain::{AuditRecord, SharedAudit, BRIDGE_AUDIT_READ_LIMIT};
use super::connections::{revoked, DeviceConnectionTracker, RevocableBody};
use super::push::{parse_push_token_write_body, PushStore, PushTokenWrite};
use crate::listener::body::{discard_body, read_body_limited, BodyError, MAX_REQUEST_BODY_BYTES, MAX_WRITE_BODY_BYTES};
use crate::listener::after_sent::{AfterSent, FiresWhenTaken};
use crate::listener::handler::BoxError;
use crate::listener::{health_response, json_response, BoxFuture, BridgeHandler, BridgeRequest, BridgeResponse, RequestBody};
use crate::pairing::signing::signature_already_used;
use crate::pairing::{
    device_authentication_failure, preverify_signed_request, verify_signed_request, AuthRefusal, DeviceHeaders,
    read_device_kinds, DeviceKindGate, LegacyBrowserGate, PairEnvironment, PairRequest, RelayPublic, RequestRefusalCounter, WriteSignatureLedger,
    DEVICE_SIGNATURE_HEADER, MAX_PAIR_BODY_BYTES,
};
use crate::policy::dispatch::{Dispatcher, Inbound, Log, RouteResponse};
use crate::policy::js::parse_path;
use crate::policy::{resolve_route, RouteDecision, RouteRefusal};
use crate::registry::{read_companion_device_platform_from_user_agent, BridgeDevices, DevicePlatform, DeviceKind, DeviceRecord};

/// The phone's own audit view (`AUDIT_ROUTE_PATH`).
pub const AUDIT_ROUTE_PATH: &str = "/mirror/audit";
/// Push-token register/revoke (`PUSH_TOKEN_ROUTE_PATH`).
pub const PUSH_TOKEN_ROUTE_PATH: &str = "/notifications/push-token";
const BROWSER_CATALOG_PREFIX: &str = "/companion/browser/";

/// What one bridge's handler is built from.
pub struct HandlerParts {
    pub devices: Arc<BridgeDevices>,
    pub dispatcher: Arc<Dispatcher>,
    pub connections: Arc<DeviceConnectionTracker>,
    pub refusals: Arc<RequestRefusalCounter>,
    pub audit: SharedAudit,
    /// The push-token store (`registerPushToken`/`revokePushToken`), if any.
    pub push: Option<Arc<dyn PushStore>>,
    /// The relay's public address while this desktop has one (`relayPublic`):
    /// a pairing answers with its relay key too.
    pub relay_public: Option<RelayPublic>,
    pub legacy_browser: Arc<dyn LegacyBrowserGate>,
    pub host_name: String,
    /// The `phoneCompanion` / `remotePcs` switches, read per request.
    pub device_kinds: Arc<dyn DeviceKindGate>,
    pub log: Log,
}

struct Shared {
    parts: HandlerParts,
    ledger: WriteSignatureLedger,
}

/// The routes behind the listener.
#[derive(Clone)]
pub struct PhoneBridgeHandler(Arc<Shared>);

impl PhoneBridgeHandler {
    pub fn new(parts: HandlerParts) -> Self {
        Self(Arc::new(Shared { parts, ledger: WriteSignatureLedger::new() }))
    }
}

impl BridgeHandler for PhoneBridgeHandler {
    fn handle(&self, request: BridgeRequest) -> BoxFuture<BridgeResponse> {
        let shared = Arc::clone(&self.0);
        Box::pin(async move { serve(shared, request).await })
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

fn status_of(code: u16) -> StatusCode {
    StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

fn refuse(status: u16, error: &str) -> BridgeResponse {
    json_response(status_of(status), &json!({ "ok": false, "error": error }))
}

fn closing(mut response: BridgeResponse) -> BridgeResponse {
    response.headers_mut().insert(CONNECTION, HeaderValue::from_static("close"));
    response
}

fn route_refusal(refusal: &RouteRefusal) -> BridgeResponse {
    let mut payload = json!({ "ok": false, "error": refusal.reason });
    if let Some(versions) = &refusal.supported_page_versions {
        payload["supportedPageVersions"] = json!(versions);
    }
    json_response(status_of(refusal.status), &payload)
}

/// Drain a refused request's body in the background, so the client can
/// finish sending and read the answer (`discardBody`).
fn discard(body: RequestBody, cap: usize) {
    tokio::spawn(async move {
        let _ = discard_body(body, cap).await;
    });
}

/// Who signed: what the rest of the pipeline needs from the record.
#[derive(Clone, Debug)]
struct Verdict {
    device_id: String,
    browser: bool,
    kind: DeviceKind,
    /// A PC the owner has not allowed yet.
    awaiting_approval: bool,
}

impl Verdict {
    fn of(device: &DeviceRecord) -> Self {
        Self {
            device_id: device.device_id.clone(),
            browser: device.device_kind == DeviceKind::Browser,
            kind: device.device_kind,
            awaiting_approval: device.awaiting_approval(),
        }
    }
}

enum Decision {
    PushToken,
    AuditRead,
    Route(RouteDecision),
    Refused(RouteRefusal),
}

fn unauthorized(shared: &Shared, reason: AuthRefusal, body: RequestBody, cap: usize) -> BridgeResponse {
    shared.parts.refusals.record(reason.as_str());
    discard(body, cap);
    closing(json_response(StatusCode::UNAUTHORIZED, &device_authentication_failure(reason.as_str())))
}

async fn serve(shared: Arc<Shared>, request: BridgeRequest) -> BridgeResponse {
    let (head, body) = request.into_parts();
    let parts = &shared.parts;
    if head.method == Method::OPTIONS {
        return refuse(405, "method_not_allowed");
    }
    let method = head.method.as_str().to_owned();
    let raw = head.uri.path_and_query().map_or("/", |target| target.as_str()).to_owned();
    let Some(url) = parse_path(&raw) else {
        return refuse(400, "path_unparseable");
    };
    // `url.pathname + url.search`: what the phone signed.
    let signed_path = format!("{}{}", url.pathname, url.search);
    let header = |name: &str| head.headers.get(name).and_then(|value| value.to_str().ok());
    let headers = DeviceHeaders::from_lookup(|name| head.headers.get(name).and_then(|value| value.to_str().ok()));
    let now = now_ms();
    let is_get = matches!(head.method, Method::GET | Method::HEAD);

    let public = (head.method == Method::GET && url.pathname == "/health")
        || (head.method == Method::POST && url.pathname == "/pair");
    let mut read_verdict = None;
    if !public {
        let early = parts.devices.with_registry(|registry| {
            let device = preverify_signed_request(registry, &headers, now)?.device;
            if is_get {
                return verify_signed_request(registry, &method, &signed_path, "", &headers, now).map(|device| Some(Verdict::of(device)));
            }
            let _ = device;
            Ok(None)
        });
        match early {
            Ok(verdict) => read_verdict = verdict,
            Err(reason) => return unauthorized(&shared, reason, body, MAX_REQUEST_BODY_BYTES),
        }
    }

    let decision = if head.method == Method::POST && url.pathname == PUSH_TOKEN_ROUTE_PATH && url.search.is_empty() {
        Decision::PushToken
    } else if head.method == Method::GET && url.pathname == AUDIT_ROUTE_PATH {
        Decision::AuditRead
    } else {
        match resolve_route(&method, &raw) {
            Ok(decision) => Decision::Route(decision),
            Err(refusal) => Decision::Refused(refusal),
        }
    };
    if public {
        match &decision {
            Decision::Refused(refusal) => return route_refusal(refusal),
            Decision::Route(resolved) if resolved.route.id == "health" => return health_response(parts.devices.pairing_open()),
            Decision::Route(resolved) if resolved.route.id == "pair" => return pair(&shared, &head.headers, body).await,
            _ => {}
        }
    }

    let (is_write, cap) = match &decision {
        Decision::PushToken => (true, MAX_REQUEST_BODY_BYTES),
        Decision::AuditRead => (false, MAX_REQUEST_BODY_BYTES),
        Decision::Route(resolved) if resolved.route.id == "device-self-revoke" => (true, MAX_WRITE_BODY_BYTES),
        Decision::Route(resolved) => (resolved.route.kind.is_write(), resolved.route.body_cap()),
        Decision::Refused(_) => (matches!(head.method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE), MAX_WRITE_BODY_BYTES),
    };

    // A write's body is part of what was signed: read it (bounded) once the
    // body-less checks pass again, then verify over the exact bytes.
    let mut raw_body = Bytes::new();
    if is_write {
        if let Err(reason) = parts.devices.with_registry(|registry| preverify_signed_request(registry, &headers, now).map(|_| ())) {
            return unauthorized(&shared, reason, body, cap);
        }
        match read_body_limited(body, cap).await {
            Ok(bytes) => raw_body = bytes,
            Err(BodyError::TooLarge | BodyError::Aborted) => return closing(refuse(413, "body_too_large")),
        }
    }
    let verdict = match read_verdict {
        Some(verdict) => Ok(verdict),
        None => {
            let text = String::from_utf8_lossy(&raw_body);
            parts.devices.with_registry(|registry| {
                verify_signed_request(registry, &method, &signed_path, &text, &headers, now).map(Verdict::of)
            })
        }
    };
    let verdict = match verdict {
        Ok(verdict) => verdict,
        Err(reason) => {
            parts.refusals.record(reason.as_str());
            return json_response(StatusCode::UNAUTHORIZED, &device_authentication_failure(reason.as_str()));
        }
    };
    // Not 401s: the device stays paired. A kind switched off pauses until
    // the switch is back on; a PC waits until the owner allows it on this PC
    // (refusing removes it, and THEN it hears 401). Both answer before any
    // engine route runs. A waiting PC may only withdraw its own request.
    if !read_device_kinds(parts.device_kinds.as_ref()).allows(verdict.kind) {
        return refuse(403, "device_kind_disabled");
    }
    // Only the authenticated PC itself may withdraw its request or pairing.
    if matches!(&decision, Decision::Route(resolved) if resolved.route.id == "device-self-revoke") {
        if verdict.kind != DeviceKind::Pc {
            return refuse(403, "device_kind_disabled");
        }
        if !raw_body.is_empty() {
            return refuse(400, "invalid_body");
        }
        return self_revoke(parts, &verdict.device_id, header(DEVICE_SIGNATURE_HEADER), now, &shared.ledger).await;
    }
    if verdict.awaiting_approval {
        return refuse(403, "device_pending_approval");
    }
    // Not a 401: an old browser forgets its pairing on 401, and this pause
    // ends when Web remote is turned off.
    if verdict.browser && !legacy_browser_allowed(parts.legacy_browser.as_ref(), &verdict.device_id) {
        return refuse(403, "web_remote_active");
    }
    if url.pathname.starts_with(BROWSER_CATALOG_PREFIX) && !verdict.browser {
        return refuse(403, "browser_device_required");
    }
    let decision = match decision {
        Decision::Refused(refusal) => return route_refusal(&refusal),
        other => other,
    };

    if is_write {
        let presented = header(DEVICE_SIGNATURE_HEADER);
        if !presented.is_some_and(|signature| shared.ledger.claim(signature, now)) {
            (parts.log)("write_replay_refused", json!({ "path": url.pathname, "deviceId": verdict.device_id }));
            let (route_id, run_id) = match &decision {
                Decision::Route(resolved) => (resolved.route.id.to_owned(), resolved.params.run_id.clone()),
                _ => ("push-token".to_owned(), None),
            };
            let _ = parts.audit.0.append(AuditRecord {
                device_id: verdict.device_id.clone(),
                route_id,
                run_id,
                outcome: "replay_refused".into(),
                ..AuditRecord::default()
            });
            return json_response(StatusCode::CONFLICT, &signature_already_used());
        }
    }

    parts.devices.touch_device(&verdict.device_id);
    parts
        .devices
        .remember_device_platform(&verdict.device_id, read_companion_device_platform_from_user_agent(header("user-agent")), false);

    match decision {
        Decision::AuditRead => audit_read(parts, &verdict, &url.query),
        Decision::PushToken => push_token(parts, &verdict, &raw_body).await,
        Decision::Route(resolved) => {
            let signal = parts.connections.subscribe(&verdict.device_id);
            let inbound = Inbound {
                device_id: &verdict.device_id,
                raw_path: &signed_path,
                body: &raw_body,
                last_event_id: header("last-event-id"),
            };
            let answered = tokio::select! {
                response = parts.dispatcher.dispatch(resolved, inbound) => Some(response),
                () = revoked(signal.clone()) => None,
            };
            match answered {
                Some(response) => into_response(response, signal),
                None => closing(refuse(401, "unauthorized")),
            }
        }
        Decision::Refused(_) => unreachable!("answered above"),
    }
}

/// The longest the teardown waits for the answer to leave (a lost
/// connection or relay frame must not keep a removed device's link open).
const SELF_REVOKE_FALLBACK: std::time::Duration = std::time::Duration::from_secs(2);

/// `POST /companion/devices/self/revoke`. Confirm only once the registry has
/// committed the removal (disk, then memory: the next signed request already
/// fails). The device's relay key and open connections end only once that
/// answer has left (home: its body taken by the connection; relay: its
/// sealed frame sent), at most [`SELF_REVOKE_FALLBACK`] later, so the
/// confirmation is never cut off by its own revoke.
async fn self_revoke(parts: &HandlerParts, device_id: &str, signature: Option<&str>, now: i64, ledger: &WriteSignatureLedger) -> BridgeResponse {
    if !signature.is_some_and(|signature| ledger.claim(signature, now)) {
        return json_response(StatusCode::CONFLICT, &signature_already_used());
    }
    let devices = Arc::clone(&parts.devices);
    let id = device_id.to_owned();
    let revoked = tokio::task::spawn_blocking(move || devices.revoke_device_by_self_durably(&id)).await;
    if !matches!(revoked, Ok(Ok(_))) {
        (parts.log)("device_self_revoke_failed", json!({ "deviceId": device_id }));
        return refuse(503, "device_revoke_failed");
    }
    if let Some(push) = &parts.push {
        let _ = push.revoke(device_id).await;
    }
    let (after, sent) = AfterSent::new();
    if matches!(revoked, Ok(Ok(crate::registry::live::RevokeOutcome::Revoked { .. }))) {
        let devices = Arc::clone(&parts.devices);
        let id = device_id.to_owned();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(SELF_REVOKE_FALLBACK, sent).await;
            let _ = tokio::task::spawn_blocking(move || devices.finish_self_revoke(&id)).await;
        });
    }
    let mut response = json_response(StatusCode::OK, &json!({ "ok": true, "revoked": true }))
        .map(|body| FiresWhenTaken::new(body, after.clone()).boxed());
    response.extensions_mut().insert(after);
    response
}

fn legacy_browser_allowed(gate: &dyn LegacyBrowserGate, device_id: &str) -> bool {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| gate.authorize(Some(device_id)))).unwrap_or(false)
}

fn into_response(route: RouteResponse, signal: tokio::sync::watch::Receiver<bool>) -> BridgeResponse {
    let body = RevocableBody::new(route.body, signal).map_err(|error| Box::new(error) as BoxError).boxed();
    let mut response = Response::new(body);
    *response.status_mut() = status_of(route.status);
    let headers = response.headers_mut();
    for (name, value) in route.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            headers.append(name, value);
        }
    }
    response
}

/// `POST /pair`: blocking registry write, off the async threads.
async fn pair(shared: &Arc<Shared>, headers: &hyper::HeaderMap, body: RequestBody) -> BridgeResponse {
    let (bytes, too_large) = match read_body_limited(body, MAX_PAIR_BODY_BYTES).await {
        Ok(bytes) => (bytes, false),
        Err(_) => (Bytes::new(), true),
    };
    let user_agent = headers.get("user-agent").and_then(|value| value.to_str().ok()).map(str::to_owned);
    let shared = Arc::clone(shared);
    let answered = tokio::task::spawn_blocking(move || {
        let parts = &shared.parts;
        let environment = PairEnvironment {
            host_name: &parts.host_name,
            relay_public: parts.relay_public.as_ref(),
            legacy_browser: Some(parts.legacy_browser.as_ref()),
            device_kinds: read_device_kinds(parts.device_kinds.as_ref()),
        };
        parts.devices.handle_pair(&PairRequest { body: &bytes, body_too_large: too_large, user_agent: user_agent.as_deref() }, &environment)
    })
    .await;
    match answered {
        Ok(reply) => json_response(status_of(reply.status), &reply.body),
        Err(_) => refuse(500, "internal_error"),
    }
}

/// `GET /mirror/audit`: the phone reads ITS OWN entries only.
fn audit_read(parts: &HandlerParts, verdict: &Verdict, query: &crate::policy::js::Query) -> BridgeResponse {
    let requested: f64 = query.get("limit").map_or(f64::NAN, |text| {
        let text = text.trim();
        if text.is_empty() { 0.0 } else { text.parse().unwrap_or(f64::NAN) }
    });
    let limit = if requested.is_finite() && requested > 0.0 { requested.floor().min(BRIDGE_AUDIT_READ_LIMIT as f64) as usize } else { 50 };
    let result = parts.audit.0.read(BRIDGE_AUDIT_READ_LIMIT);
    if !parts.devices.is_paired(&verdict.device_id) {
        return refuse(401, "unauthorized");
    }
    let own: Vec<Value> = result
        .get("entries")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter(|entry| entry.get("deviceId").and_then(Value::as_str) == Some(verdict.device_id.as_str()))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let start = own.len().saturating_sub(limit);
    let entries: Vec<Value> = own[start..]
        .iter()
        .map(|entry| {
            let mut view = serde_json::Map::new();
            for key in ["at", "routeId", "outcome"] {
                view.insert(key.into(), entry.get(key).cloned().unwrap_or(Value::Null));
            }
            for key in ["operationId", "runId", "decision"] {
                if let Some(text) = entry.get(key).filter(|value| value.is_string()) {
                    view.insert(key.into(), text.clone());
                }
            }
            Value::Object(view)
        })
        .collect();
    json_response(StatusCode::OK, &json!({ "ok": true, "chainValid": result.get("chainValid").cloned().unwrap_or(json!(false)), "entries": entries }))
}

/// `POST /notifications/push-token` (server.mjs's bridge-local write).
async fn push_token(parts: &HandlerParts, verdict: &Verdict, raw_body: &[u8]) -> BridgeResponse {
    let audit = |decision: &str, outcome: &str| {
        let _ = parts.audit.0.append(AuditRecord {
            device_id: verdict.device_id.clone(),
            route_id: "push-token".into(),
            decision: Some(decision.into()),
            outcome: outcome.into(),
            ..AuditRecord::default()
        });
    };
    let parsed = if raw_body.is_empty() { Some(json!({})) } else { crate::policy::js::parse_json(raw_body) };
    let parsed = match parsed.as_ref().map(parse_push_token_write_body) {
        None => Err("body_not_json"),
        Some(Err(reason)) => Err(reason),
        Some(Ok(write)) => Ok(write),
    };
    let write = match parsed {
        Ok(write) => write,
        Err(reason) => {
            audit(reason, "write_refused");
            return refuse(400, reason);
        }
    };
    let Some(store) = parts.push.as_ref() else { return refuse(503, "push_token_store_unavailable") };
    let outcome = match &write {
        PushTokenWrite::Register { token, platform } => store.register(&verdict.device_id, token, platform).await.is_ok(),
        PushTokenWrite::Revoke => store.revoke(&verdict.device_id).await.is_ok(),
    };
    if !outcome {
        return refuse(503, "push_token_store_unavailable");
    }
    let registered = matches!(write, PushTokenWrite::Register { .. });
    if let PushTokenWrite::Register { platform, .. } = &write {
        // The phone named its platform for its push token: its own word wins.
        parts.devices.remember_device_platform(&verdict.device_id, DevicePlatform::parse(platform), true);
    }
    (parts.log)("push_token_state_changed", json!({ "deviceId": verdict.device_id, "registered": registered }));
    // The audit entry names the action, never the token itself.
    audit(if registered { "register" } else { "revoke" }, "write_relayed");
    json_response(StatusCode::OK, &json!({ "ok": true, "registered": registered }))
}
