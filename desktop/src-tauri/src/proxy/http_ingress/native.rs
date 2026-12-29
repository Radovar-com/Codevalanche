//! Native route dispatch with bounded, asynchronous capacity admission.
//! An unavailable native owner is answered here; no request is sent to a retired backend.
#[path = "native_demand.rs"]
mod demand;
use super::{
    domains, envelope,
    extensions::{self, ExtensionRequest, PreSessionRequest},
    kernel_client,
    live_state::{self, LiveKey, LiveStateRegister},
    routes::{self, NativeRoute, RouteMatch},
    session::{self, AdmittedSession},
    HttpIngress, NativeAnswer, NativeRoutesConfig,
};
use crate::proxy::{bodies, cookies, ProxyContext};
use http::{
    header::{CONNECTION, CONTENT_LENGTH, UPGRADE},
    HeaderMap, Method, Request, Uri,
};
use std::{
    collections::{BTreeMap, HashMap},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

/// One `native_route_relayed` line per route and reason in this interval.
const RELAY_LOG_INTERVAL: Duration = Duration::from_secs(60);
/// The worker owns its permit even if the caller disconnects. A burst queues
/// asynchronously, without spawning unbounded blocking workers.
pub const MAX_BLOCKING_CALLS: usize = 32;
const CAPACITY_WAIT: Duration = Duration::from_secs(10);

/// Captured by HTTP admission before its outer queue. It cannot be supplied
/// by request headers or retargeted to a replacement account while waiting.
#[derive(Clone, Copy)]
pub(in crate::proxy) struct MutationAdmission(pub Option<uuid::Uuid>);

/// How many requests were relayed, per reason, or answered, per route.
#[derive(Default)]
pub struct RelayCounters {
    counts: Mutex<BTreeMap<&'static str, u64>>,
    logged: Mutex<HashMap<(&'static str, &'static str), Instant>>,
}
impl RelayCounters {
    pub fn count(&self, reason: &str) -> u64 {
        let counts = self
            .counts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        counts.get(reason).copied().unwrap_or(0)
    }

    pub fn snapshot(&self) -> BTreeMap<&'static str, u64> {
        self.counts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn record(&self, key: &'static str) {
        let mut counts = self
            .counts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *counts.entry(key).or_default() += 1;
    }

    /// Whether this route and reason are due a log line, so that the census
    /// can explain each Node reception without a line per request.
    fn log_due(&self, path: &'static str, reason: &'static str, now: Instant) -> bool {
        let mut logged = self
            .logged
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match logged.get(&(path, reason)) {
            Some(at) if now.duration_since(*at) < RELAY_LOG_INTERVAL => false,
            _ => {
                logged.insert((path, reason), now);
                true
            }
        }
    }
}

/// The gate refusal or native answer for this request; `None` relays it.
pub(in crate::proxy) async fn answer<B>(
    ingress: &HttpIngress,
    ctx: &Arc<ProxyContext>,
    request: &mut Request<B>,
    effective: &HeaderMap,
) -> Option<NativeAnswer>
where
    B: hyper::body::Body<Data = bytes::Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    let (m, u) = (request.method().clone(), request.uri().clone());
    if let Some(refusal) = ingress.check_with_native_origin(
        &m, &u, effective, &ctx.launch_token, Some(&ctx.proxy_origin),
    ) {
        return Some(refusal);
    }
    let native = ingress.native.as_ref()?;
    // The proxy's own refusal of a declared oversized body comes first.
    let declared = request.headers().get(CONTENT_LENGTH).and_then(|value| value.to_str().ok());
    if bodies::declared_length_exceeds(declared, ctx.max_request_bytes) {
        return Some(refusal(&m, request.headers(), "extension_body_large"));
    }
    // Only an admitted, bounded request may revoke its original mutation
    // identity. The request holds that identity's fence until it is done.
    if may_revoke_session(&m, &u) {
        if let Err(reason) = fence_for_revocation(ctx, request) {
            return Some(refusal(&m, request.headers(), reason));
        }
    }
    let Some(matched) = routes::match_route(&m, &u, effective).filter(|_| !requests_upgrade(request.headers())) else {
        // Another method, a HEAD, an upgrade or a varying header on a migrated
        // path relays, unless a later lot declared that other method there:
        // the built-in GET always stays the table's.
        let route = native.extensions.route_for(u.path());
        if let Some(path) = routes::match_route(&Method::GET, &u, &HeaderMap::new()) {
            if m == Method::GET || !route.is_some_and(|route| extensions::admissible(route, &m).is_ok()) {
                relay(native, path.route, "route_unknown");
                return Some(refusal(&m, request.headers(), "route_unknown"));
            }
        }
        // A later lot's route, consulted only after the built-in table: the
        // same admission, body read and bounded blocking slot as the table's.
        let route = route?;
        let outcome: Result<NativeAnswer, &'static str> = 'extension: {
            let raw = request.headers();
            if requests_upgrade(raw) || routes::varies(effective) {
                break 'extension Err("route_unknown");
            }
            let action = match extensions::admissible(route, &m) {
                Ok(action) => action,
                Err(reason) => break 'extension Err(reason),
            };
            let admitted = match route.handler.admission(&m, action) {
                extensions::Admission::PreSession => {
                    if !extensions::same_page(&m, raw, &ctx.proxy_origin) {
                        break 'extension Err("extension_pre_session_origin");
                    }
                    Admitted::PreSession
                }
                extensions::Admission::Session if route.handler.revokes_session(&m, action) => {
                    if let Err(reason) = fence_for_revocation(ctx, request) {
                        break 'extension Err(reason);
                    }
                    Admitted::Revoking(request.extensions().get::<BeforeFence>().and_then(|before| before.0.clone()))
                }
                extensions::Admission::Session if extensions::safe(&m) => Admitted::Session,
                extensions::Admission::Session => Admitted::MutatingSession(
                    request.extensions().get::<MutationAdmission>().map(|pin| pin.0)
                        .unwrap_or_else(|| ctx.jar.current_bound(cookies::now_ms()).map(|(_, epoch)| epoch.mutation_id())),
                ),
            };
            let raw = request.headers();
            let demand = demand::Demand::classify(&m, u.path(), raw);
            let allowance = match extensions::body_allowance(route, request.uri().path(), &m, action, raw, ctx.max_request_bytes) {
                Ok(allowance) => allowance,
                Err(reason) => break 'extension Err(reason),
            };
            let (mut body, mut reservation) = (bytes::Bytes::new(), None);
            if let Some(bytes) = allowance {
                // Only a request the jar would send with a session is read; admission
                // proper runs with the handler. A pre-session route reads without one;
                // a sign-out judges the value from before its own fence.
                let snapshot = match &admitted {
                    Admitted::PreSession => None,
                    Admitted::Revoking(before) => Some(before.clone()),
                    Admitted::Session | Admitted::MutatingSession(_) => Some(ctx.jar.native_snapshot(cookies::now_ms())),
                };
                match snapshot {
                    Some(None) => break 'extension Err("session_absent"),
                    Some(Some((_, _, true))) => break 'extension Err("session_fenced"),
                    _ => {}
                }
                let Ok(permits) = u32::try_from(bytes) else {
                    break 'extension Err("extension_body_large");
                };
                let reserved = match tokio::time::timeout(CAPACITY_WAIT, native.bodies.clone().acquire_many_owned(permits)).await {
                    Err(_) => break 'extension Err("native_body_capacity_timeout"),
                    Ok(Err(_)) => break 'extension Err("native_internal"),
                    Ok(Ok(reserved)) => Arc::new(reserved),
                };
                match extensions::read_body(request.body_mut(), bytes).await {
                    extensions::BodyRead::Complete(read) => (body, reservation) = (read, Some(reserved)),
                    extensions::BodyRead::Declined(mut prefix, reason) => {
                        prefix.reservation = Some(reserved);
                        request.extensions_mut().insert(prefix);
                        break 'extension Err(reason);
                    }
                }
            }
            // The handler runs on a bounded blocking thread; a missing permit is an
            // outcome like any other, so the bytes already read still resume below.
            let outcome = match blocking_permit(native).await {
                Err(reason) => Err(reason),
                Ok(blocking) => {
                    let (context, handler) = (ctx.clone(), route.handler.clone());
                    let (method, uri, headers, read) = (m.clone(), request.uri().clone(), effective.clone(), body.clone());
                    let (admitted, body_reservation) = (admitted.clone(), reservation.clone());
                    // Dropped with this future when the page aborts: the route sees its flag.
                    let watch = super::client_gone::Watch::new();
                    let gone = watch.flag();
                    let task = tokio::task::spawn_blocking(move || {
                        let _bounded = blocking;
                        let _body_reservation = body_reservation;
                        // Only a safe method is read again: anything else may already have acted.
                        let safe = extensions::safe(&method) && !matches!(admitted, Admitted::Revoking(_));
                        super::client_gone::serving(gone, || retry_moved_read(safe, || {
                            catch_unwind(AssertUnwindSafe(|| {
                                use crate::fn7_auth::custody::traffic;
                                let admission = traffic::during(traffic::route(uri.path()), || {
                                    demand.admit(|| extension_session(&context, &admitted, action))
                                })?;
                                let Some((session, before)) = admission else {
                                    let request = PreSessionRequest { method: &method, uri: &uri, headers: &headers, action, body: &read };
                                    return handler.serve_pre_session(&request).map(|response| (response, None));
                                };
                                let request = ExtensionRequest {
                                    method: &method, uri: &uri, headers: &headers, action, session: &session, body: &read,
                                };
                                let verifier = || stream_session(&context, &session, before);
                                let response = match handler.serve_stream_live(&request, Some(&verifier)) {
                                    Some(streamed) => streamed?,
                                    None => (handler.serve(&request)?, None),
                                };
                                // A mutating method may already have acted. Only a safe read
                                // can be repeated after the session changed.
                                if safe && !matches!(context.jar.native_snapshot(cookies::now_ms()),
                                    Some((_, now, false)) if now == before)
                                {
                                    return Err("state_changed");
                                }
                                Ok(response)
                            }))
                            .unwrap_or(Err("extension_panicked"))
                        }))
                    });
                    let served = task.await.unwrap_or(Err("extension_panicked"));
                    watch.answered();
                    // A method with effects may already have acted when its handler panicked
                    // or its answer cannot be framed: the shell answers, never a second run
                    // in Node.
                    let acted = !extensions::safe(&m);
                    match served {
                        Ok((response, stream)) => match extensions::finish(effective, response) {
                            Err(_) if acted => {
                                extensions::finish(effective, extensions::ExtensionResponse::internal_error())
                            }
                            Ok(mut framed) => {
                                framed.stream = stream;
                                Ok(framed)
                            }
                            framed => framed,
                        },
                        Err("extension_panicked") if acted => {
                            extensions::finish(effective, extensions::ExtensionResponse::internal_error())
                        }
                        Err(reason) => Err(reason),
                    }
                }
            };
            // A sign-in or sign-out answered here finished its effect on the session
            // with the handler: its own fence ends before the shell takes the answer's
            // `set-cookie`, so a new session it hands over is not fenced. A value the
            // fence covered stays fenced until the jar holds another one.
            if outcome.is_ok() && !matches!(admitted, Admitted::Session | Admitted::MutatingSession(_)) {
                request.extensions_mut().remove::<BeforeFence>();
                request.extensions_mut().remove::<Arc<cookies::RevocationFence>>();
            }
            // Every relay after a read resumes with the bytes read, still counted in
            // the budget until the upstream takes them.
            if outcome.is_err() && !body.is_empty() {
                request.extensions_mut().insert(bodies::ReadPrefix {
                    data: body,
                    reservation,
                    ..Default::default()
                });
            }
            outcome
        };
        return match outcome {
            Ok(answer) => {
                native.answers.record(route.name);
                Some(answer)
            }
            Err(reason) => {
                // Waiting for the guard is normal. Do not log a service fault
                // on every passive read or relay it to a second owner.
                if reason != demand::DEFERRED {
                    relay_named(native, route.name, reason);
                }
                Some(refusal(&m, request.headers(), reason))
            }
        };
    };
    match serve(ctx, native, matched, &u, effective).await {
        Ok(answer) => {
            native.answers.record(route_key(matched.route));
            Some(answer)
        }
        Err(reason) => {
            relay(native, matched.route, reason);
            Some(refusal(&m, request.headers(), reason))
        }
    }
}

