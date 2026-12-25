//! Phone push through Expo (part d). Port of `desktop/bridge/pushSender.mjs`
//! and `pushTokens.mjs` as of 7ff0e646d7.
//!
//! A push carries only generic copy and the ids that open the right session:
//! `{schema, categoryId, runId: <session>, approvalId?}` (approval id on an
//! approval only). Never a path, a command or a prompt. Tokens are secrets:
//! never logged, never audited by value.

use crate::audit::ordered_json::OrderedValue;
use crate::registry::durable::write_file_atomic_durable;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::Mutex;

pub const EXPO_PUSH_ENDPOINT: &str = "https://exp.host/--/api/v2/push/send";
pub const EXPO_PUSH_BATCH: usize = 100;
pub const EXPO_PUSH_TIMEOUT: Duration = Duration::from_millis(8_000);
pub const PUSH_EVENTS: [&str; 4] = ["approval", "question", "finished", "failure"];
pub const PUSH_PAYLOAD_SCHEMA: &str = "creator.notification.v1";
pub const PUSH_TOKEN_STORE_SCHEMA: &str = "codevalanche-mobile-bridge-push-tokens-v1";
pub const PUSH_TOKEN_PLATFORMS: [&str; 2] = ["ios", "android"];
/// The push-token file beside the device registry.
pub const PUSH_TOKENS_FILE: &str = "push-tokens.json";

