//! Metadata-only native protocol evidence for external local servers.
use crate::{Context, HttpRequest};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
pub fn classify(protocol: &str, status: u16, body: &Value) -> Value {
    let name = if protocol == "responses" {
        "Codex requires the native OpenAI Responses API"
    } else {
        "Claude Code requires the native Anthropic Messages API"
    };
    if [401, 403].contains(&status) {
        return json!({"kind":"unsettled","reason":"auth_required","code":"local_server_authentication_required","message":"This local server requires authentication that this connection has not supplied."});
    }
    // Preserve the actual original ordering: 501 is an availability answer before
    // the route-absence arm, even though the older source comment groups it with404.
    if [408, 425, 429].contains(&status) || status >= 500 {
        return json!({"kind":"unsettled","reason":"temporarily_unavailable","code":format!("local_server_{protocol}_unconfirmed"),"message":format!("{name}. This local server answered {status} instead of confirming or refusing the protocol, so nothing was concluded about what it supports; no chat or cloud fallback was used.")});
    }
    let code = format!("local_server_{protocol}_unsupported");
    if [404, 405, 501].contains(&status) {
        return json!({"kind":"capability_absent","code":code,"message":format!("{name}. This local server does not serve that endpoint; no chat or cloud fallback was used.")});
    }
    let param = body["error"]["param"].as_str().unwrap_or("");
    let message = body["error"]["message"].as_str().unwrap_or("");
    // The route refused the probe itself: LM Studio and Ollama name the model.
    // vLLM writes the same refusal with type "Bad Request", and llama-server
    // reads `input` first: "'input' is required".
    let told = format!("{param} {message}").to_lowercase();
    let refused_probe = match body["error"]["type"].as_str() {
        Some("invalid_request_error") => told.contains("model") || protocol == "responses" && told.contains("'input' is required"),
        Some("Bad Request") => told.contains("model"),
        _ => false,
    };
    if status == 400 && refused_probe {
        return json!({"kind":"confirmed","code":"","message":""});
    }
    json!({"kind":"protocol_mismatch","code":code,"message":format!("{name}. This local server did not confirm that protocol; no chat or cloud fallback was used.")})
}
pub fn fingerprint(ids: &[String]) -> String {
    let mut ids = ids.to_vec();
    ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut hash = 0x811c9dc5u32;
    for id in &ids {
        for unit in id.encode_utf16() {
            hash ^= u32::from(unit);
            hash = hash.wrapping_mul(0x01000193);
        }
        hash ^= 0x1f;
        hash = hash.wrapping_mul(0x01000193);
    }
    format!("{}:{hash:x}", ids.len())
}
#[derive(Clone)]
pub(super) struct Wire {
    pub(super) status: u16,
    pub(super) body: Value,
}
#[derive(Default)]
struct Flight {
    result: Mutex<Option<Option<Wire>>>,
    changed: Condvar,
}
fn flights() -> &'static Mutex<BTreeMap<String, Arc<Flight>>> {
    static MAP: OnceLock<Mutex<BTreeMap<String, Arc<Flight>>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