/// Session refusals that mean the cookie no longer names a session: the
/// person signs in again, as Node's `withSession` 401 tells them.
const SIGNED_OUT: &[&str] = &[
    "session_invalid",
    "session_non_canonical",
    "revocation_listed",
    "revocation_watermark_covers",
    "online_session_absent",
    "online_session_expired",
    "online_session_subject",
    "online_session_unreferenced",
];

/// What a native route answers where it once relayed to Node (L9: one owner
/// per domain, no per-request relay in any payload). A method the route does
/// not export is Next's bare 405; a cookie that names no session is the 401
/// `withSession` answers; any other refusal is a 503 naming the native
/// reason, so the Studio shows an error instead of waiting on another owner.
pub(super) fn refusal(method: &Method, headers: &HeaderMap, reason: &'static str) -> NativeAnswer {
    let mut out = HeaderMap::new();
    let (status, body) = match reason {
        "route_unknown" | "extension_method" => (405, Vec::new()),
        "extension_body_large" => (413, serde_json::to_vec(&serde_json::json!({"ok": false, "error": "request_body_too_large"})).unwrap_or_default()),
        "extension_body" => (400, serde_json::to_vec(&serde_json::json!({"ok": false, "error": "request_body_refused"})).unwrap_or_default()),
        "native_capacity_timeout" | "native_body_capacity_timeout" => (504, serde_json::to_vec(&serde_json::json!({"ok": false, "error": "native_request_timeout"})).unwrap_or_default()),
        "native_session_changed" => (409, serde_json::to_vec(&serde_json::json!({"ok": false, "error": "session_changed"})).unwrap_or_default()),
        reason if SIGNED_OUT.contains(&reason) => {
            out.insert("www-authenticate", http::HeaderValue::from_static(r#"Bearer realm="creator", error="invalid_token""#));
            (401, serde_json::to_vec(&serde_json::json!({"ok": false, "error": reason})).unwrap_or_default())
        }
        reason => (503, serde_json::to_vec(&serde_json::json!({"ok": false, "error": "native_route_unavailable", "reason": reason})).unwrap_or_default()),
    };
    if !body.is_empty() {
        out.insert("content-type", http::HeaderValue::from_static("application/json"));
        out.insert("cache-control", http::HeaderValue::from_static("no-store"));
        out.insert("x-content-type-options", http::HeaderValue::from_static("nosniff"));
    }
    if let Some(id) = headers.get("x-request-id").filter(|value| value.len() <= 128) {
        out.insert("x-request-id", id.clone());
    }
    if reason == demand::DEFERRED {
        demand::deferred_headers(&mut out);
    } else {
        crate::logging::info("native_route_refused", Some(serde_json::json!({"method": method.as_str(), "reason": reason, "status": status})));
    }
    NativeAnswer { status, headers: out, body, credentialed: false, stream: None }
}

/// The proxy's own register for this ingress, held for as long as it serves,
/// and marked read when a native route reads live state: the lifecycle
/// bootstrap then asks Node to publish to it. Session admission reads it too,
/// for an online account's cookie (`session::admit_live`).
pub(in crate::proxy) fn attach(origin: &str, ingress: Option<Arc<HttpIngress>>) -> Option<Arc<HttpIngress>> {
    if let Some(native) = ingress.as_deref().and_then(HttpIngress::native_routes) {
        let live = native.live.get_or_init(|| live_state::register_for(origin));
        if native.session.profile_ok
            || [NativeRoute::FeatureFlags, NativeRoute::Health]
                .into_iter()
                .chain(kernel_client::PHASE_2)
                .any(|route| unservable(native, route).is_none())
        {
            live.mark_read_by_proxy();
        }
    }
    ingress
}

/// The jar's value as it was before this request fenced it, kept for a later
/// lot's sign-out route (`ExtensionHandler::revokes_session`).
#[derive(Clone)]
struct BeforeFence(Option<(String, cookies::SessionCookieContext, bool)>);

/// Fences the jar for as long as the request lives, once, remembering the
/// value it held just before.
fn fence_for_revocation<B>(ctx: &ProxyContext, request: &mut Request<B>) -> Result<(), &'static str> {
    if request.extensions().get::<BeforeFence>().is_some() {
        return Ok(());
    }
    let admitted = request.extensions().get::<MutationAdmission>().map(|pin| pin.0)
        .unwrap_or_else(|| ctx.jar.current_bound(cookies::now_ms()).map(|(_, identity)| identity.mutation_id()));
    let (before, fence) = ctx.jar.fence_revocation_for_mutation(admitted, cookies::now_ms())
        .ok_or("native_session_changed")?;
    request.extensions_mut().insert(BeforeFence(before));
    request.extensions_mut().insert(Arc::new(fence));
    Ok(())
}

/// Who a later lot's request is answered as, fixed before its body is read.
#[derive(Clone)]
enum Admitted {
    Session,
    /// A queued write cannot inherit a replacement login. Verified renewal
    /// preserves this mutation identity while credential bytes may change.
    MutatingSession(Option<uuid::Uuid>),
    PreSession,
    /// A sign-out, with the value the jar held before its own fence.
    Revoking(Option<(String, cookies::SessionCookieContext, bool)>),
}

/// Any `Upgrade`, or a `Connection` naming it, takes the proxy's upgrade path.
fn requests_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(UPGRADE)
        || headers.get_all(CONNECTION).iter().any(|value| {
            value
                .to_str()
                .map_or(true, |text| text.split(',').any(|token| token.trim().eq_ignore_ascii_case("upgrade")))
        })
}

