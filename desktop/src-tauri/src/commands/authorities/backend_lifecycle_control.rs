//! Narrow private adapter to the existing update Arc; no activity state lives here.
use super::{update::UpdateAuthorityImpl, update_backend_operations::{OperationRequest,
    PrefixCacheQuiescenceReceipt, PrefixCacheWriterAdmission}};
use crate::proxy::http_ingress::live_state::{self, LiveStateRegister};
use hmac::{Hmac, Mac};
use http::HeaderMap;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

pub(crate) const CALLBACK_PATH: &str = "/__codevalanche_native/run-lifecycle/v1";
pub(crate) const BOOTSTRAP_PATH: &str = "/api/codevalanche-desktop/backend-lifecycle/bootstrap";
pub(crate) const SIGNATURE_HEADER: &str = "x-codevalanche-backend-signature";
pub(crate) const RESPONSE_SIGNATURE_HEADER: &str = "x-codevalanche-backend-response-signature";
/// A `spawnProcess` carries the harness child's whole environment plus its
/// argv, which on a developer machine is well past 16 KiB; the first cut's
/// limit refused the owner's runs on 0.2.7717 as
/// "backend_lifecycle_request_invalid" with nothing logged. Mirrors
/// CODEVALANCHE_DESKTOP_BACKEND_LIFECYCLE_MAX_REQUEST_BYTES in
/// lib/desktop/codevalancheDesktopBackendLifecycleClient.ts.
pub(crate) const MAX_BODY_BYTES: usize = 262_144;
pub(crate) const MAX_BROWSER_WIRE_BODY_BYTES: usize = MAX_BODY_BYTES * 2 + 4096;
const SIGNING_DOMAIN: &[u8] = b"codevalanche-backend-lifecycle-v1\0";
const RESPONSE_DOMAIN: &[u8] = b"codevalanche-backend-lifecycle-response-v1\0";

struct GenerationCapability {
    generation: String,
    key: [u8; 32],
    /// Astra 131: the proxy's live-state register, readable only while this capability is current.
    live: Arc<LiveStateRegister>,
}
// Rotation, retirement, stop and every supervisor exit or spawn drop the capability.
impl Drop for GenerationCapability {
    fn drop(&mut self) { self.live.end_generation(&self.generation); }
}

#[derive(Clone)]
struct QueueWakeConfig {
    sidecar_origin:String,launch_token:String,admission_secret:String,
    session_jar:Arc<crate::proxy::cookies::SessionCookieJar>,
    revision:uuid::Uuid,
}

const PROMPT_QUEUE_WAKE_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);
const WAKE_OUTCOME_LOG_WINDOW: std::time::Duration = std::time::Duration::from_secs(60);

/// #87 (BUGURI-LIVE, 11 Oct 2026): three overnight ticks answered after the 2 s
/// budget and the host said nothing anywhere. A wake that does not deliver a
/// tick is logged with how long it took and why, one line per occurrence but at
/// most one per outcome per minute; the next line counts what that held back.
#[derive(Default)]
struct WakeOutcomeLog {
    logged_at: Option<std::time::Instant>,
    held_back: u64,
    #[cfg(test)]
    lines: Vec<Value>,
}

pub(crate) struct BackendLifecycleControl {
    update: Arc<UpdateAuthorityImpl>,
    capability: Mutex<Option<GenerationCapability>>,
    ordinal: AtomicU64,
    latest_native_event: AtomicU64,
    stopped: AtomicBool,
    native_process_identity: Mutex<Option<uuid::Uuid>>,
    pending_containment: Mutex<std::collections::BTreeMap<uuid::Uuid, crate::contained_process::ContainmentReceipt>>,
    queue_wake:Mutex<Option<QueueWakeConfig>>,
    run_notifier:Mutex<Option<RunNotifier>>,
    wake_outcomes:Mutex<std::collections::BTreeMap<&'static str, WakeOutcomeLog>>,
}

/// #92 (owner, 11 Oct 2026): where a run-lifecycle phone notification goes —
/// the app shell authority's `publish_run_notification`, which decides.
pub(crate) type RunNotifier = Arc<dyn Fn(&Value) -> Value + Send + Sync>;

// The closed list of messages the backend may send, in its own file.
include!("backend_lifecycle_control_messages.rs");

fn refusal(error: &str) -> Value {
    json!({"ok":false,"error":error})
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn signature_bytes(value: &str) -> Option<Vec<u8>> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&value[i..i + 2], 16).ok())
        .collect()
}

