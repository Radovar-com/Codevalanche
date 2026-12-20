//! Browser producer adapter on the existing signed lifecycle lane. The caller
//! has already passed its HMAC/generation gate; identity still comes from jar.
use super::{browser::AdmittedProducer, cookies::SessionCookieJar, ProxyContext};
use codevalanche_browser_runtime::{
    BrowserAuthority, BrowserRequest, PreviewLaunch, PRODUCER_GENERATION_HEADER,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};

const MAX_BODY: usize = 262_144;
const MAX_WIRE_BODY: usize = MAX_BODY * 2 + 4096;
const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const MAX_WIRE_RESPONSE: usize = MAX_RESPONSE * 2 + 1024;
const MAX_CACHED_BYTES: usize = MAX_WIRE_RESPONSE * 2;
const MAX_OPERATIONS: usize = 512;
const RETENTION: Duration = Duration::from_secs(120);
type Answer = (u16, Value);
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BrowserHandoffRequest {
    pub generation: String,
    pub kind: HandoffKind,
    pub operation_id: uuid::Uuid,
    pub payload: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_json: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HandoffKind {
    Launch,
    PreviewCommand,
}
struct Flight {
    digest: [u8; 32],
    mutation_id: uuid::Uuid,
    result: Mutex<Option<Answer>>,
    ready: Condvar,
    started: Instant,
}
type Key = (usize, String, uuid::Uuid);
static REGISTRY: OnceLock<Mutex<HashMap<usize, Weak<ProxyContext>>>> = OnceLock::new();
static OPERATIONS: OnceLock<Mutex<HashMap<Key, Arc<Flight>>>> = OnceLock::new();
type LaunchKey = (usize, String, String, String);
struct LaunchRevision {
    revision: u64,
    digest: [u8; 32],
    launch_id: String,
    authority: Weak<BrowserAuthority>,
}
#[derive(Default)]
struct ProducerState {
    launches: HashMap<LaunchKey, LaunchRevision>,
    authorities: HashMap<String, HashMap<usize, Weak<BrowserAuthority>>>,
    retired: HashMap<String, Instant>,
}
static PRODUCERS: OnceLock<Mutex<ProducerState>> = OnceLock::new();
fn producers() -> &'static Mutex<ProducerState> {
    PRODUCERS.get_or_init(Default::default)
}
fn is_retired(state: &ProducerState, generation: &str) -> bool {
    state
        .retired
        .get(generation)
        .is_some_and(|at| at.elapsed() < Duration::from_secs(300))
}
fn retired(generation: &str) -> bool {
    is_retired(
        &producers().lock().unwrap_or_else(|p| p.into_inner()),
        generation,
    )
}
/// Registration and retirement share a fence. A command that is already past
/// this fence is cancelled by the authority's own producer-generation marker.
fn admit_authority(generation: &str, authority: &Arc<BrowserAuthority>) -> Result<(), Answer> {
    let mut state = producers().lock().unwrap_or_else(|p| p.into_inner());
    if is_retired(&state, generation) {
        return Err(refusal(403, "backend_generation_stale"));
    }
    let key = Arc::as_ptr(authority) as usize;
    if !state
        .authorities
        .get(generation)
        .is_some_and(|values| values.contains_key(&key))
        && state.authorities.values().map(HashMap::len).sum::<usize>() >= 4096
    {
        return Err(refusal(503, "browser_handoff_busy"));
    }
    state
        .authorities
        .entry(generation.to_owned())
        .or_default()
        .insert(key, Arc::downgrade(authority));
    Ok(())
}
/// Withdraw only capabilities and launches admitted for this signed producer.
/// The authority also checks the current launch ID before withdrawing it.
pub(crate) fn retire_generation(generation: &str) {
    let (launches, authorities) = {
        let mut state = producers().lock().unwrap_or_else(|p| p.into_inner());
        state
            .retired
            .retain(|_, at| at.elapsed() < Duration::from_secs(300));
        state.retired.insert(generation.into(), Instant::now());
        let authorities = state.authorities.remove(generation).unwrap_or_default();
        let launches = state
            .launches
            .iter()
            .filter(|(key, _)| key.1 == generation)
            .map(|(key, value)| {
                (
                    key.2.clone(),
                    key.3.clone(),
                    value.launch_id.clone(),
                    value.authority.clone(),
                )
            })
            .collect::<Vec<_>>();
        state.launches.retain(|key, _| key.1 != generation);
        (launches, authorities)
    };
    // Cancellation can dispose browser processes; never retain the adapter's
    // state lock while calling back into an authority.
    for authority in authorities
        .into_values()
        .filter_map(|authority| authority.upgrade())
    {
        authority.retire_producer_generation(generation);
    }
    for (tenant, workspace, launch, authority) in launches {
        if let Some(authority) = authority.upgrade() {
            authority.retire_launch(&tenant, &workspace, &launch);
        }
    }
}
fn registry() -> &'static Mutex<HashMap<usize, Weak<ProxyContext>>> {
    REGISTRY.get_or_init(Default::default)
}
fn operations() -> &'static Mutex<HashMap<Key, Arc<Flight>>> {
    OPERATIONS.get_or_init(Default::default)
}
pub(super) fn register(context: &Arc<ProxyContext>) {
    let mut entries = registry().lock().unwrap_or_else(|p| p.into_inner());
    entries.retain(|_, v| v.strong_count() > 0);
    entries.insert(Arc::as_ptr(&context.jar) as usize, Arc::downgrade(context));
    operations()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .retain(|key, _| entries.contains_key(&key.0));
    let mut state = producers().lock().unwrap_or_else(|p| p.into_inner());
    state
        .launches
        .retain(|_, value| value.authority.strong_count() > 0);
    state.authorities.retain(|_, values| {
        values.retain(|_, value| value.strong_count() > 0);
        !values.is_empty()
    });
}
fn refusal(status: u16, error: &str) -> Answer {
    (status, json!({"ok":false,"error":error}))
}
fn browser_answer(answer: codevalanche_browser_runtime::BrowserAnswer) -> Answer {
    if answer.body.len() > MAX_RESPONSE {
        return refusal(502, "browser_handoff_response_too_large");
    }
    if let Ok(body) = serde_json::from_slice::<Value>(&answer.body) {
        return if body.is_object() {
            (answer.status, body)
        } else {
            refusal(502, "browser_handoff_response_unknown")
        };
    }
    // JSON permits escaped, unpaired UTF-16 units in page strings. Carry the
    // validated JSON text through the signed envelope without scalar coercion.
    let Ok(raw) = serde_json::from_slice::<Box<serde_json::value::RawValue>>(&answer.body) else {
        return refusal(502, "browser_handoff_response_unknown");
    };
    if !raw.get().starts_with('{') {
        return refusal(502, "browser_handoff_response_unknown");
    }
    (answer.status, json!({"browserRawJson": raw.get()}))
}
/// Encode a browser receipt once, preserving raw page strings on the wire.
/// The private control handler has already authenticated and correlated it.
pub(super) fn response_body(answer: &Value) -> String {
    let ordinary = || answer.to_string();
    let (Some(raw), Some(operation)) = (
        answer["browserRawJson"].as_str(),
        answer["operationId"].as_str(),
    ) else {
        return ordinary();
    };
    let Some(fields) = codevalanche_browser_runtime::parse_fields(raw) else {
        return ordinary();
    };
    if let Some(present) = fields.get("operationId") {
        if serde_json::from_str::<Value>(present.get()).ok().as_ref() != Some(&json!(operation)) {
            return json!({"ok":false,"error":"browser_handoff_response_unknown","operationId":operation}).to_string();
        }
    }
    let operation = serde_json::value::RawValue::from_string(json!(operation).to_string())
        .expect("operation JSON");
    codevalanche_browser_runtime::replace_json_object_field(raw, "operationId", &operation)
        .unwrap_or_else(ordinary)
}
/// Called exclusively after BackendLifecycleControl's signature and generation
/// verification. Repeated operation IDs return one committed native result.
pub(crate) fn dispatch(jar: Arc<SessionCookieJar>, value: &Value) -> Answer {
    let wire_limit = if value.get("payloadJson").is_some() {
        MAX_WIRE_BODY
    } else {
        MAX_BODY
    };
    if serde_json::to_vec(value).map_or(true, |v| v.len() > wire_limit) {
        return refusal(413, "browser_handoff_body_too_large");
    }
    let request: BrowserHandoffRequest = match serde_json::from_value(value.clone()) {
        Ok(v) => v,
        Err(_) => return refusal(400, "browser_handoff_request_invalid"),
    };
    if let Err(answer) = validate_raw_payload(&request) {
        return answer;
    }
    let operation = request.operation_id.to_string();
    let mut answer = dispatch_valid(jar, request);
    answer.1["operationId"] = json!(operation);
    answer
}
fn validate_raw_payload(request: &BrowserHandoffRequest) -> Result<(), Answer> {
    let Some(raw) = &request.payload_json else {
        return Ok(());
    };
    if !matches!(request.kind, HandoffKind::PreviewCommand) || request.payload.len() != 3 {
        return Err(refusal(400, "browser_handoff_request_invalid"));
    }
    let Some(fields) = codevalanche_browser_runtime::parse_fields(raw) else {
        return Err(refusal(400, "browser_handoff_request_invalid"));
    };
    for key in ["action", "workspaceId", "expectedSubject"] {
        let projected = fields
            .get(key)
            .and_then(|v| serde_json::from_str::<Value>(v.get()).ok());
        if projected.as_ref() != request.payload.get(key) || projected.is_none() {
            return Err(refusal(400, "browser_handoff_request_invalid"));
        }
    }
    // Measure the logical message, before the private carrier doubles escaping.
    let empty = json!({"action":"browserHandoff","request":{"generation":request.generation,"kind":request.kind,"operationId":request.operation_id,"payload":{}}});
    let overhead = serde_json::to_vec(&empty).expect("logical envelope").len() - 2;
    if raw.len().saturating_add(overhead) > MAX_BODY {
        return Err(refusal(413, "browser_handoff_body_too_large"));
    }
    Ok(())
}
fn dispatch_valid(jar: Arc<SessionCookieJar>, request: BrowserHandoffRequest) -> Answer {
    if retired(&request.generation) {
        return refusal(403, "backend_generation_stale");
    }
    let Some((_, session_context)) = jar.current_bound(super::cookies::now_ms()) else {
        return refusal(401, "browser_handoff_session_missing");
    };
    // Verified credential renewal preserves the logical session mutation ID;
    // ordinary adoption, replacement and logout still revoke old receipts.
    let mutation_id = session_context.mutation_id();
    let context = registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&(Arc::as_ptr(&jar) as usize))
        .and_then(Weak::upgrade);
    let Some(context) = context else {
        return refusal(503, "browser_handoff_unavailable");
    };
    let Some(browser) = &context.browser else {
        return refusal(503, "browser_handoff_unavailable");
    };
    let admitted = match browser.admit_producer(&jar, &context.proxy_origin) {
        Ok(v) => v,
        Err(a) => return browser_answer(a),
    };
    let subject = admitted.subject();
    let expected = request
        .payload
        .get("expectedSubject")
        .and_then(Value::as_object);
    if !expected.is_some_and(|s| {
        s.len() == 2
            && s.get("tenantId").and_then(Value::as_str) == Some(subject.tenant_id.as_str())
            && s.get("userId").and_then(Value::as_str) == Some(subject.user_id.as_str())
    }) {
        return refusal(403, "browser_handoff_subject_changed");
    }
    if jar
        .current_bound(super::cookies::now_ms())
        .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
    {
        return refusal(401, "browser_session_changed");
    }
    let digest: [u8; 32] =
        Sha256::digest(serde_json::to_vec(&request).expect("handoff JSON")).into();
    let key = (
        Arc::as_ptr(&jar) as usize,
        request.generation.clone(),
        request.operation_id,
    );
    let (flight, owner) = {
        let mut cache = operations().lock().unwrap_or_else(|p| p.into_inner());
        cache.retain(|_, f| {
            f.started.elapsed() < RETENTION
                || f.result.lock().unwrap_or_else(|p| p.into_inner()).is_none()
        });
        if let Some(flight) = cache.get(&key) {
            if flight.digest != digest {
                return refusal(409, "browser_handoff_operation_conflict");
            }
            if flight.mutation_id != mutation_id {
                return refusal(401, "browser_session_changed");
            }
            (flight.clone(), false)
        } else {
            if cache.len() >= MAX_OPERATIONS {
                return refusal(503, "browser_handoff_busy");
            }
            let flight = Arc::new(Flight {
                digest,
                mutation_id,
                result: Mutex::new(None),
                ready: Condvar::new(),
                started: Instant::now(),
            });
            cache.insert(key.clone(), flight.clone());
            (flight, true)
        }
    };
    if !owner {
        let mut result = flight.result.lock().unwrap_or_else(|p| p.into_inner());
        while result.is_none() {
            if retired(&request.generation) {
                return refusal(403, "backend_generation_stale");
            }
            if jar
                .current_bound(super::cookies::now_ms())
                .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
            {
                return refusal(401, "browser_session_changed");
            }
            if flight.started.elapsed() > Duration::from_secs(60) {
                return refusal(504, "browser_handoff_wait_timeout");
            }
            let waited = flight
                .ready
                .wait_timeout(result, Duration::from_millis(20))
                .unwrap_or_else(|p| p.into_inner());
            result = waited.0;
        }
        if retired(&request.generation) {
            return refusal(403, "backend_generation_stale");
        }
        if jar
            .current_bound(super::cookies::now_ms())
            .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
        {
            return refusal(401, "browser_session_changed");
        }
        return result.as_ref().unwrap().clone();
    }
    let answer = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        execute(&context, &jar, admitted, mutation_id, &request)
    }))
    .unwrap_or_else(|_| refusal(503, "browser_handoff_unavailable"));
    let answer = if retired(&request.generation) {
        refusal(403, "backend_generation_stale")
    } else if jar
        .current_bound(super::cookies::now_ms())
        .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
    {
        refusal(401, "browser_session_changed")
    } else {
        answer
    };
    let wire_limit = if answer.1.get("browserRawJson").is_some() {
        MAX_WIRE_RESPONSE
    } else {
        MAX_RESPONSE
    };
    let answer = if serde_json::to_vec(&answer.1).map_or(true, |b| b.len() > wire_limit) {
        refusal(502, "browser_handoff_response_too_large")
    } else {
        answer
    };
    *flight.result.lock().unwrap_or_else(|p| p.into_inner()) = Some(answer.clone());
    flight.ready.notify_all();
    let cache = operations().lock().unwrap_or_else(|p| p.into_inner());
    let mut done: Vec<_> = cache
        .iter()
        .filter_map(|(key, f)| {
            f.result.lock().ok().and_then(|r| {
                r.as_ref().map(|a| {
                    (
                        key.clone(),
                        f.started,
                        serde_json::to_vec(&a.1).map_or(0, |v| v.len()),
                    )
                })
            })
        })
        .collect();
    done.sort_by_key(|(_, time, _)| *time);
    let mut bytes: usize = done.iter().map(|(_, _, n)| n).sum();
    for (key, _, size) in done {
        if bytes <= MAX_CACHED_BYTES {
            break;
        }
        if let Some(flight) = cache.get(&key) {
            *flight.result.lock().unwrap_or_else(|p| p.into_inner()) =
                Some(refusal(409, "browser_handoff_result_evicted"));
        }
        bytes = bytes.saturating_sub(size);
    }
    answer
}
fn execute(
    context: &ProxyContext,
    jar: &Arc<SessionCookieJar>,
    admitted: AdmittedProducer,
    mutation_id: uuid::Uuid,
    request: &BrowserHandoffRequest,
) -> Answer {
    if retired(&request.generation) {
        return refusal(403, "backend_generation_stale");
    }
    let browser = context.browser.as_ref().expect("resolved browser");
    let subject = admitted.subject().clone();
    let payload = &request.payload;
    let Some(workspace) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|v| valid_workspace(v))
    else {
        return refusal(400, "browser_handoff_workspace_invalid");
    };
    match request.kind {
        HandoffKind::Launch => {
            if payload.keys().any(|k| {
                ![
                    "workspaceId",
                    "launchId",
                    "url",
                    "status",
                    "expectedSubject",
                    "launchRevision",
                ]
                .contains(&k.as_str())
            }) {
                return refusal(400, "browser_handoff_launch_invalid");
            }
            if let Err(answer) = browser.authorize_published_launch(&admitted, workspace) {
                return browser_answer(answer);
            }
            let launch = payload
                .get("launchId")
                .and_then(Value::as_str)
                .filter(|v| uuid::Uuid::parse_str(v).is_ok());
            let status = payload.get("status").and_then(Value::as_str).unwrap_or("");
            if launch.is_none()
                || ![
                    "idle",
                    "installing",
                    "starting",
                    "running",
                    "stopped",
                    "failed",
                ]
                .contains(&status)
            {
                return refusal(400, "browser_handoff_launch_invalid");
            }
            let url = payload.get("url").and_then(Value::as_str).unwrap_or("");
            if status == "running" && !local_preview(url) {
                return refusal(400, "browser_handoff_launch_url_invalid");
            }
            let Some(revision) = payload
                .get("launchRevision")
                .and_then(Value::as_u64)
                .filter(|v| *v > 0 && *v <= 9_007_199_254_740_991)
            else {
                return refusal(400, "browser_handoff_launch_revision_invalid");
            };
            if jar
                .current_bound(super::cookies::now_ms())
                .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
            {
                return refusal(401, "browser_session_changed");
            }
            let launch_key = (
                Arc::as_ptr(jar) as usize,
                request.generation.clone(),
                subject.tenant_id.clone(),
                workspace.to_owned(),
            );
            let launch_digest: [u8; 32] = Sha256::digest(serde_json::to_vec(&json!({"workspaceId":workspace,"launchId":launch,"status":status,"url":url,"launchRevision":revision})).expect("launch JSON")).into();
            let authority = browser.authority();
            if let Err(answer) = admit_authority(&request.generation, &authority) {
                return answer;
            }
            let mut state = producers().lock().unwrap_or_else(|p| p.into_inner());
            if is_retired(&state, &request.generation) {
                return refusal(403, "backend_generation_stale");
            }
            let revisions = &mut state.launches;
            if let Some(previous) = revisions.get(&launch_key) {
                if revision < previous.revision
                    || (revision == previous.revision && previous.digest != launch_digest)
                {
                    return (
                        409,
                        json!({"ok":false,"error":"browser_launch_changed","code":"BrowserNavigationChanged"}),
                    );
                }
            }
            if !revisions.contains_key(&launch_key) && revisions.len() >= 4096 {
                return refusal(503, "browser_handoff_busy");
            }
            if jar
                .current_bound(super::cookies::now_ms())
                .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
            {
                return refusal(401, "browser_session_changed");
            }
            authority.publish_launch(PreviewLaunch {
                tenant_id: subject.tenant_id.clone(),
                workspace_id: workspace.to_owned(),
                launch_id: launch.unwrap().to_owned(),
                url: url.to_owned(),
                status: status.to_owned(),
            });
            if jar
                .current_bound(super::cookies::now_ms())
                .is_none_or(|(_, current)| current.mutation_id() != mutation_id)
            {
                authority.retire_launch(&subject.tenant_id, workspace, launch.unwrap());
                return refusal(401, "browser_session_changed");
            }
            revisions.insert(
                launch_key,
                LaunchRevision {
                    revision,
                    digest: launch_digest,
                    launch_id: launch.unwrap().to_owned(),
                    authority: Arc::downgrade(&authority),
                },
            );
            (200, json!({"ok":true}))
        }
        HandoffKind::PreviewCommand => {
            let mut body = payload.clone();
            body.remove("expectedSubject");
            let action = body.get("action").and_then(Value::as_str).unwrap_or("");
            if ![
                "observe",
                "screenshot",
                "click",
                "hover",
                "scroll",
                "drag",
                "type",
                "press",
                "navigate",
                "history",
                "dispose",
                "cancel",
                "human_control",
                "consent_open",
            ]
            .contains(&action)
            {
                return refusal(400, "browser_handoff_action_invalid");
            }
            let authority = browser.authority();
            if let Err(answer) = admit_authority(&request.generation, &authority) {
                return answer;
            }
            browser_answer(
                browser.producer_answer_admitted(
                    jar.clone(),
                    &context.proxy_origin,
                    admitted,
                    BrowserRequest {
                        method: "POST".into(),
                        path: "/api/codevalanche-desktop/browser/preview".into(),
                        query: vec![],
                        headers: vec![
                            ("x-browser-workspace-policy".into(), "1".into()),
                            (
                                PRODUCER_GENERATION_HEADER.into(),
                                request.generation.clone(),
                            ),
                        ],
                        body: request
                            .payload_json
                            .as_ref()
                            .map(|raw| raw.as_bytes().to_vec())
                            .unwrap_or_else(|| serde_json::to_vec(&body).expect("handoff body")),
                        subject,
                        app_origin: context.proxy_origin.clone(),
                    },
                ),
            )
        }
    }
}
fn valid_workspace(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 128
        && v.bytes().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && v.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        && !v.ends_with('.')
}
fn local_preview(v: &str) -> bool {
    let Ok(url) = url::Url::parse(v) else {
        return false;
    };
    url.scheme() == "http"
        && matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
        )
        && url.port_or_known_default().is_some_and(|p| p > 0)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}