/// Why `route` always relays under this configuration, decided before any
/// blocking slot, session or file is touched.
fn unservable(native: &NativeRoutesConfig, route: NativeRoute) -> Option<&'static str> {
    if kernel_client::PHASE_2.contains(&route) {
        native.kernels.unservable(route)
    } else {
        native.domains.unservable(route)
    }
}

/// Any write under an `/auth/` segment may be a sign-out of the jar's value,
/// in every spelling Next could route there.
fn may_revoke_session(m: &Method, u: &Uri) -> bool {
    *m != Method::GET
        && *m != Method::HEAD
        && percent_encoding::percent_decode_str(u.path())
            .decode_utf8_lossy()
            .to_lowercase()
            .contains("/auth/")
}

async fn serve(
    ctx: &Arc<ProxyContext>,
    native: &NativeRoutesConfig,
    matched: RouteMatch,
    u: &Uri,
    effective: &HeaderMap,
) -> Result<NativeAnswer, &'static str> {
    if let Some(reason) = unservable(native, matched.route) {
        return Err(reason);
    }
    // One deadline for the whole request: a wait further down (a kernel host
    // slot) gets only what the wait for this permit left of it.
    let deadline = Instant::now() + CAPACITY_WAIT;
    let blocking = blocking_permit(native).await?;
    let context = ctx.clone();
    let uri = u.clone();
    // Dropped with this future when the page aborts: the work sees its flag.
    let watch = super::client_gone::Watch::new();
    let gone = watch.flag();
    let task = tokio::task::spawn_blocking(move || {
        let _bounded = blocking;
        super::client_gone::serving_until(gone, deadline, || retry_moved_read(true, || {
            catch_unwind(AssertUnwindSafe(|| {
                use crate::fn7_auth::custody::traffic;
                traffic::during(traffic::route(uri.path()), || answer_blocking(&context, matched, &uri))
            }))
            .unwrap_or(Err("native_internal"))
        }))
    });
    let served = task.await;
    watch.answered();
    let (response, credentialed) = served.map_err(|_| "native_internal")??;
    Ok(envelope::finish(
        &matched,
        effective,
        response,
        credentialed,
    ))
}

