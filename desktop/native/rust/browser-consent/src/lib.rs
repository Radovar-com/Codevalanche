//! Native browser consent authority. No ambient profile lookup or Node callbacks.
//! Clone one store into HTTP handlers and the CDP runtime so they share authority.
use chrono::{SecondsFormat, TimeZone, Utc};
use codevalanche_browser_data::{field_utf, parse_fields, Utf16String};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const DEFAULT_TIMEOUT_MS: u64 = 120_000;
pub const MAX_HOLD_MS: u64 = 25_000;
const MAX_PENDING: usize = 32;
const MAX_SETTLED: usize = 64;
// ECMAScript String.trim: U+FEFF is whitespace; U+0085 is not.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}

type CancelCallback = (String, Box<dyn Fn() + Send + Sync>);
#[derive(Default)]
struct CancellationState {
    cancelled: AtomicBool,
    callbacks: Mutex<Vec<CancelCallback>>,
}
#[derive(Clone, Default)]
pub struct CancellationToken(Arc<CancellationState>);
impl std::fmt::Debug for CancellationToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CancellationToken")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}
impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
        let callbacks = std::mem::take(&mut *self.0.callbacks.lock().unwrap());
        for (_, callback) in callbacks {
            callback();
        }
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Acquire)
    }
    fn subscribe(&self, id: String, callback: Box<dyn Fn() + Send + Sync>) {
        let mut callbacks = self.0.callbacks.lock().unwrap();
        if self.is_cancelled() {
            drop(callbacks);
            callback();
        } else {
            callbacks.push((id, callback));
        }
    }
    fn unsubscribe(&self, id: &str) {
        self.0
            .callbacks
            .lock()
            .unwrap()
            .retain(|(candidate, _)| candidate != id);
    }
}

