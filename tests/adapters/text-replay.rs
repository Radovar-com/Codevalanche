//! Replays the frozen provider exchanges (`exchanges` of the `*-text-node.json`
//! fixtures) through the native text providers: the same options and the same
//! served answer must give the same requests, the same published text and the
//! same outcome. One attempt per row, without the retry policy, as they were taken.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Mutex;

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}
fn apply(authority: &RuntimeAuthority, frame: &Value) -> Value {
    crate::json_compat::from_host(&authority.apply(&crate::json_compat::to_host(frame)))
}

/// What one read of an answer meets: bytes, a connection that breaks, the caller's cancellation or the connection's revocation.
enum Step {
    Bytes(Vec<u8>),
    Break,
    Cancel(Cancellation),
    Fence(Arc<RuntimeAuthority>, Value),
}
struct Steps(std::collections::VecDeque<Step>);
impl std::io::Read for Steps {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        loop {
            match self.0.pop_front() {
                None => return Ok(0),
                Some(Step::Break) => return Err(std::io::ErrorKind::ConnectionReset.into()),
                Some(Step::Cancel(cancel)) => cancel.cancel(),
                Some(Step::Fence(authority, frame)) => assert_eq!(apply(&authority, &frame)["ok"], true, "fence"),
                Some(Step::Bytes(mut chunk)) => {
                    let count = chunk.len().min(buffer.len());
                    buffer[..count].copy_from_slice(&chunk[..count]);
                    if count < chunk.len() {
                        self.0.push_front(Step::Bytes(chunk.split_off(count)));
                    }
                    return Ok(count);
                }
            }
        }
    }
}

struct Served {
    row: Value,
    /// Revokes the connection of the row.
    fence: Value,
    authority: Arc<RuntimeAuthority>,
    cancel: Cancellation,
    seen: Mutex<Vec<Value>>,
}
impl HttpTransport for Served {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    fn stream_cancellable(&self, request: HttpRequest, signal: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        let mut seen = self.seen.lock().unwrap();
        // A list answers in order and then repeats its last answer, a map answers by method, a bare answer is the only one.
        let served = match &self.row["served"] {
            Value::Array(answers) => answers.get(seen.len()).or(answers.last()).cloned().unwrap_or_default(),
            map if map.get("post").is_some() => map[if request.method == "POST" { "post" } else { "models" }].clone(),
            single => single.clone(),
        };
        // The old client checked the lease itself, so a call revoked on its way was never sent.
        if served["fence"] == true {
            assert_eq!(apply(&self.authority, &self.fence)["ok"], true, "fence");
            return Err(if signal.is_cancelled() { TransportError::Cancelled } else { TransportError::Upstream });
        }
        seen.push(json!({
            "url": request.url, "method": request.method, "headers": request.headers,
            "body": if request.body.is_empty() { Value::Null } else { crate::json_compat::from_slice(&request.body).unwrap() },
        }));
        if served.is_null() {
            return Err(TransportError::Upstream);
        }
        if served["abort"] == true {
            self.cancel.cancel();
            return Err(TransportError::Cancelled);
        }
        if let Some(thrown) = served["throws"].as_str() {
            return Err(match thrown {
                "abort" => {
                    if self.row["options"]["signal"] == "aborted" {
                        self.cancel.cancel();
                    }
                    TransportError::Cancelled
                }
                "outbound:address_forbidden" => TransportError::AddressForbidden,
                "outbound:response_body_too_large" | "outbound:response_too_large" | "outbound:request_body_too_large" => TransportError::TooLarge,
                "outbound:queue_full" | "outbound:queue_timeout" => TransportError::Busy,
                "outbound:transport_failed" | "outbound:redirect_forbidden" | "outbound:dns_resolution_failed" | "plain" => TransportError::Upstream,
                "outbound:dns_timeout" | "outbound:response_headers_timeout" | "outbound:response_total_timeout" | "outbound:response_body_idle_timeout" => TransportError::Timeout,
                other => panic!("{other}"),
            });
        }
        let headers = served["headers"].as_object().map(|headers| headers.iter().map(|(name, value)| (name.to_lowercase(), value.as_str().unwrap().to_owned())).collect()).unwrap_or_default();
        let chunks = served["chunks"].as_array().cloned().unwrap_or_else(|| vec![json!(served["body"].as_str().unwrap_or_default())]);
        let mut steps = std::collections::VecDeque::new();
        for (index, chunk) in chunks.iter().enumerate() {
            if served["fenceAtChunk"] == index {
                steps.push_back(Step::Fence(self.authority.clone(), self.fence.clone()));
            }
            steps.push_back(match (chunk.as_str(), chunk["bytes"].as_array()) {
                (Some(text), _) => Step::Bytes(text.as_bytes().to_vec()),
                (None, Some(bytes)) => Step::Bytes(bytes.iter().map(|byte| byte.as_u64().unwrap() as u8).collect()),
                _ if chunk["fail"] == true => Step::Break,
                _ if chunk["fence"] == true => Step::Fence(self.authority.clone(), self.fence.clone()),
                _ if chunk["repeat"].is_object() => {
                    let part = |name: &str| chunk["repeat"][name].as_str().unwrap();
                    Step::Bytes(format!("{}{}{}", part("prefix"), part("unit").repeat(chunk["repeat"]["count"].as_u64().unwrap() as usize), part("suffix")).into_bytes())
                }
                _ => {
                    assert_eq!(chunk["abort"], true, "{chunk}");
                    Step::Cancel(self.cancel.clone())
                }
            });
        }
        Ok(HttpStreamResponse { status: served["status"].as_u64().unwrap() as u16, headers, reader: Box::new(Steps(steps)) })
    }
}