pub fn push_category(event: &str) -> Option<&'static str> {
    Some(match event {
        "approval" => "approval-needed",
        "question" => "question-asked",
        "finished" => "run-finished",
        "failure" => "run-failed",
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PushMessage {
    pub title: String,
    pub body: String,
    pub data: Value,
    /// `"default"` for waiting events, JSON null otherwise (always present).
    pub sound: Option<&'static str>,
    pub priority: &'static str,
    #[serde(rename = "channelId")]
    pub channel_id: &'static str,
}

fn id_ok(value: &str) -> bool {
    (1..=160).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn control_character(c: char) -> bool {
    matches!(c as u32, 0x00..=0x1f | 0x7f..=0x9f | 0x2028 | 0x2029)
}

/// `buildPushMessage(params)`: params is the IPC object
/// `{event, runId?, workspaceId?, conversationId?, approvalId?, title?, body?}`.
pub fn build_push_message(params: &Value) -> Result<PushMessage, String> {
    let event = params.get("event").and_then(Value::as_str).unwrap_or("");
    if !PUSH_EVENTS.contains(&event) {
        return Err("push_event_invalid".into());
    }
    let mut copy: [Option<String>; 2] = [None, None];
    for (slot, (key, limit)) in [("title", 120usize), ("body", 240usize)].into_iter().enumerate() {
        match params.get(key) {
            None => {}
            Some(Value::String(s)) if !s.trim().is_empty() && s.chars().count() <= limit && !s.chars().any(control_character) => {
                copy[slot] = Some(s.clone())
            }
            Some(_) => return Err("push_copy_invalid".into()),
        }
    }
    let mut ids: [Option<String>; 4] = [None, None, None, None];
    for (slot, key) in ["runId", "workspaceId", "conversationId", "approvalId"].into_iter().enumerate() {
        match params.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::String(s)) if s.is_empty() => {}
            Some(Value::String(s)) if id_ok(s) => ids[slot] = Some(s.clone()),
            Some(_) => return Err(format!("push_{key}_invalid")),
        }
    }
    let [run_id, _workspace, conversation_id, approval_id] = ids;
    let session = conversation_id.or(run_id).ok_or_else(|| "push_session_missing".to_string())?;
    let mut data = json!({ "schema": PUSH_PAYLOAD_SCHEMA, "categoryId": push_category(event), "runId": session });
    if event == "approval" {
        if let Some(approval) = approval_id {
            data["approvalId"] = approval.into();
        }
    }
    // The copy is the desktop's, already in the person's language. Without it
    // nothing is sent: an English stand-in would reach a phone set to another language.
    let [Some(title), Some(body)] = copy else {
        return Err("push_copy_missing".into());
    };
    let waiting = event == "approval" || event == "question";
    Ok(PushMessage {
        title,
        body,
        data,
        sound: waiting.then_some("default"),
        priority: if waiting { "high" } else { "default" },
        channel_id: if waiting { "approvals" } else { "runs" },
    })
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushOutcome {
    pub accepted: usize,
    pub failed: usize,
    pub dead: Vec<String>,
}

pub struct ExpoPushSender {
    client: reqwest::Client,
    endpoint: String,
    access_token: Option<String>,
    timeout: Duration,
}

impl Default for ExpoPushSender {
    fn default() -> Self {
        Self::new(EXPO_PUSH_ENDPOINT, None, EXPO_PUSH_TIMEOUT)
    }
}

impl ExpoPushSender {
    pub fn new(endpoint: &str, access_token: Option<String>, timeout: Duration) -> Self {
        let client = reqwest::Client::builder().no_proxy().build().unwrap_or_else(|_| reqwest::Client::new());
        Self { client, endpoint: endpoint.to_string(), access_token, timeout }
    }

    /// Deliver one message to many tokens in batches of 100. Never fails as a
    /// whole: unreachable batches count as failed, `DeviceNotRegistered`
    /// tickets come back in `dead` for pruning.
    pub async fn send(&self, tokens: &[String], message: &PushMessage) -> PushOutcome {
        let targets: Vec<&String> = tokens.iter().filter(|t| !t.is_empty()).collect();
        let mut outcome = PushOutcome::default();
        let message = serde_json::to_value(message).unwrap_or(Value::Null);
        for chunk in targets.chunks(EXPO_PUSH_BATCH) {
            let body: Vec<Value> = chunk
                .iter()
                .map(|to| {
                    let mut m = json!({ "to": to });
                    if let Value::Object(fields) = &message {
                        for (k, v) in fields {
                            m[k] = v.clone();
                        }
                    }
                    m
                })
                .collect();
            let mut request = self
                .client
                .post(&self.endpoint)
                .header("content-type", "application/json")
                .header("accept", "application/json")
                .timeout(self.timeout)
                .body(serde_json::to_vec(&body).unwrap_or_default());
            if let Some(token) = &self.access_token {
                request = request.bearer_auth(token);
            }
            let exchange = async {
                let response = request.send().await?;
                let ok = response.status().is_success();
                let bytes = response.bytes().await;
                Ok::<_, reqwest::Error>((ok, bytes.ok()))
            };
            let (ok, bytes) = match tokio::time::timeout(self.timeout, exchange).await {
                Ok(Ok(pair)) => pair,
                _ => {
                    outcome.failed += chunk.len();
                    continue;
                }
            };
            let payload: Value = bytes.and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
            let tickets = payload.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
            for (position, to) in chunk.iter().enumerate() {
                let ticket = tickets.get(position);
                if ok && ticket.and_then(|t| t.get("status")).and_then(Value::as_str) == Some("ok") {
                    outcome.accepted += 1;
                    continue;
                }
                outcome.failed += 1;
                if ticket.and_then(|t| t.pointer("/details/error")).and_then(Value::as_str) == Some("DeviceNotRegistered") {
                    outcome.dead.push((*to).clone());
                }
            }
        }
        outcome
    }
}

/// `^(?:Exponent|Expo)PushToken\[[A-Za-z0-9_-]{1,180}\]$`
pub fn is_expo_push_token(value: &str) -> bool {
    let inner = value
        .strip_prefix("ExponentPushToken[")
        .or_else(|| value.strip_prefix("ExpoPushToken["))
        .and_then(|rest| rest.strip_suffix(']'));
    matches!(inner, Some(s) if (1..=180).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

#[derive(Clone, PartialEq)]
pub struct PushTokenRow {
    pub device_id: String,
    pub token: String,
    pub platform: String,
    pub updated_at: i64,
}

impl std::fmt::Debug for PushTokenRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PushTokenRow")
            .field("device_id", &self.device_id)
            .field("token", &"<redacted>")
            .field("platform", &self.platform)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

#[derive(Debug)]
pub enum PushStoreError {
    Io(std::io::Error),
    Unreadable,
}

impl std::fmt::Display for PushStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("push_token_store_unavailable")
    }
}
impl std::error::Error for PushStoreError {}

type Clock = Box<dyn Fn() -> i64 + Send + Sync>;

/// One JSON file beside the registry (mode 0600 on Unix), at most one token per
/// paired device. Every mutation is serialised.
pub struct PushTokenStore {
    path: PathBuf,
    now: Clock,
    lock: Mutex<()>,
}

pub fn resolve_push_tokens_path(registry_path: &Path) -> PathBuf {
    registry_path.parent().unwrap_or(Path::new(".")).join(PUSH_TOKENS_FILE)
}

fn number_of(value: Option<&OrderedValue>) -> i64 {
    match value {
        Some(OrderedValue::Number(n)) => n.as_i64().or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f as i64)).unwrap_or(0),
        Some(OrderedValue::String(s)) => s.trim().parse::<f64>().ok().filter(|f| f.is_finite()).map(|f| f as i64).unwrap_or(0),
        Some(OrderedValue::Bool(true)) => 1,
        _ => 0,
    }
}