#[derive(Clone, Debug)]
pub struct RequestInput {
    pub kind: String,
    pub workspace_id: String,
    pub origin: String,
    pub url: String,
    pub url_utf16: Option<Utf16String>,
    pub filename: Option<String>,
    pub ask_where_to_save: bool,
    pub default_directory: Option<String>,
    pub default_directory_utf16: Option<Utf16String>,
    pub run_key: Option<String>,
    /// Presence means run-bound lifetime, including when run_key is absent.
    pub cancel: Option<CancellationToken>,
    pub timeout_ms: Option<u64>,
    pub timeout_ms_f64: Option<f64>,
    /// Optional clock seam. Deadlines still use a monotonic timer.
    pub now_ms: Option<i64>,
}
impl RequestInput {
    pub fn new(kind: &str, workspace_id: &str, origin: &str, url: &str) -> Self {
        Self {
            kind: kind.into(),
            workspace_id: workspace_id.into(),
            origin: origin.into(),
            url: url.into(),
            url_utf16: None,
            filename: None,
            ask_where_to_save: false,
            default_directory: None,
            default_directory_utf16: None,
            run_key: None,
            cancel: None,
            timeout_ms: None,
            timeout_ms_f64: None,
            now_ms: None,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsentRequest {
    pub id: String,
    pub kind: String,
    pub workspace_id: String,
    pub origin: String,
    pub url: Utf16String,
    pub filename: String,
    pub requested_at: String,
    pub expires_at: Option<String>,
    pub ask_where_to_save: bool,
    pub default_directory: Utf16String,
    pub run_key: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsentAnswer {
    pub decision: String,
    pub save_directory: Option<Utf16String>,
    pub answered_by: String,
}
impl ConsentAnswer {
    fn block(by: &str) -> Self {
        Self {
            decision: "block_once".into(),
            save_directory: None,
            answered_by: by.into(),
        }
    }
}
#[derive(Default)]
struct AnswerCell {
    value: Mutex<Option<ConsentAnswer>>,
    changed: Condvar,
}
impl AnswerCell {
    fn resolve(&self, answer: ConsentAnswer) {
        *self.value.lock().unwrap() = Some(answer);
        self.changed.notify_all();
    }
    fn wait(&self) -> ConsentAnswer {
        let mut answer = self.value.lock().unwrap();
        while answer.is_none() {
            answer = self.changed.wait(answer).unwrap();
        }
        answer.clone().unwrap()
    }
}
pub struct ConsentTicket {
    pub request: ConsentRequest,
    answer: Arc<AnswerCell>,
    store: ConsentStore,
}
impl ConsentTicket {
    pub fn wait(&self) -> ConsentAnswer {
        self.answer.wait()
    }
    pub fn cancel(&self) -> bool {
        self.store.cancel(&self.request.id)
    }
    pub fn try_answer(&self) -> Option<ConsentAnswer> {
        self.answer.value.lock().unwrap().clone()
    }
}
struct Pending {
    request: ConsentRequest,
    answer: Arc<AnswerCell>,
    cancel: Option<CancellationToken>,
}
struct Settled {
    id: String,
    reason: String,
    answer: Arc<AnswerCell>,
}
struct State {
    instance: String,
    revision: u64,
    pending: Vec<Pending>,
    settled: VecDeque<Settled>,
}
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    listener: OnceLock<Box<dyn Fn() + Send + Sync>>,
}
impl Shared {
    fn notify_changed(&self) {
        self.changed.notify_all();
        if let Some(listener) = self.listener.get() {
            listener();
        }
    }
}
#[derive(Clone)]
pub struct ConsentStore(Arc<Shared>);
impl Default for ConsentStore {
    fn default() -> Self {
        Self::new()
    }
}
impl ConsentStore {
    pub fn new() -> Self {
        Self(Arc::new(Shared {
            state: Mutex::new(State {
                instance: Uuid::new_v4().to_string(),
                revision: 0,
                pending: vec![],
                settled: VecDeque::new(),
            }),
            changed: Condvar::new(),
            listener: OnceLock::new(),
        }))
    }
    /// Told once per change of the pending list, under its lock: it must not call back into the
    /// store. The first listener stays.
    pub fn on_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        let _ = self.0.listener.set(Box::new(listener));
    }
    pub fn request(&self, input: RequestInput) -> ConsentTicket {
        let now = input
            .now_ms
            .unwrap_or_else(|| Utc::now().timestamp_millis());
        let timeout = input
            .timeout_ms_f64
            .filter(|ms| ms.is_finite() && *ms > 0.0)
            .or_else(|| input.timeout_ms.filter(|ms| *ms > 0).map(|ms| ms as f64))
            .or(if input.cancel.is_some() {
                None
            } else {
                Some(DEFAULT_TIMEOUT_MS as f64)
            });
        let stamp = |ms: i64| {
            Utc.timestamp_millis_opt(ms)
                .single()
                .expect("valid browser consent timestamp")
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        };
        let request = ConsentRequest {
            id: Uuid::new_v4().to_string(),
            kind: input.kind,
            workspace_id: input.workspace_id,
            origin: input.origin,
            url: input
                .url_utf16
                .unwrap_or_else(|| Utf16String::from(input.url)),
            filename: js_trim(&input.filename.unwrap_or_default()).into(),
            requested_at: stamp(now),
            expires_at: timeout.map(|ms| stamp((now as f64 + ms).trunc() as i64)),
            ask_where_to_save: input.ask_where_to_save,
            default_directory: input
                .default_directory_utf16
                .or_else(|| input.default_directory.map(Utf16String::from))
                .unwrap_or_default()
                .trimmed(),
            run_key: input.run_key,
        };
        let answer = Arc::new(AnswerCell::default());
        let ticket = ConsentTicket {
            request: request.clone(),
            answer: answer.clone(),
            store: self.clone(),
        };
        let mut state = self.0.state.lock().unwrap();
        if input
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            answer.resolve(ConsentAnswer::block("aborted"));
            return ticket;
        }
        if state.pending.len() >= MAX_PENDING {
            answer.resolve(ConsentAnswer::block("expired"));
            return ticket;
        }
        state.pending.push(Pending {
            request: request.clone(),
            answer: answer.clone(),
            cancel: input.cancel.clone(),
        });
        state.revision += 1;
        self.0.notify_changed();
        drop(state);
        if let Some(token) = &input.cancel {
            let weak = Arc::downgrade(&self.0);
            let id = request.id.clone();
            token.subscribe(
                request.id.clone(),
                Box::new(move || {
                    if let Some(shared) = weak.upgrade() {
                        ConsentStore(shared).cancel(&id);
                    }
                }),
            );
            // A concurrent response may have removed the question between
            // publication and cancellation registration. Do not retain its hook.
            let pending = self
                .0
                .state
                .lock()
                .unwrap()
                .pending
                .iter()
                .any(|p| p.request.id == request.id);
            if !pending {
                token.unsubscribe(&request.id);
            }
        }
        // A run owns these questions through its cancellation hook, so they
        // need neither a deadline nor a timer thread.
        if timeout.is_none() {
            return ticket;
        }
        let store = self.clone();
        let physical_timeout = timeout.map(|ms| {
            if ms < 1.0 || ms > i32::MAX as f64 {
                1
            } else {
                ms.trunc() as u64
            }
        });
        thread::spawn(move || {
            let started = Instant::now();
            let mut result = answer.value.lock().unwrap();
            loop {
                if result.is_some() {
                    return;
                }
                let cancelled = input
                    .cancel
                    .as_ref()
                    .is_some_and(CancellationToken::is_cancelled);
                let elapsed = started.elapsed();
                let expired =
                    physical_timeout.is_some_and(|ms| elapsed >= Duration::from_millis(ms));
                if cancelled || expired {
                    drop(result);
                    store.settle(
                        &request.id,
                        ConsentAnswer::block(if cancelled { "aborted" } else { "timeout" }),
                    );
                    return;
                }
                let remaining = physical_timeout
                    .map(|ms| Duration::from_millis(ms).saturating_sub(elapsed))
                    .unwrap_or(Duration::from_secs(3600));
                let delay = if input.cancel.is_some() {
                    remaining.min(Duration::from_millis(10))
                } else {
                    remaining
                };
                result = answer.changed.wait_timeout(result, delay).unwrap().0;
            }
        });
        ticket
    }
    fn settle(&self, id: &str, answer: ConsentAnswer) -> bool {
        let mut state = self.0.state.lock().unwrap();
        let Some(index) = state.pending.iter().position(|p| p.request.id == id) else {
            return false;
        };
        let pending = state.pending.remove(index);
        if let Some(token) = &pending.cancel {
            token.unsubscribe(id);
        }
        let reason = match answer.answered_by.as_str() {
            "timeout" => "expired",
            "aborted" => "run_ended",
            _ => "not_waiting",
        };
        state.settled.retain(|p| p.id != id);
        state.settled.push_back(Settled {
            id: id.into(),
            reason: reason.into(),
            answer: pending.answer.clone(),
        });
        while state.settled.len() > MAX_SETTLED {
            state.settled.pop_front();
        }
        // Settings publication is performed by route before this resolves any tool.
        pending.answer.resolve(answer);
        state.revision += 1;
        self.0.notify_changed();
        true
    }
    pub fn decide(
        &self,
        id: &str,
        decision: &str,
        save_directory: Option<&str>,
    ) -> Result<ConsentRequest, DecisionError> {
        self.decide_utf16(
            id,
            decision,
            save_directory.map(Utf16String::from_unicode).as_ref(),
        )
    }
    pub fn decide_utf16(
        &self,
        id: &str,
        decision: &str,
        save_directory: Option<&Utf16String>,
    ) -> Result<ConsentRequest, DecisionError> {
        let request = self.list(None).into_iter().find(|p| p.id == id);
        let Some(request) = request else {
            return Err(self.unknown(id));
        };
        if !is_decision(decision) {
            return Err(DecisionError {
                error: "request_id_and_decision_required".into(),
                reason: None,
            });
        }
        let save_directory = save_directory
            .map(Utf16String::trimmed)
            .filter(|s| !s.is_empty());
        if !self.settle(
            id,
            ConsentAnswer {
                decision: decision.into(),
                save_directory,
                answered_by: "user".into(),
            },
        ) {
            return Err(self.unknown(id));
        }
        Ok(request)
    }
    fn unknown(&self, id: &str) -> DecisionError {
        DecisionError {
            error: "unknown_request".into(),
            reason: self.late_reason(id),
        }
    }
    pub fn cancel(&self, id: &str) -> bool {
        self.settle(id, ConsentAnswer::block("aborted"))
    }
    pub fn cancel_run(&self, run_key: &str) -> usize {
        self.list(None)
            .into_iter()
            .filter(|p| p.run_key.as_deref() == Some(run_key))
            .filter(|p| self.cancel(&p.id))
            .count()
    }
    pub fn wait(&self, id: &str) -> Option<ConsentAnswer> {
        let state = self.0.state.lock().unwrap();
        let answer = state
            .pending
            .iter()
            .find(|p| p.request.id == id)
            .map(|p| p.answer.clone())
            .or_else(|| {
                state
                    .settled
                    .iter()
                    .find(|p| p.id == id)
                    .map(|p| p.answer.clone())
            });
        drop(state);
        answer.map(|p| p.wait())
    }
    pub fn late_reason(&self, id: &str) -> Option<String> {
        self.0
            .state
            .lock()
            .unwrap()
            .settled
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.reason.clone())
    }
    pub fn list(&self, workspace_id: Option<&str>) -> Vec<ConsentRequest> {
        let state = self.0.state.lock().unwrap();
        Self::list_locked(&state, workspace_id)
    }
    fn list_locked(state: &State, workspace_id: Option<&str>) -> Vec<ConsentRequest> {
        let mut requests: Vec<_> = state
            .pending
            .iter()
            .filter(|p| workspace_id.is_none_or(|id| id.is_empty() || p.request.workspace_id == id))
            .map(|p| p.request.clone())
            .collect();
        requests.sort_by(|a, b| a.requested_at.cmp(&b.requested_at));
        requests
    }
    fn cursor_locked(state: &State) -> String {
        format!("{}:{}", state.instance, state.revision)
    }
    pub fn cursor(&self) -> String {
        Self::cursor_locked(&self.0.state.lock().unwrap())
    }
    pub fn wait_for_change(
        &self,
        after: Option<&str>,
        wait_ms: u64,
        cancel: Option<&CancellationToken>,
    ) {
        let started = Instant::now();
        let duration = Duration::from_millis(wait_ms.min(MAX_HOLD_MS));
        let mut state = self.0.state.lock().unwrap();
        while after == Some(Self::cursor_locked(&state).as_str())
            && started.elapsed() < duration
            && !cancel.is_some_and(CancellationToken::is_cancelled)
        {
            let remaining = duration.saturating_sub(started.elapsed());
            let delay = if cancel.is_some() {
                remaining.min(Duration::from_millis(10))
            } else {
                remaining
            };
            state = self.0.changed.wait_timeout(state, delay).unwrap().0;
        }
    }
    pub fn route(
        &self,
        method: &str,
        query: &[(String, String)],
        body: &[u8],
        profile: &ProfileContext,
    ) -> BrowserAnswer {
        self.route_with_cancel(method, query, body, profile, None)
    }
    /// Ingress cancellation releases a held GET without settling browser questions.
    pub fn route_with_cancel(
        &self,
        method: &str,
        query: &[(String, String)],
        body: &[u8],
        profile: &ProfileContext,
        cancel: Option<&CancellationToken>,
    ) -> BrowserAnswer {
        if method == "HEAD" {
            let mut answer = self.route_with_cancel("GET", query, body, profile, cancel);
            answer.body.clear();
            return answer;
        }
        if method == "OPTIONS" {
            return BrowserAnswer {
                status: 204,
                headers: vec![("allow".into(), "GET, HEAD, OPTIONS, POST".into())],
                body: vec![],
            };
        }
        match method {
            "GET" => {
                let get = |name: &str| {
                    query
                        .iter()
                        .find(|(k, _)| k == name)
                        .map(|(_, v)| v.as_str())
                };
                let mut issues = vec![];
                for field in ["workspaceId", "after"] {
                    if let Some(value) = get(field) {
                        check_text(&mut issues, field, &Value::String(value.into()), 512, false);
                    }
                }
                if get("waitMs").is_some_and(|s| !digits(s)) {
                    issues.push(issue(
                        "invalid_format",
                        "waitMs",
                        "Invalid string: must match pattern /^\\d{1,9}$/u",
                    ));
                }
                if !issues.is_empty() {
                    return invalid("browser_consent_query_invalid", issues);
                }
                self.wait_for_change(get("after"), read_hold_ms(get("waitMs")), cancel);
                let state = self.0.state.lock().unwrap();
                BrowserAnswer::serialized(
                    200,
                    &ConsentListing {
                        ok: true,
                        requests: Self::list_locked(&state, get("workspaceId").map(js_trim)),
                        cursor: Self::cursor_locked(&state),
                    },
                )
            }
            "POST" => {
                let text = String::from_utf8_lossy(body);
                let Ok(raw) = serde_json::from_str::<Box<serde_json::value::RawValue>>(&text)
                else {
                    return BrowserAnswer::json(400, json!({"ok":false,"error":"invalid_json"}));
                };
                let mut issues = vec![];
                let fields = parse_fields(raw.get());
                if let Some(record) = &fields {
                    if let Some(value) = record.get("requestId") {
                        check_text_raw(&mut issues, "requestId", value, 512, false);
                    }
                    if let Some(value) = record.get("decision") {
                        if !Utf16String::from_json(value.get())
                            .and_then(|value| value.to_unicode())
                            .as_deref()
                            .is_some_and(is_decision)
                        {
                            issues.push(issue("invalid_enum_value","decision","Invalid enum value. Expected 'allow_once' | 'allow_always' | 'block_once' | 'block_always'."));
                        }
                    }
                    if let Some(value) = record.get("saveDirectory") {
                        check_text_raw(&mut issues, "saveDirectory", value, 4096, true);
                    }
                } else {
                    issues.push(json!({"code":"invalid_type","path":[],"message":format!("Invalid input: expected object, received {}",raw_json_type(raw.get()))}));
                }
                if !issues.is_empty() {
                    return invalid("request_id_and_decision_required", issues);
                }
                let fields = fields.expect("validated object");
                let id = field_utf(&fields, "requestId")
                    .unwrap_or_default()
                    .trimmed();
                let decision = field_utf(&fields, "decision")
                    .and_then(|value| value.to_unicode())
                    .unwrap_or_default();
                if id.is_empty() || !is_decision(&decision) {
                    return BrowserAnswer::json(
                        400,
                        json!({"ok":false,"error":"request_id_and_decision_required"}),
                    );
                }
                // Request identifiers are generated ASCII UUIDs; an unpaired
                // unit cannot name one, and is not rewritten to another ID.
                let Some(id) = id.to_unicode() else {
                    return error_answer(DecisionError {
                        error: "unknown_request".into(),
                        reason: None,
                    });
                };
                let Some(pending) = self.list(None).into_iter().find(|p| p.id == id) else {
                    return error_answer(self.unknown(&id));
                };
                let always = decision == "allow_always" || decision == "block_always";
                let remembered = always
                    && remember_site_on_disk(
                        profile,
                        &pending.origin,
                        if pending.kind == "download" {
                            "downloads"
                        } else {
                            "openWebsites"
                        },
                        if decision == "allow_always" {
                            "allow"
                        } else {
                            "block"
                        },
                    )
                    .is_ok();
                if !remembered && decision == "allow_always" {
                    return BrowserAnswer::json(
                        409,
                        json!({"ok":false,"error":"browser_consent_not_remembered"}),
                    );
                }
                match self.decide_utf16(
                    &id,
                    &decision,
                    field_utf(&fields, "saveDirectory").as_ref(),
                ) {
                    Ok(_) => BrowserAnswer::json(200, json!({"ok":true,"remembered":remembered})),
                    Err(error) => error_answer(error),
                }
            }
            _ => BrowserAnswer {
                status: 405,
                headers: vec![],
                body: vec![],
            },
        }
    }
}
#[derive(Clone, Debug)]
pub struct DecisionError {
    pub error: String,
    pub reason: Option<String>,
}
fn error_answer(error: DecisionError) -> BrowserAnswer {
    let mut value = json!({"ok":false,"error":error.error});
    if let Some(reason) = error.reason {
        value["reason"] = json!(reason);
    }
    BrowserAnswer::json(404, value)
}
#[derive(Clone, Debug)]
pub struct BrowserAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
#[derive(Serialize)]
struct ConsentListing {
    ok: bool,
    requests: Vec<ConsentRequest>,
    cursor: String,
}
impl BrowserAnswer {
    pub fn serialized<T: Serialize>(status: u16, body: &T) -> Self {
        Self {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(body).expect("serializable body"),
        }
    }
    pub fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&value).unwrap(),
        }
    }
}
pub fn is_decision(value: &str) -> bool {
    matches!(
        value,
        "allow_once" | "allow_always" | "block_once" | "block_always"
    )
}
fn digits(value: &str) -> bool {
    !value.is_empty() && value.len() <= 9 && value.bytes().all(|b| b.is_ascii_digit())
}
pub fn read_hold_ms(value: Option<&str>) -> u64 {
    value
        .filter(|s| digits(s))
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        .min(MAX_HOLD_MS)
}
fn issue(code: &str, field: &str, message: &str) -> Value {
    json!({"code":code,"path":[field],"message":message})
}
fn invalid(error: &str, issues: Vec<Value>) -> BrowserAnswer {
    BrowserAnswer::json(400, json!({"ok":false,"error":error,"issues":issues}))
}
fn value_type(value: &Value) -> &str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}
fn raw_json_type(raw: &str) -> &str {
    match raw.as_bytes().first() {
        Some(b'"') => "string",
        Some(b'[') => "array",
        Some(b'{') => "object",
        Some(b'n') => "null",
        Some(b't' | b'f') => "boolean",
        _ => "number",
    }
}
fn check_text_raw(
    issues: &mut Vec<Value>,
    field: &str,
    raw: &serde_json::value::RawValue,
    max: usize,
    nullish: bool,
) {
    if nullish && raw.get() == "null" {
        return;
    }
    match Utf16String::from_json(raw.get()) {
        Some(value) if value.len() > max => issues.push(issue(
            "too_big",
            field,
            &format!("Too big: expected string to have <={max} characters"),
        )),
        None => issues.push(issue(
            "invalid_type",
            field,
            &format!(
                "Invalid input: expected string, received {}",
                raw_json_type(raw.get())
            ),
        )),
        _ => {}
    }
}
fn check_text(issues: &mut Vec<Value>, field: &str, value: &Value, max: usize, nullish: bool) {
    if nullish && value.is_null() {
        return;
    }
    match value.as_str() {
        Some(s) if s.encode_utf16().count() > max => issues.push(issue(
            "too_big",
            field,
            &format!("Too big: expected string to have <={max} characters"),
        )),
        None => issues.push(issue(
            "invalid_type",
            field,
            &format!(
                "Invalid input: expected string, received {}",
                value_type(value)
            ),
        )),
        _ => {}
    }
}

#[cfg(test)]
mod n10_reguli_tests;
/// Only an explicit embedding-provided authority can name the settings document.
mod settings;
pub use settings::{
    browser_directory_json, normalize_browser_settings, normalize_browser_settings_json,
    normalize_site_origin, remember_site_decision, remember_site_on_disk, resolve_site_consent,
    ProfileContext,
};
