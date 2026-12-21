//! Fakes for the parts Web remote depends on: the phone policy (a small slice
//! of policy.mjs's table), the owner gate, a settable clock and an account
//! verifier that can be held open.
use super::authority::{AccountError, AccountIdentity, AccountVerifier, Authority, OwnerGate};
use super::codec::{BoxFuture, Clock, Signal};
use super::route::{PhonePolicy, PhoneRoute};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub struct FakePolicy;

fn route(id: &str, upstream: bool, upstream_path: &str, params: &[(&str, &str)]) -> PhoneRoute {
    PhoneRoute {
        id: id.into(),
        device_signature: true,
        upstream,
        params: params.iter().map(|(k, v)| ((*k).to_owned(), json!(v))).collect(),
        upstream_path: upstream_path.into(),
    }
}

fn choice(value: &Value) -> Option<Option<Value>> {
    if value.is_null() {
        return Some(None);
    }
    let object = value.as_object()?;
    let allowed = ["connectionId", "driverId", "modelId", "harnessId", "harnessConnectionId"];
    if object.keys().any(|k| !allowed.contains(&k.as_str())) {
        return None;
    }
    for key in ["connectionId", "driverId", "modelId"] {
        object.get(key)?.as_str().filter(|s| !s.is_empty())?;
    }
    let mut rebuilt = Map::new();
    for key in allowed {
        if let Some(v) = object.get(key) {
            v.as_str()?;
            rebuilt.insert(key.into(), v.clone());
        }
    }
    Some(Some(Value::Object(rebuilt)))
}

impl PhonePolicy for FakePolicy {
    fn resolve(&self, method: &str, path: &str) -> Option<PhoneRoute> {
        let pathname = path.split('?').next().unwrap_or(path);
        let parts: Vec<&str> = pathname.trim_start_matches('/').split('/').collect();
        match (method, parts.as_slice()) {
            ("GET", ["companion", "options"]) => Some(route("companion-options", true, "/api/codevalanche-desktop/agent/companion", &[])),
            ("GET", ["mirror", "runs"]) => Some(route("mirror-runs", true, "/api/codevalanche-desktop/agent/runs", &[])),
            (_, ["companion", "browser", "dispatch"]) => Some(route("browser-dispatch", false, "", &[])),
            ("POST", ["companion", "runs"]) => Some(route("companion-run-start", true, "/api/codevalanche-desktop/agent/runs", &[])),
            ("POST", ["companion", "runs", run, "steer"]) => {
                Some(route("companion-run-steer", true, &format!("/api/codevalanche-desktop/agent/runs/{run}/steer"), &[("runId", run)]))
            }
            ("POST", ["companion", "runs", run, "approvals", decision]) => Some(route(
                "companion-approval",
                true,
                &format!("/api/codevalanche-desktop/agent/runs/{run}/approvals"),
                &[("runId", run), ("decision", decision)],
            )),
            _ => None,
        }
    }
    fn upstream_request_allowed(&self, method: &str, upstream_path: &str) -> bool {
        method == "GET" && upstream_path.starts_with("/api/codevalanche-desktop/")
    }
    fn upstream_write_allowed(&self, method: &str, upstream_path: &str) -> bool {
        method == "POST" && upstream_path.starts_with("/api/codevalanche-desktop/")
    }
    fn rebuild_body(&self, route_id: &str, body: Option<&Value>, _: &Map<String, Value>) -> Option<Value> {
        match route_id {
            "companion-run-start" => self.run_start_body(body?),
            "companion-run-steer" => {
                let message = body?.get("message")?.as_str()?;
                Some(json!({ "message": message }))
            }
            _ => Some(json!({})),
        }
    }
    fn run_start_body(&self, body: &Value) -> Option<Value> {
        let object = body.as_object()?;
        let mut out = Map::new();
        for key in ["workspaceRoot", "prompt", "modelId"] {
            out.insert(key.into(), json!(object.get(key)?.as_str().filter(|s| !s.is_empty())?));
        }
        for key in ["conversationId", "resumeRunId", "workspaceId"] {
            if let Some(v) = object.get(key) {
                out.insert(key.into(), json!(v.as_str()?));
            }
        }
        if let Some(v) = object.get("modelChoice") {
            out.insert("modelChoice".into(), choice(v)??);
        }
        if let Some(v) = object.get("reasoningEffort") {
            let text = v.as_str().filter(|s| !s.is_empty() && s.len() <= 64)?;
            out.insert("reasoningEffort".into(), json!(text));
        }
        if let Some(v) = object.get("nativePermission") {
            v.get("contractId")?.as_str()?;
            v.get("value")?.as_str()?;
            out.insert("nativePermission".into(), json!({ "contractId": v["contractId"], "value": v["value"] }));
        }
        Some(Value::Object(out))
    }
    fn model_choice(&self, value: &Value) -> Option<Option<Value>> {
        choice(value)
    }
    fn workspace_id_valid(&self, value: &Value) -> bool {
        value.as_str().is_some_and(super::codec::is_id)
    }
}