/// How many times a safe read whose session or live state moved while it ran
/// is answered again in place before the ingress gives up with a 503.
///
/// Owner, 8 Nov 2026 (1.1.35): `state_changed` used to mean "relay to Node",
/// which answered again; with no Node it became a 503 for any read that raced
/// an agent's live state or a session renewal, so lists failed and the account
/// strip said "Reconnecting" while agents ran. A read has no effects, so the
/// newest state is simply read again.
pub(super) const MOVED_READ_ATTEMPTS: usize = 4;

/// No new attempt starts once this much time has passed since the first: a
/// read that is itself slow and keeps losing the race would otherwise cost
/// several times its own length and still end in a 503.
pub(super) const MOVED_READ_BUDGET: Duration = Duration::from_millis(1_500);

/// Runs `read` again while it reports `state_changed`, up to
/// `MOVED_READ_ATTEMPTS` times and within `MOVED_READ_BUDGET`, and only when `safe`.
pub(super) fn retry_moved_read<T>(safe: bool, read: impl FnMut() -> Result<T, &'static str>) -> Result<T, &'static str> {
    retry_moved_read_within(safe, MOVED_READ_BUDGET, read)
}

pub(super) fn retry_moved_read_within<T>(
    safe: bool,
    budget: Duration,
    mut read: impl FnMut() -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let started = Instant::now();
    let attempts = if safe { MOVED_READ_ATTEMPTS } else { 1 };
    let mut outcome = read();
    for attempt in 1..attempts {
        // Owner, 9 Nov 2026 (1.1.40/1.1.41): at boot the account session is
        // restored a few seconds in, while slow first reads (models 10.5 s,
        // usage 2.5 s) run; each lost that one race and answered 503, and Your
        // AIs showed its connections as reconnecting. The first re-read is
        // always made; the budget only stops a read that keeps losing.
        if !matches!(outcome, Err("state_changed")) || attempt > 1 && started.elapsed() >= budget {
            break;
        }
        // A brief pause lets a burst of state frames (a streaming agent) pass.
        std::thread::sleep(Duration::from_millis(10 * attempt as u64));
        outcome = read();
    }
    outcome
}

async fn blocking_permit(native: &NativeRoutesConfig) -> Result<tokio::sync::OwnedSemaphorePermit, &'static str> {
    tokio::time::timeout(CAPACITY_WAIT, native.blocking.clone().acquire_owned())
        .await
        .map_err(|_| "native_capacity_timeout")?
        .map_err(|_| "native_internal")
}