impl PushTokenStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self::with_clock(path, Box::new(|| crate::audit::now_ms() as i64))
    }
    pub fn with_clock(path: impl Into<PathBuf>, now: Clock) -> Self {
        Self { path: path.into(), now, lock: Mutex::new(()) }
    }

    async fn load(&self) -> Result<Vec<PushTokenRow>, PushStoreError> {
        let bytes = match tokio::fs::read(&self.path).await {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(PushStoreError::Io(e)),
        };
        let text = String::from_utf8(bytes).map_err(|_| PushStoreError::Unreadable)?;
        let parsed = OrderedValue::parse(&text).map_err(|_| PushStoreError::Unreadable)?;
        if parsed.get("schema").and_then(OrderedValue::as_str) != Some(PUSH_TOKEN_STORE_SCHEMA) {
            return Ok(vec![]);
        }
        let Some(OrderedValue::Object(tokens)) = parsed.get("tokens") else { return Ok(vec![]) };
        let mut rows = Vec::new();
        for (device_id, row) in tokens {
            let token = row.get("token").and_then(OrderedValue::as_str);
            let platform = row.get("platform").and_then(OrderedValue::as_str);
            if let (Some(token), Some(platform)) = (token, platform) {
                if is_expo_push_token(token) && PUSH_TOKEN_PLATFORMS.contains(&platform) {
                    rows.push(PushTokenRow {
                        device_id: device_id.clone(),
                        token: token.to_string(),
                        platform: platform.to_string(),
                        updated_at: number_of(row.get("updatedAt")),
                    });
                }
            }
        }
        Ok(rows)
    }

    async fn save(&self, rows: &[PushTokenRow]) -> Result<(), PushStoreError> {
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(PushStoreError::Io)?;
        }
        let tokens = OrderedValue::Object(
            rows.iter()
                .map(|r| {
                    (
                        r.device_id.clone(),
                        OrderedValue::Object(vec![
                            ("token".into(), OrderedValue::String(r.token.clone())),
                            ("platform".into(), OrderedValue::String(r.platform.clone())),
                            ("updatedAt".into(), OrderedValue::Number(r.updated_at.into())),
                        ]),
                    )
                })
                .collect(),
        );
        let doc = OrderedValue::Object(vec![("schema".into(), OrderedValue::String(PUSH_TOKEN_STORE_SCHEMA.into())), ("tokens".into(), tokens)]);
        // Same bytes as JSON.stringify(value, null, 2): serde_json's pretty printer
        // indents by two spaces; the ordered value keeps the file's key order.
        let text = pretty(&doc);
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || write_file_atomic_durable(&path, text.as_bytes()))
            .await
            .map_err(|e| PushStoreError::Io(std::io::Error::other(e)))?
            .map_err(PushStoreError::Io)
    }

    /// Register (or replace) the token of one paired device.
    pub async fn register(&self, device_id: &str, token: &str, platform: &str) -> Result<(), &'static str> {
        let _guard = self.lock.lock().await;
        if device_id.is_empty() {
            return Err("push_token_device_invalid");
        }
        if !is_expo_push_token(token) || !PUSH_TOKEN_PLATFORMS.contains(&platform) {
            return Err("push_token_invalid");
        }
        let mut rows = match self.load().await {
            Ok(rows) => rows,
            // A file cut short is kept aside; it must not refuse every later token.
            Err(PushStoreError::Unreadable) => {
                crate::registry::store::keep_damaged_registry(&self.path, (self.now)()).map_err(|_| "push_token_store_unavailable")?;
                Vec::new()
            }
            Err(PushStoreError::Io(_)) => return Err("push_token_store_unavailable"),
        };
        let row = PushTokenRow { device_id: device_id.into(), token: token.into(), platform: platform.into(), updated_at: (self.now)() };
        match rows.iter_mut().find(|r| r.device_id == device_id) {
            Some(existing) => *existing = row,
            None => rows.push(row),
        }
        self.save(&rows).await.map_err(|_| "push_token_store_unavailable")
    }

    /// Drop a device's token; returns whether it had one.
    pub async fn revoke(&self, device_id: &str) -> Result<bool, PushStoreError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.load().await?;
        let before = rows.len();
        rows.retain(|r| r.device_id != device_id);
        let had = rows.len() != before;
        if had {
            self.save(&rows).await?;
        }
        Ok(had)
    }

    pub async fn list(&self) -> Result<Vec<PushTokenRow>, PushStoreError> {
        let _guard = self.lock.lock().await;
        self.load().await
    }

    /// Drop tokens Expo declared dead; returns how many rows went.
    pub async fn prune(&self, dead: &[String]) -> Result<usize, PushStoreError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.load().await?;
        let before = rows.len();
        rows.retain(|r| !dead.contains(&r.token));
        let removed = before - rows.len();
        if removed > 0 {
            self.save(&rows).await?;
        }
        Ok(removed)
    }
}