/// The product's diagnostic pipeline, as the app hands it over.
struct Diagnostics;
impl DiagnosticRedaction for Diagnostics {
    fn strict(&self, text: &str) -> String {
        use codevalanche_native_host::desktop_diagnostic_redaction::{strict, units};
        String::from_utf16_lossy(&strict(&units(text)))
    }
}

/// One attempt through the provider's own row, without the retry policy.
fn attempt(models: &TextModels, row: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation) -> Result<TextResult, RouteError> {
    let options = &row["options"];
    // The rows of the endpoint's own provider, below the route.
    if row["direct"] == true {
        return models.cloud.invoke_text(options, stream, cancel).map_err(RouteError::Text);
    }
    let provider = if row["validate"] == false { resolve_provider(options["modelId"].as_str().unwrap())? } else { validate(options)? };
    let scope = models.capture(options, provider).map_err(RouteError::Text)?;
    let (context, authority) = (&models.context, &models.authority);
    match provider {
        "anthropic" => anthropic::invoke(context, authority, options, stream, cancel, scope, Some(&Diagnostics)),
        "openai" => openai::invoke(context, authority, options, stream, cancel, scope, Some(&Diagnostics)),
        "grok" => grok::invoke(context, authority, options, stream, cancel, scope),
        // Its rows were taken through the retry policy; here without its waits.
        #[cfg(feature = "gemini")]
        "gemini" => gemini::call(context, authority, options, stream, cancel, scope, &|_, _| false),
        "zai" => zai::invoke(context, authority, options, cancel, scope),
        other => chat_family::invoke(context, authority, chat_family_contract::of(other).unwrap(), options, stream, cancel, scope),
    }
}

/// What an error shows of the frozen one: its message always, the rest where the native error carries it.
fn differs(expected: &Value, actual: &RouteError) -> bool {
    let same = |name: &str, value: Value| expected[name] == value;
    let message = expected["message"].as_str().unwrap();
    // The parser's own wording after "invalid JSON:" is the engine's, not the product's.
    let same_message = |actual: &str| actual == message || message.split_once("invalid JSON: ").is_some_and(|(head, _)| actual.starts_with(&format!("{head}invalid JSON: ")));
    let same = match actual {
        RouteError::Text(TextError::Partial { partial_text, usage, aborted }) => {
            same("name", json!("TextModelPartialOutputError")) && same("partialText", json!(partial_text)) && same("usage", json!(usage)) && same("aborted", json!(aborted))
        }
        RouteError::Text(TextError::Aborted) => same("name", json!("AbortError")),
        RouteError::Invalid(actual) => same("name", json!("TextModelInvocationValidationError")) && same_message(actual),
        RouteError::Provider(failure) => {
            same_message(&failure.message) && same("name", json!(failure.name)) && same("code", json!(failure.code)) && same("status", json!(failure.status))
                && same("failureClass", json!(failure.failure_class)) && same("retryable", json!(failure.retryable)) && same("providerId", json!(failure.provider_id)) && same("causeCode", json!(failure.cause_code))
        }
        RouteError::Family(failure) => same_message(&failure.message) && same("name", json!(failure.name)) && same("code", json!(failure.code)) && same("status", json!(failure.status)),
        RouteError::Text(TextError::Code(actual)) => same_message(actual) && !matches!(expected["name"].as_str(), Some("AbortError" | "TextModelPartialOutputError" | "TextModelProviderError" | "GrokResponsesError")),
        RouteError::Stale => same("name", json!("CodevalancheDesktopSecretAuthorityError")) && same_message(STALE_AUTHORITY),
        RouteError::Unavailable(_) | RouteError::Quota(_) => false,
    };
    !same
}