/// Only a pre-session route can proceed without a session. A sign-out
/// uses the value from before its own fence, while the jar still holds it.
fn extension_session(
    ctx: &Arc<ProxyContext>,
    admitted: &Admitted,
    action: &str,
) -> Result<Option<(AdmittedSession, cookies::SessionCookieContext)>, &'static str> {
    let native = ctx
        .http_ingress
        .as_deref()
        .and_then(HttpIngress::native_routes)
        .ok_or("native_internal")?;
    let now_ms = cookies::now_ms();
    let snapshot = match admitted {
        Admitted::PreSession => return Ok(None),
        Admitted::Revoking(before) => {
            let current = ctx.jar.native_snapshot(now_ms);
            match (before, current) {
                (Some((_, before, false)), Some((_, now, _))) if *before == now => {}
                (None, _) => return Err("session_absent"),
                (Some((_, _, true)), _) => return Err("session_fenced"),
                _ => return Err("state_changed"),
            }
            before.clone()
        }
        Admitted::Session => ctx.jar.native_snapshot(now_ms),
        Admitted::MutatingSession(pinned) => {
            let current = ctx.jar.native_snapshot(now_ms);
            if current.as_ref().map(|(_, epoch, _)| epoch.mutation_id()) != *pinned {
                return Err("native_session_changed");
            }
            current
        }
    };
    let Some((cookie, before, fenced)) = snapshot else {
        return Err("session_absent");
    };
    if fenced {
        return Err("session_fenced");
    }
    if matches!(admitted, Admitted::Revoking(_)) && action == "auth.logout" {
        return session::withdrawal(&native.session, &cookie, now_ms).map(|target| Some((target, before)));
    }
    let session = match session::admit_live(&native.session, &cookie, now_ms, native.live.get().map(|live| &**live)) {
        session::Admission::Admit(admitted) => admitted,
        session::Admission::Relay(reason) => return Err(reason),
    };
    let now = cookies::now_ms();
    if session.expires_at_ms <= now as i64 || !matches!(ctx.jar.native_snapshot(now),
        Some((_, current, fenced)) if current == before && (!fenced || matches!(admitted, Admitted::Revoking(_)))) {
        return Err("state_changed");
    }
    Ok(Some((session, before)))
}