fn pretty(v: &OrderedValue) -> String {
    fn go(v: &OrderedValue, depth: usize, out: &mut String) {
        let pad = |d: usize| "  ".repeat(d);
        match v {
            OrderedValue::Object(fields) if !fields.is_empty() => {
                out.push_str("{\n");
                for (i, (k, item)) in fields.iter().enumerate() {
                    out.push_str(&pad(depth + 1));
                    out.push_str(&serde_json::to_string(k).unwrap());
                    out.push_str(": ");
                    go(item, depth + 1, out);
                    if i + 1 < fields.len() {
                        out.push(',');
                    }
                    out.push('\n');
                }
                out.push_str(&pad(depth));
                out.push('}');
            }
            OrderedValue::Array(items) if !items.is_empty() => {
                out.push_str("[\n");
                for (i, item) in items.iter().enumerate() {
                    out.push_str(&pad(depth + 1));
                    go(item, depth + 1, out);
                    if i + 1 < items.len() {
                        out.push(',');
                    }
                    out.push('\n');
                }
                out.push_str(&pad(depth));
                out.push(']');
            }
            other => out.push_str(&other.stringify()),
        }
    }
    let mut out = String::new();
    go(v, 0, &mut out);
    out
}

/// `notifyPhones(params)` of host.mjs: build, send to every registered token,
/// prune dead ones. Returns the same JSON the Node host returned. A token whose
/// device is not in `paired` stays unused: its deletion may have failed.
pub async fn notify_phones(store: Option<&PushTokenStore>, sender: &ExpoPushSender, params: &Value, paired: &[String]) -> Value {
    let Some(store) = store else { return json!({ "ok": false, "error": "push_token_store_unavailable" }) };
    let message = match build_push_message(params) {
        Ok(m) => m,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let mut rows = match store.list().await {
        Ok(rows) => rows,
        Err(_) => return json!({ "ok": false, "error": "push_token_store_unavailable" }),
    };
    rows.retain(|row| paired.contains(&row.device_id));
    if rows.is_empty() {
        return json!({ "ok": true, "sent": 0, "failed": 0, "devices": 0 });
    }
    // A phone paired again shares its token with the old pairing: one push.
    let mut tokens: Vec<String> = Vec::with_capacity(rows.len());
    for row in &rows {
        if !tokens.contains(&row.token) {
            tokens.push(row.token.clone());
        }
    }
    let outcome = sender.send(&tokens, &message).await;
    if !outcome.dead.is_empty() {
        let _ = store.prune(&outcome.dead).await;
    }
    json!({ "ok": true, "sent": outcome.accepted, "failed": outcome.failed, "devices": rows.len() })
}