pub(super) fn wire(
    ctx: &Context,
    key: String,
    method: &str,
    url: String,
    body: Value,
    deadline: Instant,
) -> Option<Wire> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    let (slot, start) = {
        let mut map = flights().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = map.get(&key) {
            (Arc::clone(slot), false)
        } else {
            let slot = Arc::new(Flight::default());
            map.insert(key.clone(), Arc::clone(&slot));
            (slot, true)
        }
    };
    if start {
        let transport = ctx.transport.clone();
        let request = HttpRequest {
            method: method.to_string(),
            url,
            headers: if body.is_null() {
                BTreeMap::new()
            } else {
                BTreeMap::from([("Content-Type".into(), "application/json".into())])
            },
            body: if body.is_null() {
                Vec::new()
            } else {
                serde_json::to_vec(&body).expect("fixed metadata probe")
            },
            timeout_ms: remaining.as_millis().clamp(1, 5000) as u64,
            max_bytes: 8 * 1024 * 1024,
            purpose: "loopback_runtime",
        };
        let worker = Arc::clone(&slot);
        std::thread::spawn(move || {
            let answer = transport.execute(request).ok().map(|response| Wire {
                status: response.status,
                body: crate::json_compat::from_slice(&response.body).unwrap_or(Value::Null),
            });
            // Leave the map before answering: a caller that arrives after the
            // answer is its own read (an inventory is never older than its
            // caller), while the callers already waiting still get this one.
            {
                let mut map = flights().lock().unwrap_or_else(|e| e.into_inner());
                if map
                    .get(&key)
                    .is_some_and(|current| Arc::ptr_eq(current, &worker))
                {
                    map.remove(&key);
                }
            }
            *worker.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(answer);
            worker.changed.notify_all();
        });
    }
    let mut result = slot.result.lock().unwrap_or_else(|e| e.into_inner());
    while result.is_none() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let waited = slot
            .changed
            .wait_timeout(result, remaining)
            .unwrap_or_else(|e| e.into_inner());
        result = waited.0;
    }
    result.clone().flatten()
}
struct Remembered {
    generation: String,
    verdict: Value,
    ordinal: u64,
    at_ms: i64,
}
/// A server the person updates, or replaces at the same address, may serve the
/// same models with an endpoint it lacked before: its refusal holds this long,
/// not until the app is closed. What it confirmed stays until its models change.
const REFUSAL_HOLDS_MS: i64 = 60_000;
impl Remembered {
    fn holds(&self, generation: &str, now_ms: i64) -> bool {
        self.generation == generation
            && (self.verdict["kind"] == "confirmed"
                || (0..REFUSAL_HOLDS_MS).contains(&(now_ms - self.at_ms)))
    }
}
fn remembered() -> &'static Mutex<BTreeMap<String, Remembered>> {
    static MAP: OnceLock<Mutex<BTreeMap<String, Remembered>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