fn stream_session(
    ctx: &Arc<ProxyContext>,
    session: &AdmittedSession,
    before: cookies::SessionCookieContext,
) -> extensions::StreamSession {
    let ctx = ctx.clone();
    let expected = session.clone();
    Arc::new(move |check| {
        use extensions::StreamCheck;
        let now = cookies::now_ms();
        let Some((cookie, epoch, false)) = ctx.jar.native_snapshot(now) else { return false };
        if epoch != before { return false; }
        let Some(native) = ctx.http_ingress.as_deref().and_then(HttpIngress::native_routes) else { return false };
        let live = native.live.get().map(|live| &**live);
        let valid = match check {
            StreamCheck::Authorize => matches!(session::admit_live(&native.session, &cookie, now, live),
                session::Admission::Admit(current) if current == expected),
            StreamCheck::Continuity | StreamCheck::Ready => {
                // The revocation mirror is a file. Let the proxy continue
                // polling its other requests when this read needs the disk.
                let local = || session::observe(&native.session, &cookie, now, live, check == StreamCheck::Ready)
                    .is_some_and(|seen| seen.matches(&expected));
                if tokio::runtime::Handle::try_current().is_ok_and(|handle|
                    handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
                {
                    tokio::task::block_in_place(local)
                } else {
                    local()
                }
            }
        };
        let finish = cookies::now_ms();
        valid && expected.expires_at_ms > finish as i64 &&
            matches!(ctx.jar.native_snapshot(finish), Some((_, current, false)) if current == before)
    })
}

/// Session, authorization, the domain call and the re-check after it, in the
/// order Node's route would observe them.
fn answer_blocking(
    ctx: &ProxyContext,
    matched: RouteMatch,
    uri: &Uri,
) -> Result<(envelope::DomainResponse, bool), &'static str> {
    let native = ctx
        .http_ingress
        .as_deref()
        .and_then(HttpIngress::native_routes)
        .ok_or("native_internal")?;
    let now = SystemTime::now();
    let now_ms = cookies::now_ms();
    let snapshot = ctx.jar.native_snapshot(now_ms);
    let session = if matched.route.requires_session() {
        let Some((cookie, _, fenced)) = snapshot.as_ref() else {
            return Err("session_absent");
        };
        if *fenced {
            return Err("session_fenced");
        }
        match session::admit_live(&native.session, cookie, now_ms, native.live.get().map(|live| &**live)) {
            session::Admission::Admit(admitted) => Some(admitted),
            session::Admission::Relay(reason) => return Err(reason),
        }
    } else {
        None
    };
    if let Some(admitted) = session.as_ref() {
        let finish = cookies::now_ms();
        if admitted.expires_at_ms <= finish as i64 || ctx.jar.native_snapshot(finish) != snapshot {
            return Err("state_changed");
        }
        routes::authorize(&matched, admitted, uri)?;
    }
    let live = native
        .live
        .get()
        .cloned()
        .unwrap_or_else(|| live_state::register_for(&ctx.proxy_origin));
    #[cfg(feature = "native-route-test-hooks")]
    if let Some(before) = native.before_domain_call {
        before(matched.route);
    }
    let (response, used) = domain(native, &matched, session.as_ref(), uri, &live, now)?;
    // Node would have read the jar and its own state once; answer only if
    // neither moved while the domain call ran.
    let after = ctx.jar.native_snapshot(cookies::now_ms());
    let same_jar = match (&snapshot, &after) {
        (None, None) => true,
        (Some((_, before, _)), Some((_, now, fenced))) => before == now && !fenced,
        _ => false,
    };
    let reread_at = Instant::now();
    let same_state = used.iter().all(|(key, seq)| {
        live.read(*key, reread_at)
            .is_some_and(|read| read.seq == *seq)
    });
    if !same_jar || !same_state {
        return Err("state_changed");
    }
    // Health is credentialed exactly when the relay would carry the jar cookie.
    Ok((response, session.is_some() || snapshot.is_some()))
}