/// The connections of a fixture, published in a fresh authority.
fn authority(fixture: &Value) -> (Arc<RuntimeAuthority>, Value) {
    let authority = Arc::new(RuntimeAuthority::new());
    let incarnation = apply(&authority, &json!({"operation": "challenge"}))["incarnationId"].clone();
    for frame in fixture["frames"].as_array().unwrap() {
        let mut frame = frame.clone();
        frame["incarnationId"] = incarnation.clone();
        assert_eq!(apply(&authority, &frame)["ok"], true, "setup {frame}");
    }
    (authority, incarnation)
}

/// A very long text is frozen as its length and digest.
fn frozen_text(text: &str) -> Value {
    use sha2::{Digest, Sha256};
    if text.len() < 100_000 {
        return json!(text);
    }
    let digest: String = Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect();
    json!(format!("~{}:{digest}", text.len()))
}

/// Every exchange of a fixture; panics with each one the native route answers differently.
pub(super) fn replay(fixture: &str, provider_of: impl Fn(&Value) -> (&'static str, String, String)) {
    replay_value(serde_json::from_str(fixture).unwrap(), provider_of);
}
/// A recording as it was taken, with the few answers that are different on purpose; each names its
/// reason in `text-answers-changed-on-purpose.json`. The recording itself is never edited.
pub(super) fn with_changes(recording: &str, file: &str) -> String {
    let changes: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/text-answers-changed-on-purpose.json"))).unwrap();
    let mut recorded: Value = serde_json::from_str(recording).unwrap();
    let mut changed = 0;
    for change in changes.as_array().unwrap().iter().filter(|change| change["recording"] == file) {
        let row = recorded.pointer_mut(change["row"].as_str().unwrap()).unwrap();
        assert_eq!(row["name"], change["name"], "{change}");
        let answer = &mut row[change["field"].as_str().unwrap()];
        assert_ne!(*answer, change["now"], "no longer different: {change}");
        *answer = change["now"].clone();
        changed += 1;
    }
    assert!(changed > 0, "{file} has no change on purpose");
    recorded.to_string()
}
pub(super) fn replay_value(fixture: Value, provider_of: impl Fn(&Value) -> (&'static str, String, String)) {
    let rows = fixture["exchanges"].as_array().unwrap();
    assert!(!rows.is_empty());
    let mut wrong = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let (authority, incarnation) = authority(&fixture);
        let mut frames = fixture["frames"].as_array().unwrap().clone();
        for frame in row["frames"].as_array().into_iter().flatten() {
            let mut frame = frame.clone();
            frame["incarnationId"] = incarnation.clone();
            assert_eq!(apply(&authority, &frame)["ok"], true, "setup {frame}");
            frames.push(frame);
        }
        let connection = &row["options"]["connectionId"];
        let activation = frames.iter().find(|frame| frame["operation"] == "publish" && frame["connectionId"] == *connection).map(|frame| frame["activation"]["activationId"].clone());
        let fence = json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": fixture["frames"][0]["storeEpoch"], "connectionId": connection, "mutationId": format!("revoke-{index}"), "expectedActivationId": activation});
        let (variable, ambient, key) = provider_of(row);
        let env = if row["env"] == "ambient" { BTreeMap::from([(variable.to_owned(), ambient.clone())]) } else { BTreeMap::new() };
        let cancel = Cancellation::new();
        let served = Arc::new(Served { row: row.clone(), fence, authority: authority.clone(), cancel: cancel.clone(), seen: Mutex::new(Vec::new()) });
        let dir = std::env::temp_dir().join(format!("text-replay-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let context = Context::new(dir.join("profile"), env, 1_800_000_000_000, served.clone(), Arc::new(NoCustody)).unwrap();
        let models = TextModels::new(context, authority);
        // `signal: "aborted"` cancels before the call, unless the row says when.
        let interrupts = |answer: &Value| answer["abort"] == true || answer["throws"] == "abort" || answer["chunks"].as_array().is_some_and(|chunks| chunks.iter().any(|chunk| chunk["abort"] == true));
        let later = row["abortOnDelta"] == true || match &row["served"] {
            Value::Array(answers) => answers.iter().any(interrupts),
            Value::Object(answers) => interrupts(&row["served"]) || answers.values().any(interrupts),
            _ => false,
        };
        if row["options"]["signal"] == "aborted" && !later {
            cancel.cancel();
        }
        let mut deltas = Vec::new();
        let mut observer = |text: &str| {
            deltas.push(frozen_text(text));
            if row["abortOnDelta"] == true {
                cancel.cancel();
            }
        };
        let sink: Option<&mut dyn FnMut(&str)> = if row["observe"] == true { Some(&mut observer) } else { None };
        let outcome = attempt(&models, row, sink, &cancel);
        let label = format!("{} {}", row["provider"].as_str().unwrap_or_default(), row["name"].as_str().unwrap());
        // The key travels only in the header; the fixture names it by role.
        let sent: Value = served.seen.lock().unwrap().iter().map(|request| {
            let mut request = request.clone();
            for value in request["headers"].as_object_mut().unwrap().values_mut() {
                let role = |text: String, secret: &str, name: &str| if secret.is_empty() { text } else { text.replace(secret, name) };
                *value = json!(role(role(value.as_str().unwrap().to_owned(), &key, "$key"), &ambient, "$ambient"));
            }
            request
        }).collect();
        let expected: Value = row["requests"].as_array().unwrap().iter().map(|request| {
            let mut request = request.clone();
            request.as_object_mut().unwrap().remove("redirect");
            // The Gemini rows froze the one header that matters.
            if let Some(key) = request.as_object_mut().unwrap().remove("key") {
                request["headers"] = json!({"content-type": "application/json", "x-goog-api-key": key});
            }
            request
        }).collect();
        if sent != expected {
            wrong.push(format!("{label}: requests\n  frozen {expected}\n  native {sent}"));
        }
        if row.get("deltas").is_some_and(|frozen| *frozen != json!(deltas)) {
            wrong.push(format!("{label}: deltas\n  frozen {}\n  native {deltas:?}", row["deltas"]));
        }
        let frozen = &row["outcome"];
        let same = match &outcome {
            Ok(answer) => frozen["ok"]["text"] == frozen_text(&answer.text) && frozen["ok"]["usage"] == answer.usage,
            Err(error) => frozen["error"].is_object() && !differs(&frozen["error"], error),
        };
        if !same {
            wrong.push(format!("{label}: outcome\n  frozen {frozen}\n  native {outcome:?}"));
        }
    }
    assert!(wrong.is_empty(), "{} differences in {} exchanges:\n{}", wrong.len(), rows.len(), wrong.join("\n"));
}
/// The one key of a fixture that names a single provider.
pub(super) fn single(fixture: &str, variable: &'static str) -> impl Fn(&Value) -> (&'static str, String, String) {
    let fixture: Value = serde_json::from_str(fixture).unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let (ambient, key) = (text(&fixture["ambientKey"]), text(&fixture["keys"]["live"]));
    move |_| (variable, ambient.clone(), key.clone())
}

struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    /// A refused call never gets here: the refusal of the row then reads as a network one.
    fn stream_cancellable(&self, _: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
/// The route with no connection and no network.
pub(super) fn offline() -> TextModels {
    let dir = std::env::temp_dir().join(format!("text-replay-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    TextModels::new(Context::new(dir.join("profile"), BTreeMap::new(), 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(NoCustody)).unwrap(), Arc::new(RuntimeAuthority::new()))
}
/// Rows that end before any request, through the whole route.
pub(super) fn refusals(fixture: &str, table: &str) {
    let fixture: Value = serde_json::from_str(fixture).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let authority_file = dir.path().join("authority");
    std::fs::write(&authority_file, json!({"version": 1, "epoch": "epoch-1"}).to_string()).unwrap();
    let mut wrong = Vec::new();
    for row in fixture[table].as_array().unwrap() {
        let authority = authority(&fixture).0;
        let mut env = BTreeMap::new();
        if let Some(path) = row["env"]["path"].as_str() {
            let path = path.replace("$file", authority_file.to_str().unwrap()).replace("$missing", dir.path().join("missing").to_str().unwrap());
            env.insert("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH".to_owned(), path);
        }
        if let Some(epoch) = row["env"]["epoch"].as_str() {
            env.insert("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH".to_owned(), epoch.to_owned());
        }
        let options = &row["options"];
        if let Some(resolved) = row.get("resolved") {
            let native = resolve_provider(options["modelId"].as_str().unwrap()).ok();
            if json!(native) != *resolved {
                wrong.push(format!("{}: resolved\n  frozen {resolved}\n  native {native:?}", row["name"]));
            }
        }
        let cancel = Cancellation::new();
        if options["signal"] == "aborted" {
            cancel.cancel();
        }
        let context = Context::new(dir.path().join("profile"), env, 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(NoCustody)).unwrap();
        let native = TextModels::new(context, authority).invoke(options, None, &cancel);
        let mut frozen = row["outcome"]["error"].clone();
        if native.as_ref().err().is_none_or(|error| differs(&frozen, error)) {
            frozen["options"] = options.clone();
            wrong.push(format!("{}: outcome\n  frozen {frozen}\n  native {native:?}", row["name"]));
        }
    }
    assert!(wrong.is_empty(), "{} differences:\n{}", wrong.len(), wrong.join("\n"));
}

#[path = "text-route-limits.rs"]
mod limits;