pub struct Gate {
    pub open: AtomicBool,
    pub owner: Mutex<String>,
}
impl Gate {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { open: AtomicBool::new(true), owner: Mutex::new("owner".into()) })
    }
    pub fn close(&self) {
        self.open.store(false, Ordering::SeqCst);
    }
    pub fn set_owner(&self, owner: &str) {
        if let Ok(mut slot) = self.owner.lock() {
            *slot = owner.into();
        }
    }
}
impl OwnerGate for Gate {
    fn build_gate(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }
    fn owner(&self) -> Option<String> {
        self.owner.lock().ok().map(|o| o.clone())
    }
}

pub struct TestClock(pub AtomicI64);
impl TestClock {
    pub fn at(time: i64) -> Arc<Self> {
        Arc::new(Self(AtomicI64::new(time)))
    }
    pub fn advance(&self, delta: i64) {
        self.0.fetch_add(delta, Ordering::SeqCst);
    }
}
impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

pub fn identity() -> AccountIdentity {
    AccountIdentity { user_id: "owner".into(), session_id: "account-session".into(), aal: "aal2".into(), mfa_required: Some(true), expires_at: 100_000_000 }
}

type Answer = std::result::Result<Option<AccountIdentity>, AccountError>;

/// Answers with `answer()`; while `hold` is set, waits for `release`.
pub struct Verifier {
    pub answer: Mutex<Box<dyn Fn() -> Answer + Send + Sync>>,
    pub calls: AtomicUsize,
    pub hold: AtomicBool,
    pub release: tokio::sync::Notify,
    pub entered: tokio::sync::Notify,
}
impl Verifier {
    pub fn with(answer: impl Fn() -> Answer + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            answer: Mutex::new(Box::new(answer)),
            calls: AtomicUsize::new(0),
            hold: AtomicBool::new(false),
            release: tokio::sync::Notify::new(),
            entered: tokio::sync::Notify::new(),
        })
    }
    pub fn ok() -> Arc<Self> {
        Self::with(|| Ok(Some(identity())))
    }
    pub fn set(&self, answer: impl Fn() -> Answer + Send + Sync + 'static) {
        if let Ok(mut slot) = self.answer.lock() {
            *slot = Box::new(answer);
        }
    }
}
impl AccountVerifier for Verifier {
    fn verify<'a>(&'a self, _: &'a str, _: Signal) -> BoxFuture<'a, Answer> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.hold.load(Ordering::SeqCst) {
                let released = self.release.notified();
                self.entered.notify_one();
                released.await;
            }
            self.answer.lock().map(|a| a()).unwrap_or(Err(AccountError::Required))
        })
    }
}

pub fn authority(gate: &Arc<Gate>, verifier: &Arc<Verifier>, clock: &Arc<TestClock>) -> Arc<Authority> {
    Authority::new(gate.clone(), Some(verifier.clone() as Arc<dyn AccountVerifier>), Arc::new(FakePolicy), clock.clone())
}