fn domain(
    native: &NativeRoutesConfig,
    matched: &RouteMatch,
    session: Option<&AdmittedSession>,
    uri: &Uri,
    live: &LiveStateRegister,
    now: SystemTime,
) -> Result<(envelope::DomainResponse, Vec<(LiveKey, u64)>), &'static str> {
    if kernel_client::PHASE_2.contains(&matched.route) {
        let session = session.ok_or("session_absent")?;
        return kernel_client::serve(matched, session, uri, &native.kernels, live, now);
    }
    domains::serve(matched, session, &native.domains, live, now)
}

fn relay(native: &NativeRoutesConfig, route: NativeRoute, reason: &'static str) {
    relay_named(native, route.path(), reason);
}

fn relay_named(native: &NativeRoutesConfig, route: &'static str, reason: &'static str) {
    native.relays.record(reason);
    if native.relays.log_due(route, reason, Instant::now()) {
        crate::logging::info(
            "native_route_unavailable",
            Some(serde_json::json!({"route": route, "reason": reason})),
        );
    }
}

/// The route's name in the answer counters.
pub fn route_key(route: NativeRoute) -> &'static str {
    match route {
        NativeRoute::Health => "health",
        NativeRoute::VisualFrame => "visual_frame",
        NativeRoute::PageFrame => "page_frame",
        NativeRoute::ThirdPartyNotices => "third_party_notices",
        NativeRoute::FeatureFlags => "feature_flags",
        NativeRoute::StudioUiState => "studio_ui_state",
        NativeRoute::AiUsage => "ai_usage",
        NativeRoute::Profile => "profile",
        NativeRoute::ReleaseHistory => "release_history",
        NativeRoute::Models => "models",
    }
}

#[cfg(test)]
#[path = "native_refusal_tests.rs"]
mod refusal_tests;