fn protocol(
    ctx: &Context,
    scope: &str,
    base: &str,
    protocol: &str,
    generation: &str,
    deadline: Instant,
) -> bool {
    verdict(ctx, scope, base, protocol, generation, deadline)
        .is_some_and(|verdict| verdict["kind"] == "confirmed")
}
/// The remembered or freshly probed verdict for one protocol of one endpoint;
/// `None` when the server gave no answer inside the deadline.
pub(super) fn verdict(
    ctx: &Context,
    scope: &str,
    base: &str,
    protocol: &str,
    generation: &str,
    deadline: Instant,
) -> Option<Value> {
    let key = format!("{scope}\0{protocol}");
    let cached = {
        let mut map = remembered().lock().unwrap_or_else(|e| e.into_inner());
        if map
            .get(&key)
            .is_some_and(|entry| !entry.holds(generation, ctx.now_ms))
        {
            map.remove(&key);
        }
        map.get(&key).map(|entry| entry.verdict.clone())
    };
    if let Some(verdict) = cached {
        return Some(verdict);
    }
    let body = if protocol == "messages" {
        json!({"model":42,"max_tokens":1,"messages":[]})
    } else {
        json!({"model":42})
    };
    let answer = wire(
        ctx,
        key.clone(),
        "POST",
        format!("{base}/{protocol}"),
        body,
        deadline,
    )?;
    let verdict = classify(protocol, answer.status, &answer.body);
    if verdict["kind"] != "unsettled" {
        static ORDINAL: AtomicU64 = AtomicU64::new(0);
        let mut map = remembered().lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&key);
        // The tests of this crate share one process: forty at once would push each other's
        // verdicts out and count the repeated questions as defects.
        if map.len() >= 32 && !cfg!(test) {
            if let Some(oldest) = map
                .iter()
                .min_by_key(|(_, entry)| entry.ordinal)
                .map(|(key, _)| key.clone())
            {
                map.remove(&oldest);
            }
        }
        map.insert(
            key,
            Remembered {
                generation: generation.to_string(),
                verdict: verdict.clone(),
                ordinal: ORDINAL.fetch_add(1, Ordering::AcqRel),
                at_ms: ctx.now_ms,
            },
        );
    }
    Some(verdict)
}
pub fn observe(ctx: &Context, driver: &str, base: &str, model: &str) -> BTreeMap<String, bool> {
    let refused = || BTreeMap::from([("codex".into(), false), ("claude-code".into(), false)]);
    if !["lmstudio", "openai-compatible-local"].contains(&driver) || !ctx.secret_authority_current()
    {
        return refused();
    }
    let base = crate::trim_ecma(base).trim_end_matches('/');
    let Ok(url) = url::Url::parse(base) else {
        return refused();
    };
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !loopback
        || !["http", "https"].contains(&url.scheme())
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return refused();
    }
    let base = if base.ends_with("/v1") {
        base.to_string()
    } else {
        format!("{base}/v1")
    };
    let deadline = Instant::now() + Duration::from_millis(5000);
    let scope = format!("{}\0{driver}\0{base}", ctx.user_data.display());
    let before = super::evidence::generation(ctx);
    let Some(inventory) = wire(
        ctx,
        format!("{scope}\0models"),
        "GET",
        format!("{base}/models"),
        Value::Null,
        deadline,
    ) else {
        return refused();
    };
    if !(200..300).contains(&inventory.status) {
        return refused();
    }
    let ids = inventory.body["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["id"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    if !ids.iter().any(|id| id == model) {
        return refused();
    }
    let generation = fingerprint(&ids);
    let (responses, messages) = std::thread::scope(|scope_threads| {
        let responses = scope_threads
            .spawn(|| protocol(ctx, &scope, &base, "responses", &generation, deadline));
        let messages = protocol(ctx, &scope, &base, "messages", &generation, deadline);
        (responses.join().unwrap_or(false), messages)
    });
    if !ctx.secret_authority_current() || before != super::evidence::generation(ctx) {
        return refused();
    }
    BTreeMap::from([
        ("codex".into(), responses),
        ("claude-code".into(), messages),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{HttpResponse, HttpTransport, SecretCustody, TransportError};
    struct NoCustody;
    impl SecretCustody for NoCustody {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unavailable".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unavailable".into()) }
    }
    /// One server with the same model list; its two protocol endpoints answer `probe`.
    struct Server(Mutex<(u16, Value)>);
    impl HttpTransport for Server {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            let (status, body) = if request.method == "GET" {
                (200, json!({"data":[{"id":"m"}]}))
            } else {
                self.0.lock().unwrap().clone()
            };
            Ok(HttpResponse { status, headers: BTreeMap::new(), body: serde_json::to_vec(&body).unwrap() })
        }
    }
    fn confirmed(protocol: &str, message: &str, kind: Value) -> bool {
        classify(protocol, 400, &json!({"error":{"message":message,"type":kind,"param":null,"code":400}}))["kind"] == "confirmed"
    }

    #[test]
    fn a_vllm_or_llama_server_refusal_of_the_probe_confirms_the_protocol() {
        // vLLM's RequestValidationError handler: type is the phrase of HTTP 400.
        let vllm = "1 validation error: {'type': 'string_type', 'loc': ('body', 'model'), 'msg': 'Input should be a valid string', 'input': 42}";
        assert!(confirmed("messages", vllm, json!("Bad Request")));
        assert!(confirmed("responses", vllm, json!("Bad Request")));
        assert!(confirmed("responses", "'input' is required", json!("invalid_request_error")));
        // Ollama's Go decoder, through its `openai.NewError`.
        let ollama = "json: cannot unmarshal number into Go struct field ResponsesRequest.model of type string";
        assert!(confirmed("responses", ollama, json!("invalid_request_error")));
        // Any other 400 still proves nothing.
        assert!(!confirmed("messages", "bad path", json!("Bad Request")));
        assert!(!confirmed("messages", vllm, Value::Null));
        assert!(!confirmed("messages", "'input' is required", json!("invalid_request_error")));
    }

    #[test]
    fn a_server_updated_in_place_is_asked_again_and_a_confirmed_one_is_not() {
        let server = Arc::new(Server(Mutex::new((404, Value::Null))));
        let dir = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([("PATH".to_owned(), String::new())]);
        let at = |now: i64| {
            let ctx = Context::new(dir.path().into(), env.clone(), now, server.clone(), Arc::new(NoCustody)).unwrap();
            observe(&ctx, "lmstudio", "http://127.0.0.1:1234/v1", "m")["claude-code"]
        };
        assert!(!at(1_800_000_000_000), "the old server has no Messages endpoint");
        *server.0.lock().unwrap() = (400, json!({"error":{"type":"invalid_request_error","message":"model must be a string"}}));
        assert!(!at(1_800_000_030_000), "a refusal is not asked about on every read");
        assert!(at(1_800_000_061_000), "the updated server is found without restarting the app");
        *server.0.lock().unwrap() = (404, Value::Null);
        assert!(at(1_800_000_200_000), "a confirmed endpoint is remembered");
    }
}