impl BackendLifecycleControl {
    /// One bounded bootstrap transaction. A lost install response is retried with
    /// the identical instance/ordinal/capability, never by rotating a new generation.
    pub fn bootstrap_sidecar(&self, callback_origin: &str, sidecar_origin: &str, launch_token: &str, admission_secret: &str) -> Result<String, &'static str> {
        self.bootstrap_sidecar_for_event(None, callback_origin, sidecar_origin, launch_token, admission_secret)
    }

    pub fn bootstrap_sidecar_for_event(&self, event: Option<u64>, callback_origin: &str, sidecar_origin: &str, launch_token: &str, admission_secret: &str) -> Result<String, &'static str> {
        use std::time::Duration;
        if !self.event_is_current(event) { return Err("backend_bootstrap_generation_changed"); }
        let exchange = |body: &Value| super::sidecar_http::request_private_json(sidecar_origin, BOOTSTRAP_PATH, body, launch_token, admission_secret, None, Some(Duration::from_secs(2)));
        let challenge = exchange(&json!({"action":"challenge"})).map_err(|_| "backend_bootstrap_challenge_unknown")?;
        if challenge.status != 200 || challenge.body.as_ref().and_then(|body| body.get("ok")).and_then(Value::as_bool) != Some(true) { return Err("backend_bootstrap_challenge_refused"); }
        let instance = challenge.body.as_ref().and_then(|body| body.get("instanceId")).and_then(Value::as_str).filter(|id| uuid::Uuid::parse_str(id).is_ok()).ok_or("backend_bootstrap_instance_invalid")?;
        let mut install = self.rotate_generation_for_event(event, callback_origin)?;
        install["action"] = json!("install"); install["instanceId"] = json!(instance);
        let generation = install["sidecarGeneration"].as_str().expect("native generation").to_owned();
        for _ in 0..2 {
            if !self.event_is_current(event) { return Err("backend_bootstrap_generation_changed"); }
            match exchange(&install) {
                Ok(response) if response.status == 200 && response.body.as_ref().and_then(|body| body.get("ok")).and_then(Value::as_bool) == Some(true) && response.body.as_ref().and_then(|body| body.get("sidecarGeneration")).and_then(Value::as_str) == Some(generation.as_str()) => {
                    let cell = self.capability.lock().map_err(|_| "backend_lifecycle_unavailable")?;
                    if !self.event_is_current(event) || !cell.as_ref().is_some_and(|current| current.generation == generation) { return Err("backend_bootstrap_generation_changed"); }
                    return Ok(generation);
                },
                Ok(response) if matches!(response.status, 400 | 401 | 403 | 409) => return Err("backend_bootstrap_install_refused"),
                _ => {},
            }
        }
        Err("backend_bootstrap_install_unknown")
    }
    pub fn sign_response(&self, status: u16, request: &[u8], response: &[u8]) -> Option<String> {
        use sha2::Digest;
        let cell = self.capability.lock().ok()?;
        let capability = cell.as_ref()?;
        let mut mac = Hmac::<Sha256>::new_from_slice(&capability.key).ok()?;
        mac.update(RESPONSE_DOMAIN);
        mac.update(&status.to_be_bytes());
        mac.update(&Sha256::digest(request));
        mac.update(response);
        Some(hex(&mac.finalize().into_bytes()))
    }
    pub fn new(update: Arc<UpdateAuthorityImpl>) -> Self {
        Self {
            update,
            capability: Mutex::new(None),
            ordinal: AtomicU64::new(0),
            latest_native_event: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
            native_process_identity: Mutex::new(None),
            pending_containment: Mutex::new(Default::default()),
            queue_wake:Mutex::new(None),
            run_notifier:Mutex::new(None),
            wake_outcomes:Mutex::new(Default::default()),
        }
    }

    pub(crate) fn configure_run_notifications(&self, notifier: RunNotifier) -> bool {
        let Ok(mut cell) = self.run_notifier.lock() else { return false };
        *cell = Some(notifier);
        true
    }

    pub(crate) fn configure_prompt_queue_wake(&self,sidecar_origin:String,launch_token:String,admission_secret:String,session_jar:Arc<crate::proxy::cookies::SessionCookieJar>)->bool{
        let Ok(mut config)=self.queue_wake.lock()else{return false};
        *config=Some(QueueWakeConfig {sidecar_origin,launch_token,admission_secret,session_jar,revision:uuid::Uuid::new_v4()});true
    }
    /// Uses the existing current native private configuration, never returns
    /// credentials and never goes through the browser/session-cookie proxy.
    pub(crate) fn observe_update_idle(&self) -> Result<Value, &'static str> {
        if self.stopped.load(Ordering::Acquire) { return Err("update_activity_unavailable"); }
        let event=self.latest_native_event.load(Ordering::Acquire);
        let ordinal=self.ordinal.load(Ordering::Acquire);
        let config = self.queue_wake.lock().map_err(|_| "update_activity_unavailable")?
            .clone().ok_or("update_activity_unavailable")?;
        // Every refusal is named in main.log (27 Nov 2026: drum-40 refused
        // silently and the cause had to be read out of the code).
        let refused = |reason: &str, detail: Value| {
            crate::logging::info("update idle census refused", Some(json!({ "reason": reason, "detail": detail })));
            "update_activity_unavailable"
        };
        let response = super::sidecar_http::request_private_get_json(
            &config.sidecar_origin, "/api/codevalanche-desktop/update/idle",
            &config.launch_token, &config.admission_secret,
            Some(std::time::Duration::from_millis(800)),
        ).map_err(|error| refused("transport", json!(error.code())))?;
        if self.stopped.load(Ordering::Acquire)
            || self.latest_native_event.load(Ordering::Acquire)!=event
            || self.ordinal.load(Ordering::Acquire)!=ordinal
            || !self.queue_wake.lock().map_err(|_| "update_activity_unavailable")?
                .as_ref().is_some_and(|current|current.revision==config.revision) {
            return Err(refused("generation_changed", Value::Null));
        }
        if response.status != 200 {
            let error = response.body.as_ref().and_then(|body| body.get("error")).cloned().unwrap_or(Value::Null);
            return Err(refused("status", json!({ "status": response.status, "error": error })));
        }
        response.body.ok_or_else(|| refused("body_missing", Value::Null))
    }
    pub(crate) fn wake_prompt_queue(&self,wake_id:&str)->Value{
        let config=match self.queue_wake.lock(){Ok(config)=>config.clone(),Err(_)=>None};
        let Some(config)=config else{return refusal("prompt_queue_native_wake_unavailable")};
        let sign_in_required = || json!({"ok":false,"error":"prompt_queue_authenticated_session_required","dispatchPauseReason":"session_expired"});
        // The same native jar used by account admission, read at every wake.
        // No Node-supplied principal, path or cookie can enter this request.
        let Some((cookie, _, false)) = config.session_jar.native_snapshot(crate::proxy::cookies::now_ms()) else {
            // No principal can wake a private queue. Its UI derives the same
            // wait from the session, including before any workspace can be read.
            return sign_in_required();
        };
        let started=std::time::Instant::now();
        let response=super::sidecar_http::request_private_json(&config.sidecar_origin,"/api/codevalanche-desktop/prompt-queue/tick",
            &json!({"wakeId":wake_id}),&config.launch_token,&config.admission_secret,Some(&cookie),Some(PROMPT_QUEUE_WAKE_BUDGET));
        let response=match response{Ok(response)=>response,Err(error)=>return self.wake_refusal("prompt_queue_native_wake_unknown",started,&format!("{error:?}"))};
        for cookie in &response.set_cookies {let _=config.session_jar.adopt_set_cookie(cookie,crate::proxy::cookies::now_ms());}
        if response.status == 401 && response.body.as_ref().and_then(|body| body["error"].as_str())
            == Some(codevalanche_agent_runtime::workspace::queue_tick::SESSION_EXPIRED_REFUSAL) {
            return sign_in_required();
        }
        if response.status!=200||response.body.as_ref().and_then(|body|body.get("ok")).and_then(Value::as_bool)!=Some(true){
            return self.wake_refusal("prompt_queue_authenticated_tick_refused",started,&format!("http_{}",response.status));
        }
        json!({"ok":true,"wakeId":wake_id})
    }

    /// #87: the refusal, after logging it through the shell's own `main.log`.
    fn wake_refusal(&self,code:&'static str,started:std::time::Instant,cause:&str)->Value{
        let now=std::time::Instant::now();
        if let Some(details)=self.note_wake_outcome(code,now.saturating_duration_since(started),cause,now){crate::logging::warn(code,Some(details));}
        refusal(code)
    }

    /// The line to log for this occurrence, or None while its outcome's window is still open.
    fn note_wake_outcome(&self,code:&'static str,elapsed:std::time::Duration,cause:&str,now:std::time::Instant)->Option<Value>{
        let mut outcomes=self.wake_outcomes.lock().ok()?;
        let outcome=outcomes.entry(code).or_default();
        if outcome.logged_at.is_some_and(|at|now.saturating_duration_since(at)<WAKE_OUTCOME_LOG_WINDOW){outcome.held_back+=1;return None;}
        outcome.logged_at=Some(now);
        let millis=|duration:std::time::Duration|u64::try_from(duration.as_millis()).unwrap_or(u64::MAX);
        // A Windows read timeout can fire one timer tick early (1999 ms measured under load): the transport's word decides.
        let over_budget=cause=="Timeout"||elapsed>=PROMPT_QUEUE_WAKE_BUDGET;
        let details=json!({"elapsedMs":millis(elapsed),"budgetMs":millis(PROMPT_QUEUE_WAKE_BUDGET),"overBudget":over_budget,
            "cause":cause,"heldBack":std::mem::take(&mut outcome.held_back)});
        #[cfg(test)]
        outcome.lines.push(details.clone());
        Some(details)
    }

    /// Native registration/restart only. Deliver this value with request_private_json
    /// using the existing launch-token + admission-secret factors. Never expose it
    /// through host invoke, status, logs, env or a renderer response.
    pub fn rotate_generation(&self, callback_origin: &str) -> Result<Value, &'static str> {
        self.rotate_generation_for_event(None, callback_origin)
    }

    fn event_is_current(&self, event: Option<u64>) -> bool {
        !self.stopped.load(Ordering::Acquire) && event.is_none_or(|expected| self.latest_native_event.load(Ordering::Acquire) == expected)
    }

    /// Called only from the existing native supervisor's monotonic publication.
    /// It revokes old callbacks before scheduling any new bootstrap I/O.
    pub fn observe_native_event(&self, sequence: u64, ready: bool) -> bool {
        self.observe_event(sequence, ready, None)
    }

    pub fn observe_native_process_event(&self, event: crate::sidecar_supervisor::NativeSidecarLifecycleEvent) -> bool {
        // A delayed certificate remains valid for its immutable old job identity;
        // processing it must not revoke a newer, unrelated capability.
        if let Some(receipt) = event.containment {
            if let Ok(mut pending) = self.pending_containment.lock() { pending.insert(receipt.identity(), receipt); }
        }
        self.retry_pending_containment();
        self.observe_event(event.sequence, event.ready && event.process_identity.is_some(), event.process_identity)
    }

    fn retry_pending_containment(&self) {
        let Ok(mut pending) = self.pending_containment.lock() else { return; };
        pending.retain(|_, receipt| {
            let result = self.update.record_backend_containment(receipt);
            let failed = result.get("ok").and_then(Value::as_bool) != Some(true);
            if failed { crate::logging::warn("backend_containment_reconciliation_pending", Some(json!({"error":result.get("error")}))); }
            failed
        });
    }

    fn observe_event(&self, sequence: u64, ready: bool, identity: Option<uuid::Uuid>) -> bool {
        let Ok(mut cell) = self.capability.lock() else { return false; };
        if self.stopped.load(Ordering::Acquire) || sequence <= self.latest_native_event.load(Ordering::Acquire) { return false; }
        self.latest_native_event.store(sequence, Ordering::Release);
        let Ok(mut process_identity) = self.native_process_identity.lock() else { return false; };
        *process_identity = identity;
        let browser_generation = if let Some(current) = cell.take() { let _ = self.update.retire_backend_generation(&current.generation); Some(current.generation.clone()) } else { None };
        drop(process_identity); drop(cell);
        if let Some(generation)=browser_generation { crate::proxy::browser_handoff::retire_generation(&generation); }
        ready
    }

    pub fn stop(&self) {
        let Ok(mut cell) = self.capability.lock() else { return; };
        self.stopped.store(true, Ordering::Release);
        let browser_generation = if let Some(current) = cell.take() { let _ = self.update.stop_backend_generation(&current.generation); Some(current.generation.clone()) } else { None };
        drop(cell);
        if let Some(generation)=browser_generation { crate::proxy::browser_handoff::retire_generation(&generation); }
    }

    fn rotate_generation_for_event(&self, event: Option<u64>, callback_origin: &str) -> Result<Value, &'static str> {
        let origin =
            url::Url::parse(callback_origin).map_err(|_| "backend_callback_origin_invalid")?;
        if origin.scheme() != "http"
            || origin.port().is_none()
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !matches!(origin.host(),Some(url::Host::Ipv4(ip)) if ip.is_loopback())
        {
            return Err("backend_callback_origin_invalid");
        }
        let mut cell = self
            .capability
            .lock()
            .map_err(|_| "backend_lifecycle_unavailable")?;
        if !self.event_is_current(event) { return Err("backend_bootstrap_generation_changed"); }
        let ordinal = self.ordinal.load(Ordering::Relaxed).checked_add(1)
            .filter(|value| *value <= 9_007_199_254_740_991).ok_or("backend_generation_ordinal_exhausted")?;
        let generation = uuid::Uuid::new_v4().to_string();
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        let identity = *self.native_process_identity.lock().map_err(|_| "backend_lifecycle_unavailable")?;
        let response = self.update.register_backend_generation_for_process(&generation, identity);
        if response.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err("backend_generation_registration_failed");
        }
        let mut bootstrap = json!({"protocolVersion":1,"callbackOrigin":callback_origin,"sidecarGeneration":generation,"generationOrdinal":ordinal,"capability":hex(&key)});
        self.ordinal.store(ordinal, Ordering::Release);
        let browser_generation = cell.as_ref().map(|current|current.generation.clone());
        let live = live_state::register_for(callback_origin); live.begin_generation(&generation);
        // Node publishes its live state only to a proxy that answers native routes from it.
        if live.read_by_proxy() { bootstrap["liveState"] = json!(true); }
        *cell = Some(GenerationCapability { generation, key, live });
        drop(cell);
        if let Some(generation)=browser_generation { crate::proxy::browser_handoff::retire_generation(&generation); }
        self.retry_pending_containment();
        Ok(bootstrap)
    }

    pub fn retire_generation(&self, generation: &str) -> Value {
        let Ok(mut cell) = self.capability.lock() else {return refusal("backend_lifecycle_unavailable");};
        if !cell.as_ref().is_some_and(|current| current.generation == generation) {return json!({"ok":true});}
        let result = self.update.retire_backend_generation(generation);
        let retired=result.get("ok").and_then(Value::as_bool) == Some(true);
        if retired { *cell = None; }
        drop(cell);
        if retired { crate::proxy::browser_handoff::retire_generation(generation); }
        result
    }

    pub fn handle(
        &self,
        method: &str,
        path_and_query: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> (u16, Value) {
        if path_and_query != CALLBACK_PATH {
            return (404, refusal("backend_lifecycle_route_invalid"));
        }
        if method != "POST" {
            return (405, refusal("backend_lifecycle_method_invalid"));
        }
        // A browser, proxy cookie, host capability or launch-token is never a
        // substitute for this generation's purpose-specific body signature.
        for name in [
            "origin",
            "referer",
            "cookie",
            crate::proxy::HOST_CAPABILITY_HEADER,
            crate::proxy::policy::LAUNCH_TOKEN_HEADER,
            crate::proxy::policy::ADMISSION_HEADER,
        ] {
            if headers.contains_key(name) {
                return (403, refusal("backend_lifecycle_caller_invalid"));
            }
        }
        if body.len() > MAX_BODY_BYTES {
            let carrier = body.len() <= MAX_BROWSER_WIRE_BODY_BYTES
                && serde_json::from_slice::<Value>(body).is_ok_and(|value| {
                    value["action"] == "browserHandoff"
                        && value["request"]["kind"] == "previewCommand"
                        && value["request"]["payloadJson"].is_string()
                });
            if !carrier {
                return (413, refusal("backend_lifecycle_body_too_large"));
            }
        }
        if headers.get_all(SIGNATURE_HEADER).iter().count() != 1 {
            return (403, refusal("backend_lifecycle_signature_invalid"));
        }
        let Some(signature) = headers
            .get(SIGNATURE_HEADER)
            .and_then(|h| h.to_str().ok())
            .and_then(signature_bytes)
        else {
            return (403, refusal("backend_lifecycle_signature_invalid"));
        };
        let Ok(cell) = self.capability.lock() else {
            return (503, refusal("backend_lifecycle_unavailable"));
        };
        let Some(capability) = cell.as_ref() else {
            return (503, refusal("backend_lifecycle_not_ready"));
        };
        let mut mac = Hmac::<Sha256>::new_from_slice(&capability.key).expect("fixed-size HMAC key");
        mac.update(SIGNING_DOMAIN);
        mac.update(body);
        // An unsigned body is nobody's: it never touches the live-state register.
        if mac.verify_slice(&signature).is_err() {
            return (403, refusal("backend_lifecycle_signature_invalid"));
        }
        let capability_generation=capability.generation.clone();
        let live=capability.live.clone();
        drop(cell);
        // Live-state fences/settles/leases: the register itself; FN-7 account custody: the shell's.
        if let Some(answer)=live.handle_callback(body,std::time::Instant::now()){return answer;}
        if let Some(answer)=crate::fn7_auth::custody_relay::handle(body,&capability_generation){return answer;}
        self.retry_pending_containment();
        let message: ControlMessage = match serde_json::from_slice(body) {
            Ok(message) => message,
            Err(error) => {
                // The serde message names a field or a type, never a value; the
                // body is never logged. Without this line a refusal here was
                // indistinguishable from the sidecar's own size refusal.
                crate::logging::warn(
                    "backend lifecycle request rejected as invalid",
                    Some(serde_json::json!({
                        "bodyBytes": body.len(),
                        "reason": error.to_string().chars().take(200).collect::<String>(),
                    })),
                );
                return (400, refusal("backend_lifecycle_request_invalid"));
            }
        };
        let changes_activity = matches!(&message, ControlMessage::Operation { .. }
            | ControlMessage::SettleUnpublished { .. }
            | ControlMessage::SettleContained { .. } | ControlMessage::SettleCurrent { .. }
            | ControlMessage::SpawnProcess { .. } | ControlMessage::CancelProcess { .. }
            | ControlMessage::SealPrefixCacheCutover { .. }
            | ControlMessage::SettlePrefixCacheLease { .. });
        let response = match message {
            ControlMessage::BrowserHandoff { request } => {
                if request.generation != capability_generation {
                    return (403, refusal("backend_generation_stale"));
                }
                let config = match self.queue_wake.lock() {
                    Ok(value) => value.clone(),
                    Err(_) => None,
                };
                let Some(config) = config else {
                    return (
                        503,
                        json!({"ok":false,"error":"browser_handoff_unavailable","operationId":request.operation_id}),
                    );
                };
                let request = match serde_json::to_value(request) {
                    Ok(value) => value,
                    Err(_) => return (400, refusal("browser_handoff_request_invalid")),
                };
                return crate::proxy::browser_handoff::dispatch(config.session_jar, &request);
            }
            ControlMessage::ListUnpublished { protocol_version, generation, request_id, after } => {
                if protocol_version != 1 || generation != capability_generation { return (403, refusal("backend_generation_stale")); }
                let mut response = self.update.unpublished_backend_operations(&generation, after.as_ref());
                response["requestId"] = json!(request_id);
                response
            },
            ControlMessage::SettleUnpublished { request } => {
                if request.generation != capability_generation { return (403, refusal("backend_generation_stale")); }
                self.update.settle_unpublished_backend_operation(&request)
            },
            ControlMessage::WakePromptQueue {protocol_version,generation,wake_id}=>{
                if protocol_version!=1||generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                if uuid::Uuid::parse_str(&wake_id).is_err(){return (400,refusal("prompt_queue_wake_invalid"));}
                self.wake_prompt_queue(&wake_id)
            },
            ControlMessage::PublishRunNotification { protocol_version, generation, event, event_id, run_id, workspace_id, conversation_id, approval_id, title, body, projects_run } => {
                if protocol_version != 1 || generation != capability_generation { return (403, refusal("backend_generation_stale")); }
                let notifier = match self.run_notifier.lock() { Ok(cell) => cell.clone(), Err(_) => None };
                let Some(notifier) = notifier else { return (409, refusal("run_notification_unavailable")) };
                let mut notification = json!({"event":event,"eventId":event_id,"runId":run_id,"title":title,"body":body});
                for (key, value) in [("workspaceId", workspace_id), ("conversationId", conversation_id), ("approvalId", approval_id)] {
                    if let Some(value) = value { notification[key] = Value::String(value); }
                }
                if projects_run { notification["projectsRun"] = Value::Bool(true); }
                notifier(&notification)
            },
            ControlMessage::PrepareTurnCustody {request}=>{
                if request.generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.prepare_turn_custody(&request)
            },
            ControlMessage::AttachTurnCustody {request}=>{
                if request.generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.attach_turn_custody(&request)
            },
            ControlMessage::ProveTurnCustody {generation,request_id:_,workspace_root,turn_id,binding,seal_current,permit_nonce}=>{
                let request=super::update::agent_turn_custody_control::ProveRequest{workspace_root,turn_id,binding,seal_current,permit_nonce};
                if generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.prove_turn_custody(&request)
            },
            ControlMessage::SpawnProcess {request}=>{
                if request.generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.spawn_backend_process(&request)
            },
            ControlMessage::ProcessIo {request}=>{
                if request.generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.backend_process_io(&request)
            },
            ControlMessage::CancelProcess {request}=>{
                if request.generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.cancel_backend_process(&request)
            },
            ControlMessage::SettleContained { request } => {
                if request.generation != capability_generation { return (403, refusal("backend_generation_stale")); }
                self.update.settle_contained_backend_operation(&request)
            }
            ControlMessage::SettleCurrent {request}=>{
                if request.generation!=capability_generation{return (403,refusal("backend_generation_stale"));}
                self.update.settle_current_backend_operation(&request)
            },
            ControlMessage::Operation { request } => {
                if request.generation != capability_generation {
                    return (403, refusal("backend_generation_stale"));
                }
                self.update.apply_backend_operation(&request)
            }
            ControlMessage::SealPrefixCacheCutover { request } => {
                if request.generation != capability_generation {
                    return (403, refusal("backend_generation_stale"));
                }
                let _ = request;
                self.update.reject_untrusted_prefix_cache_cutover()
            }
            ControlMessage::AdmitPrefixCacheWriter { request } => {
                if request.generation != capability_generation {
                    return (403, refusal("backend_generation_stale"));
                }
                self.update.admit_prefix_cache_writer(&request)
            }
            ControlMessage::SettlePrefixCacheLease { request } => {
                if request.generation != capability_generation {
                    return (403, refusal("backend_generation_stale"));
                }
                self.update.settle_prefix_cache_lease(&request)
            }
            ControlMessage::ValidateExecution {
                protocol_version,
                generation,
                operation_id,
                permit_nonce,
                run_id,
                request_sha256,
                validation_challenge,
            } => {
                if uuid::Uuid::parse_str(&validation_challenge).is_err() {
                    return (400, refusal("backend_validation_challenge_invalid"));
                }
                if protocol_version != 1 || generation != capability_generation {
                    return (403, refusal("backend_generation_stale"));
                }
                if self.update.validate_backend_execution(
                    &generation,
                    &operation_id,
                    &permit_nonce,
                    &run_id,
                    &request_sha256,
                ) {
                    json!({"ok":true,"validationChallenge":validation_challenge})
                } else {
                    refusal("backend_execution_permit_not_live")
                }
            }
        };
        if changes_activity { self.update.notify_backend_activity(); }
        (
            if response.get("ok").and_then(Value::as_bool) == Some(true) {
                200
            } else {
                409
            },
            response,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_handoff_retains_signature_generation_and_caller_gates() {
        let c = control();
        let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let mut message = json!({"action":"browserHandoff","request":{"generation":b["sidecarGeneration"],"kind":"previewCommand","operationId":uuid::Uuid::new_v4(),"payload":{"workspaceId":"cws_fixture","action":"observe","expectedSubject":{"tenantId":"fixture","userId":"fixture"}}}});
        let body = serde_json::to_vec(&message).unwrap();
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &HeaderMap::new(), &body).1["error"],
            "backend_lifecycle_signature_invalid"
        );
        let mut hostile = headers(&b, &body);
        hostile.insert("cookie", "codevalanche_session=forged".parse().unwrap());
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &hostile, &body).1["error"],
            "backend_lifecycle_caller_invalid"
        );
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &headers(&b, &body), &body)
                .1["error"],
            "browser_handoff_unavailable"
        );
        message["request"]["generation"] = json!(uuid::Uuid::new_v4());
        let stale = serde_json::to_vec(&message).unwrap();
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &headers(&b, &stale), &stale)
                .1["error"],
            "backend_generation_stale"
        );
        message["request"]["generation"] = b["sidecarGeneration"].clone();
        message["request"]["operationId"] = json!("invalid");
        let invalid = serde_json::to_vec(&message).unwrap();
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &headers(&b, &invalid), &invalid)
                .0,
            400
        );
    }
    #[test]
    fn u05_queue_wake_is_fixed_and_reads_the_current_native_cookie_jar(){
        use std::io::{BufRead,Read,Write};use std::net::TcpListener;use std::time::{Duration,Instant};
        let listener=TcpListener::bind("127.0.0.1:0").unwrap();let origin=format!("http://{}",listener.local_addr().unwrap());listener.set_nonblocking(true).unwrap();
        let server=std::thread::spawn(move||{
            let deadline=Instant::now()+Duration::from_secs(5);let mut cookies=Vec::new();
            while cookies.len()<2 {
                let (mut socket,_)=match listener.accept(){Ok(value)=>value,Err(error)if error.kind()==std::io::ErrorKind::WouldBlock=>{assert!(Instant::now()<deadline);std::thread::sleep(Duration::from_millis(5));continue;},Err(error)=>panic!("{error}")};
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();let mut reader=std::io::BufReader::new(socket.try_clone().unwrap());let mut line=String::new();reader.read_line(&mut line).unwrap();
                assert!(line.starts_with("POST /api/codevalanche-desktop/prompt-queue/tick HTTP/1.1"));let mut headers=String::new();let mut length=0;
                loop{line.clear();reader.read_line(&mut line).unwrap();if line=="\r\n"{break;}if let Some(value)=line.to_ascii_lowercase().strip_prefix("content-length:"){length=value.trim().parse::<usize>().unwrap();}headers.push_str(&line);}
                let mut body=vec![0;length];reader.read_exact(&mut body).unwrap();let body:Value=serde_json::from_slice(&body).unwrap();assert_eq!(body.as_object().unwrap().len(),1);assert!(body["wakeId"].is_string());
                assert!(headers.contains("x-codevalanche-desktop-launch-token: native-launch-token"));assert!(headers.contains("x-codevalanche-desktop-admission: native-admission-secret"));
                cookies.push(headers.lines().find(|line|line.to_ascii_lowercase().starts_with("cookie:")).unwrap().to_owned());
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}").unwrap();
            }
            cookies
        });
        let control=control();let bootstrap=control.rotate_generation("http://127.0.0.1:4567").unwrap();
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
        control.configure_prompt_queue_wake(origin,"native-launch-token".into(),"native-admission-secret".into(),jar.clone());
        let message=json!({"action":"wakePromptQueue","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"wakeId":uuid::Uuid::new_v4().to_string()});
        let body=serde_json::to_vec(&message).unwrap();
        let absent=control.handle("POST",CALLBACK_PATH,&headers(&bootstrap,&body),&body).1;
        assert_eq!(absent["error"],"prompt_queue_authenticated_session_required");
        assert_eq!(absent["dispatchPauseReason"],"session_expired");
        let mut forged=message.clone();forged["actor"]=json!("forbidden");let forged=serde_json::to_vec(&forged).unwrap();assert_eq!(control.handle("POST",CALLBACK_PATH,&headers(&bootstrap,&forged),&forged).0,400);
        for token in ["opaque-session-one","opaque-session-two"] {
            assert!(jar.adopt_set_cookie(&format!("codevalanche_session={token}; Path=/; Max-Age=3600"),crate::proxy::cookies::now_ms()));
            let response=control.handle("POST",CALLBACK_PATH,&headers(&bootstrap,&body),&body);assert_eq!(response.0,200);assert_eq!(response.1["wakeId"],message["wakeId"]);assert!(!response.1.to_string().contains(token));
        }
        jar.adopt_set_cookie("codevalanche_session=; Max-Age=0",crate::proxy::cookies::now_ms());assert_eq!(control.handle("POST",CALLBACK_PATH,&headers(&bootstrap,&body),&body).1["error"],"prompt_queue_authenticated_session_required");
        let cookies=server.join().unwrap();assert!(cookies[0].contains("opaque-session-one"));assert!(cookies[1].contains("opaque-session-two"));
    }
    /// #87 (BUGURI-LIVE, 11 Oct 2026): three overnight ticks answered after the
    /// host's 2 s budget (2160-2670 ms) and the host said nothing anywhere.
    #[test]
    fn u87_a_wake_past_the_budget_is_logged_with_its_duration(){
        use std::io::{Read,Write};use std::net::TcpListener;use std::time::Duration;
        let listener=TcpListener::bind("127.0.0.1:0").unwrap();let origin=format!("http://{}",listener.local_addr().unwrap());
        // The tick answers only after the host has hung up, however late the host
        // gets to its read under load: it never answers inside the budget.
        let server=std::thread::spawn(move||{
            let (mut socket,_)=listener.accept().unwrap();let mut request=[0u8;4096];let _=socket.read(&mut request);
            socket.set_read_timeout(Some(Duration::from_secs(10))).unwrap();let _=socket.read(&mut request);
            let _=socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}");
        });
        let control=control();let bootstrap=control.rotate_generation("http://127.0.0.1:4567").unwrap();
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
        assert!(jar.adopt_set_cookie("codevalanche_session=opaque-session; Path=/; Max-Age=3600",crate::proxy::cookies::now_ms()));
        control.configure_prompt_queue_wake(origin,"native-launch-token".into(),"native-admission-secret".into(),jar);
        let body=serde_json::to_vec(&json!({"action":"wakePromptQueue","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"wakeId":uuid::Uuid::new_v4().to_string()})).unwrap();
        assert_eq!(control.handle("POST",CALLBACK_PATH,&headers(&bootstrap,&body),&body).1["error"],"prompt_queue_native_wake_unknown");
        server.join().unwrap();
        let outcomes=control.wake_outcomes.lock().unwrap();let lines=&outcomes["prompt_queue_native_wake_unknown"].lines;
        assert_eq!(lines.len(),1,"one line for the one occurrence: {lines:?}");
        // The OS read timer may fire one tick early (1999 ms seen under load); that is still the budget spent.
        assert!(lines[0]["elapsedMs"].as_u64().unwrap()>=1950,"{}",lines[0]);
        assert_eq!((lines[0]["budgetMs"].clone(),lines[0]["overBudget"].clone(),lines[0]["cause"].clone()),(json!(2000),json!(true),json!("Timeout")));
    }
    #[test]
    fn u87_wake_outcome_lines_are_rate_limited_per_outcome_and_count_what_they_held_back(){
        use std::time::{Duration,Instant};
        let c=control();let t0=Instant::now();let unknown="prompt_queue_native_wake_unknown";
        let first=c.note_wake_outcome(unknown,Duration::from_millis(2160),"Timeout",t0).unwrap();
        assert_eq!((first["elapsedMs"].clone(),first["overBudget"].clone(),first["heldBack"].clone()),(json!(2160),json!(true),json!(0)));
        assert!(c.note_wake_outcome(unknown,Duration::from_millis(2580),"Timeout",t0+Duration::from_secs(1)).is_none());
        assert!(c.note_wake_outcome(unknown,Duration::from_millis(2670),"Timeout",t0+Duration::from_secs(59)).is_none());
        assert!(c.note_wake_outcome("prompt_queue_authenticated_tick_refused",Duration::from_millis(12),"http_409",t0+Duration::from_secs(2)).is_some(),
            "another outcome has its own window");
        let next=c.note_wake_outcome(unknown,Duration::from_millis(40),"TransportFailed",t0+Duration::from_secs(61)).unwrap();
        assert_eq!((next["heldBack"].clone(),next["overBudget"].clone(),next["cause"].clone()),(json!(2),json!(false),json!("TransportFailed")));
        let early=c.note_wake_outcome(unknown,Duration::from_millis(1999),"Timeout",t0+Duration::from_secs(122)).unwrap();
        assert_eq!(early["overBudget"],true,"a read timer that fired a tick early is still a wake past its budget");
    }
    #[cfg(windows)]
    #[test]
    fn u05_delayed_receipt_retries_registration_and_never_revokes_a_newer_capability() {
        use std::time::Duration;
        let node=std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
        let root=tempfile::tempdir().unwrap();
        let environment=crate::contained_process::test_child_environment();
        let mut child=crate::contained_process::spawn_contained(&node,&["-e".into(),"setInterval(()=>{},1000)".into()],root.path(),&environment).unwrap();
        let receipt=child.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
        let update=Arc::new(UpdateAuthorityImpl::new(super::super::update::UpdateConfig {proxy_origin:String::new(),user_data_path:Default::default(),current_version:"fixture".into(),handoff:None}));
        let control=BackendLifecycleControl::new(update.clone());
        let event=crate::sidecar_supervisor::NativeSidecarLifecycleEvent {sequence:10,ready:false,process_identity:Some(receipt.identity()),containment:Some(receipt)};
        assert!(!control.observe_native_process_event(event));
        assert_eq!(control.pending_containment.lock().unwrap().len(),1,"typed receipt survives an unmatched registration");
        assert_eq!(update.register_backend_generation_for_process("old-generation",Some(receipt.identity()))["ok"],true);
        control.retry_pending_containment();assert!(control.pending_containment.lock().unwrap().is_empty());
        assert!(control.observe_native_process_event(crate::sidecar_supervisor::NativeSidecarLifecycleEvent {sequence:20,ready:true,process_identity:Some(uuid::Uuid::new_v4()),containment:None}));
        control.rotate_generation_for_event(Some(20),"http://127.0.0.1:4567").unwrap();
        let signature=control.sign_response(200,b"request",b"response");assert!(signature.is_some());
        assert!(!control.observe_native_process_event(event));
        assert_eq!(control.sign_response(200,b"request",b"response"),signature);
    }
    #[test]
    fn u05_validation_requires_a_well_formed_freshness_challenge() {
        let c = control();
        let bootstrap = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let mut message = json!({"action":"validateExecution","protocolVersion":1,
            "generation":bootstrap["sidecarGeneration"],"operationId":"fixture-op",
            "permitNonce":"fixture-nonce","runId":"fixture-run","requestSha256":"a".repeat(64)});
        let body = serde_json::to_vec(&message).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &body), &body).0, 400);
        message["validationChallenge"] = json!("not-a-uuid");
        let body = serde_json::to_vec(&message).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &body), &body).1["error"], "backend_validation_challenge_invalid");
        message["validationChallenge"] = json!(uuid::Uuid::new_v4().to_string());
        let body = serde_json::to_vec(&message).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &body), &body).1["error"], "backend_execution_permit_not_live");
    }
    #[cfg(not(windows))]
    #[test]
    fn prefix_cache_signed_admission_fails_closed_without_windows_directory_durability() {
        let c = control();
        c.update.set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
        let bootstrap = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let generation = bootstrap["sidecarGeneration"].as_str().unwrap();
        let root = tempfile::tempdir().unwrap();
        let cache_root = root.path().join("cache");
        std::fs::create_dir(&cache_root).unwrap();
        let lease_directory = root.path().join("cache.lock").join("requests");
        let trusted: PrefixCacheQuiescenceReceipt = serde_json::from_value(json!({
            "protocolVersion":1,"generation":generation,"cacheRootIdentitySha256":"1".repeat(64),
            "packageIdentitySha256":"2".repeat(64),"supportedImageSha256":["2".repeat(64)],
            "protocolSha256":"3".repeat(64),"anchorIdentitySha256":"4".repeat(64),
            "liveWriterPids":[],"rawWritersInFlight":0,"cacheRoot":cache_root,
            "leaseDirectory":lease_directory
        })).unwrap();
        let untrusted_seal = serde_json::to_vec(&json!({
            "action":"sealPrefixCacheCutover","request":trusted
        })).unwrap();
        let untrusted = c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &untrusted_seal), &untrusted_seal);
        assert_eq!(untrusted.0, 409);
        assert_eq!(untrusted.1["error"], "prefix_cache_trusted_quiescence_required");
        assert_eq!(c.update.seal_prefix_cache_cutover(&trusted)["ok"], true);
        let request = serde_json::to_vec(&json!({"action":"admitPrefixCacheWriter","request":{
            "protocolVersion":1,"generation":generation,"cacheRootIdentitySha256":"1".repeat(64),
            "packageIdentitySha256":"2".repeat(64),"protocolSha256":"3".repeat(64),
            "anchorIdentitySha256":"4".repeat(64),"operationId":"linux-prefix-operation"}})).unwrap();
        let denied = c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &request), &request);
        assert_eq!(denied.0, 409, "{denied:?}");
        assert_eq!(denied.1["ok"], false);
        assert_eq!(denied.1["error"], "prefix_cache_lease_unsupported");
        assert!(denied.1.get("requestLeaseId").is_none());
        let mut stale: Value = serde_json::from_slice(&request).unwrap();
        stale["request"]["generation"] = json!(uuid::Uuid::new_v4().to_string());
        let stale = serde_json::to_vec(&stale).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &stale), &stale).0, 403);
    }

    #[cfg(windows)]
    #[test]
    fn prefix_cache_cutover_and_admission_use_the_signed_generation_lane() {
        let c = control();
        c.update.set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
        let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let generation = b["sidecarGeneration"].as_str().unwrap();
        let root = tempfile::tempdir().unwrap();
        let cache_root = root.path().join("cache"); std::fs::create_dir(&cache_root).unwrap();
        let lease_directory = std::path::PathBuf::from(format!("{}.lock", cache_root.to_string_lossy())).join("requests");
        let seal_value = json!({"action":"sealPrefixCacheCutover","request":{
            "protocolVersion":1,"generation":generation,"cacheRootIdentitySha256":"1".repeat(64),
            "packageIdentitySha256":"2".repeat(64),"supportedImageSha256":["2".repeat(64)],
            "protocolSha256":"3".repeat(64),"anchorIdentitySha256":"4".repeat(64),
            "liveWriterPids":[],"rawWritersInFlight":0,"cacheRoot":cache_root,
            "leaseDirectory":lease_directory}});
        let seal = serde_json::to_vec(&seal_value).unwrap();
        let untrusted = c.handle("POST", CALLBACK_PATH, &headers(&b, &seal), &seal);
        assert_eq!(untrusted.0, 409);
        assert_eq!(untrusted.1["error"], "prefix_cache_trusted_quiescence_required");
        let trusted: PrefixCacheQuiescenceReceipt =
            serde_json::from_value(seal_value["request"].clone()).unwrap();
        assert_eq!(c.update.seal_prefix_cache_cutover(&trusted)["ok"], true);
        let admit = serde_json::to_vec(&json!({"action":"admitPrefixCacheWriter","request":{
            "protocolVersion":1,"generation":generation,"cacheRootIdentitySha256":"1".repeat(64),
            "packageIdentitySha256":"2".repeat(64),"protocolSha256":"3".repeat(64),
            "anchorIdentitySha256":"4".repeat(64),"operationId":"prefix-operation"}})).unwrap();
        let admitted = c.handle("POST", CALLBACK_PATH, &headers(&b, &admit), &admit);
        assert_eq!(admitted.0, 200);
        assert!(admitted.1["requestLeaseId"].is_string());
        assert!(admitted.1["requestLeaseDigest"].is_string());
        let settle = serde_json::to_vec(&json!({"action":"settlePrefixCacheLease","request":{
            "generation":generation,"operationId":"prefix-operation",
            "requestLeaseId":admitted.1["requestLeaseId"],
            "requestLeaseDigest":admitted.1["requestLeaseDigest"],
            "transactionReceiptSha256":"9".repeat(64)}})).unwrap();
        let settled = c.handle("POST", CALLBACK_PATH, &headers(&b, &settle), &settle);
        assert_eq!(settled.0, 200); assert_eq!(settled.1["settled"], true);
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&b, &settle), &settle), settled);
        let mut stale: Value = serde_json::from_slice(&admit).unwrap();
        stale["request"]["generation"] = json!(uuid::Uuid::new_v4().to_string());
        let stale = serde_json::to_vec(&stale).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&b, &stale), &stale).0, 403);
    }
    #[test]
    fn u05_native_event_order_prevents_late_ready_or_exit_from_replacing_current_capability() {
        let c = control();
        assert!(c.observe_native_event(1, true));
        let old = c.rotate_generation_for_event(Some(1), "http://127.0.0.1:12345").unwrap();
        assert!(!c.observe_native_event(2, false));
        assert!(!c.observe_native_event(1, true));
        assert_eq!(c.rotate_generation_for_event(Some(1), "http://127.0.0.1:12345").unwrap_err(), "backend_bootstrap_generation_changed");
        assert!(c.observe_native_event(3, true));
        let current = c.rotate_generation_for_event(Some(3), "http://127.0.0.1:12345").unwrap();
        assert!(!c.observe_native_event(2, false));
        let body = envelope(current["sidecarGeneration"].as_str().unwrap());
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&current, &body), &body).0, 200);
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&old, &body), &body).0, 403);
    }
    #[test]
    fn u05_native_shutdown_revokes_control_and_prevents_late_bootstrap() {
        let c = control(); let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        c.stop();
        assert!(!c.observe_native_event(99, true));
        assert_eq!(c.rotate_generation("http://127.0.0.1:12345").unwrap_err(), "backend_bootstrap_generation_changed");
        let body = envelope(b["sidecarGeneration"].as_str().unwrap());
        assert_ne!(c.handle("POST", CALLBACK_PATH, &headers(&b, &body), &body).0, 200);
    }
    /// 21 Oct 2026: the sidecar tags a Projects run's notification and the
    /// closed message refused the tag, so no Projects run reached the phone.
    #[test]
    fn a_projects_run_notification_is_accepted_and_keeps_its_tag(){
        let control=control();let bootstrap=control.rotate_generation("http://127.0.0.1:4567").unwrap();
        let seen=Arc::new(Mutex::new(Vec::<Value>::new()));let sink=seen.clone();
        assert!(control.configure_run_notifications(Arc::new(move|notification:&Value|{sink.lock().unwrap().push(notification.clone());json!({"ok":true})})));
        let mut message=json!({"action":"publishRunNotification","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"event":"failure",
            "eventId":"codevalanche-run-failed:run_1","runId":"run_1","workspaceId":"ws_1","title":"Rularea a eșuat","body":"Deschide Codevalanche."});
        for projects in [false,true] {
            if projects { message["projectsRun"]=json!(true); }
            let body=serde_json::to_vec(&message).unwrap();
            assert_eq!(control.handle("POST",CALLBACK_PATH,&headers(&bootstrap,&body),&body).0,200);
        }
        let seen=seen.lock().unwrap();
        assert_eq!(seen[0].get("projectsRun"),None);
        assert_eq!(seen[1]["projectsRun"],json!(true));
    }
    fn control() -> BackendLifecycleControl {
        BackendLifecycleControl::new(Arc::new(UpdateAuthorityImpl::new(
            super::super::update::UpdateConfig {
                proxy_origin: String::new(),
                user_data_path: Default::default(),
                current_version: "fixture".into(),
                handoff: None,
            },
        )))
    }
    fn envelope(generation: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({"action":"operation","request":{"protocolVersion":1,"generation":generation,"operationId":"op-a","sequence":0,"command":{"method":"reserve","scope":{"tenantId":"tenant","userId":"user","workspaceId":"workspace","conversationId":"conversation","origin":"queue","admissionRequestId":"admission","requestSha256":"a".repeat(64)}}}})).unwrap()
    }
    fn headers(bootstrap: &Value, body: &[u8]) -> HeaderMap {
        let key = signature_bytes(bootstrap["capability"].as_str().unwrap()).unwrap();
        let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
        mac.update(SIGNING_DOMAIN);
        mac.update(body);
        let mut headers = HeaderMap::new();
        headers.insert(
            SIGNATURE_HEADER,
            hex(&mac.finalize().into_bytes()).parse().unwrap(),
        );
        headers
    }
    #[test]
    fn u05_control_exact_signed_replay_and_body_tamper() {
        let c = control();
        let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let body = envelope(b["sidecarGeneration"].as_str().unwrap());
        let h = headers(&b, &body);
        let first = c.handle("POST", CALLBACK_PATH, &h, &body);
        assert_eq!(first.0, 200);
        assert_eq!(c.handle("POST", CALLBACK_PATH, &h, &body), first);
        let mut changed = body.clone();
        changed.push(b' ');
        assert_eq!(c.handle("POST", CALLBACK_PATH, &h, &changed).0, 403);
    }
    #[test]
    fn u05_control_browser_and_other_credentials_never_authorize() {
        let c = control();
        let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let body = envelope(b["sidecarGeneration"].as_str().unwrap());
        for name in [
            "origin",
            "referer",
            "cookie",
            "x-codevalanche-proxy-host-capability",
            "x-codevalanche-desktop-launch-token",
            "x-codevalanche-desktop-admission",
        ] {
            let mut h = headers(&b, &body);
            h.insert(name, "fixture".parse().unwrap());
            assert_eq!(c.handle("POST", CALLBACK_PATH, &h, &body).0, 403);
        }
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &HeaderMap::new(), &body).0,
            403
        );
    }
    #[test]
    fn u05_control_generation_rotation_revokes_old_signature() {
        let c = control();
        let old = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let body = envelope(old["sidecarGeneration"].as_str().unwrap());
        let old_headers = headers(&old, &body);
        let current = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &old_headers, &body).0, 403);
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &headers(&current, &body), &body)
                .1["error"],
            "backend_generation_stale"
        );
    }
    #[test]
    fn u05_control_closed_route_method_size_and_fields() {
        let c = control();
        let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let body = envelope(b["sidecarGeneration"].as_str().unwrap());
        let h = headers(&b, &body);
        assert_eq!(c.handle("GET", CALLBACK_PATH, &h, &body).0, 405);
        assert_eq!(
            c.handle("POST", &format!("{CALLBACK_PATH}?path=power"), &h, &body)
                .0,
            404
        );
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &h, &vec![0; MAX_BODY_BYTES + 1])
                .0,
            413
        );
        let mut extra: Value = serde_json::from_slice(&body).unwrap();
        extra["path"] = json!("power.publishActivity");
        let extra = serde_json::to_vec(&extra).unwrap();
        assert_eq!(
            c.handle("POST", CALLBACK_PATH, &headers(&b, &extra), &extra)
                .0,
            400
        );
    }
    /// #92 (owner, 11 Oct 2026): the sidecar's run lifecycle hands each phone
    /// notification to the shell on this signed lane, for every run — the
    /// phone's own runs and conversations nobody has open on the desktop.
    #[test]
    fn run_notifications_reach_the_app_shell_on_the_signed_generation_lane_only() {
        let c = control();
        let b = c.rotate_generation("http://127.0.0.1:12345").unwrap();
        let generation = b["sidecarGeneration"].as_str().unwrap().to_owned();
        let message = json!({"action":"publishRunNotification","protocolVersion":1,"generation":generation,
            "event":"question","eventId":"codevalanche-question:q_1","runId":"run_1","workspaceId":"ws_1",
            "conversationId":"cwc_1","title":"Agentul are o întrebare","body":"Deschide Codevalanche ca să răspunzi."});
        let body = serde_json::to_vec(&message).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&b, &body), &body).1["error"], "run_notification_unavailable");
        let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
        let sink = Arc::clone(&seen);
        assert!(c.configure_run_notifications(Arc::new(move |notification: &Value| {
            sink.lock().unwrap().push(notification.clone());
            json!({"ok":true,"pushed":true})
        })));
        let delivered = c.handle("POST", CALLBACK_PATH, &headers(&b, &body), &body);
        assert_eq!(delivered, (200, json!({"ok":true,"pushed":true})));
        let mut expected = message.clone();
        for key in ["action", "protocolVersion", "generation"] { expected.as_object_mut().unwrap().remove(key); }
        assert_eq!(seen.lock().unwrap().clone(), vec![expected], "the app shell sees the notification, never the envelope");
        // An unsigned, stale or widened message never reaches it.
        assert_eq!(c.handle("POST", CALLBACK_PATH, &HeaderMap::new(), &body).0, 403);
        let mut stale = message.clone(); stale["generation"] = json!(uuid::Uuid::new_v4().to_string());
        let stale = serde_json::to_vec(&stale).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&b, &stale), &stale).1["error"], "backend_generation_stale");
        let mut widened = message.clone(); widened["workspaceName"] = json!("secret-repo");
        let widened = serde_json::to_vec(&widened).unwrap();
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&b, &widened), &widened).0, 400);
        assert_eq!(seen.lock().unwrap().len(), 1);
    }
    mod update_idle_control_tests { include!("update_idle_control_tests.rs"); }
    mod live_state_control_tests { include!("backend_lifecycle_live_state_tests.rs"); }
}
