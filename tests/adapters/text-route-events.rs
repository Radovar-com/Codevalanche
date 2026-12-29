//! Native text-model behavior regression tests.
use super::*;
use crate::connections_runtime::RuntimeAuthority;
use crate::text_models::TextModels;
use crate::{Cancellation, Context, HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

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
struct Scripted {
    status: u16,
    body: String,
}
impl HttpTransport for Scripted {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    fn stream_cancellable(&self, _: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        Ok(HttpStreamResponse { status: self.status, headers: BTreeMap::new(), reader: Box::new(std::io::Cursor::new(self.body.clone().into_bytes())) })
    }
}
#[test]
fn the_log_code_of_an_error_is_its_code_or_a_name_derived_one() {
    // Bare errors and irregular names use the native fallback code.
    assert_eq!(log_code(None, "Error"), "CV_LOG_ai_textModels_Error");
    assert_eq!(log_code(Some("has spaces"), "Error"), "CV_LOG_ai_textModels_Error");
    assert_eq!(log_code(None, "Odd Name! with spaces and a very long tail beyond forty characters"), "CV_LOG_ai_textModels_Odd_Name__with_spaces_and_a_very_long_ta");
    assert_eq!(log_code(Some("zai_quota_unavailable"), "ZaiTextModelRuntimeError"), "zai_quota_unavailable");
}

#[test]
fn the_logger_redaction_rule_hides_counts_and_secrets_by_name() {
    let shown = redact_like_the_log(&json!({
        "aiUsageTokensIn": 1, "totalTokens": 2, "tokens": 3, "tokenCount": 4, "maxOutputTokensPresent": true, "apiKey": "k", "x-api-key": "k", "api_key": "k",
        "privateKey": "k", "private key": "k", "prompt": "p", "contentType": "t", "latencyMs": 5, "missing": null, "nested": {"authorization": "a", "provider": "zai"},
    }));
    assert_eq!(
        shown,
        json!({
            "aiUsageTokensIn": "[redacted]", "totalTokens": "[redacted]", "tokens": 3, "tokenCount": 4, "maxOutputTokensPresent": "[redacted]", "apiKey": "[redacted]",
            "x-api-key": "[redacted]", "api_key": "[redacted]", "privateKey": "[redacted]", "private key": "[redacted]", "prompt": "[redacted]", "contentType": "t",
            "latencyMs": 5, "missing": null, "nested": {"authorization": "[redacted]", "provider": "zai"},
        })
    );
}

#[derive(Default)]
struct Usage(Mutex<Vec<UsageEntry>>);
impl TextUsageSink for Usage {
    fn record(&self, usage: UsageEntry) {
        self.0.lock().unwrap().push(usage);
    }
}

#[test]
fn every_call_that_reaches_the_provider_leaves_one_usage_entry_and_no_other_does() {
    let dir = std::env::temp_dir().join(format!("route-usage-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let run = |model: &str, status: u16, body: String, identity: &CallIdentity| {
        let env = BTreeMap::from([("ZAI_API_KEY".to_owned(), "zai-synthetic-key".to_owned())]);
        let context = Context::new(dir.join("profile"), env, 1_800_000_000_000, Arc::new(Scripted { status, body }), Arc::new(NoCustody)).unwrap();
        let usage = Arc::new(Usage::default());
        let models = TextModels::new(context, Arc::new(RuntimeAuthority::new())).with_usage(usage.clone());
        let result = models.invoke_as(&json!({"modelId": model, "prompt": "p", "maxOutputTokens": 4096}), None, &Cancellation::new(), identity);
        let entries = usage.0.lock().unwrap().clone();
        (result.is_ok(), entries)
    };
    let who = CallIdentity { tenant_id: None, user_id: None, request_id: Some("req-9".into()) };
    let counted = json!({"id": "m", "content": [{"type": "text", "text": "answer"}], "usage": {"input_tokens": 11, "output_tokens": 3, "cache_read_input_tokens": 2}}).to_string();
    let (ok, entries) = run("zai:glm-5.2", 200, counted, &who);
    assert!(ok);
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!((entry.provider.as_str(), entry.model_id.as_str(), entry.success), ("zai", "zai:glm-5.2", true));
    assert_eq!((entry.input_tokens, entry.output_tokens, entry.total_tokens, entry.cache_read_tokens), (Some(11), Some(3), Some(14), Some(2)));
    assert_eq!((entry.source.as_deref(), entry.billing_mode, entry.request_id.as_deref()), (Some("provider"), "metered_api", Some("req-9")));
    // A failed call is recorded with no counts.
    let (ok, entries) = run("zai:glm-5.2", 429, String::new(), &CallIdentity::default());
    assert!(!ok);
    assert_eq!((entries.len(), entries[0].success, entries[0].input_tokens, entries[0].request_id.clone()), (1, false, None, None));
    // A call validation refuses never reached a provider: nothing to record.
    let (ok, entries) = run("zai:glm-4", 200, String::new(), &CallIdentity::default());
    assert!(!ok && entries.is_empty());
}

#[derive(Default)]
struct Events(Mutex<Vec<Value>>);
impl TextEvents for Events {
    fn record(&self, event: EventRecord) {
        let mut line = redact_like_the_log(&event.fields);
        for (name, value) in [("level", event.level), ("scope", event.scope), ("msg", event.message)] {
            line[name] = json!(value);
        }
        self.0.lock().unwrap().push(line);
    }
}
#[test]
fn every_frozen_call_writes_the_same_lines() {
    use crate::text_models::{FamilyFailure, ProviderFailure};
    let fixture: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/text-route-events-node.json"))).unwrap();
    let dir = tempfile::tempdir().unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let events = Arc::new(Events::default());
        let part = |name: &str| case["identity"][name].as_str().map(str::to_owned);
        let identity = CallIdentity { tenant_id: part("tenantId"), user_id: part("userId"), request_id: part("requestId") };
        let options = &case["options"];
        let model = options["modelId"].as_str().unwrap();
        let mut frozen = case["events"].clone();
        let raised = frozen.as_array().unwrap().iter().find_map(|event| event.get("err")).cloned();
        match raised {
            // An error the provider raised: the lines the route writes around it.
            Some(err) if model.starts_with("zai:") => {
                let text = |name: &str| err[name].as_str().unwrap_or_default().to_owned();
                let status = err["status"].as_u64().map(|status| status as u16);
                let error = match err["name"].as_str().unwrap() {
                    "AbortError" => RouteError::Text(TextError::Aborted),
                    "MoonshotChatCompletionsError" => RouteError::Family(FamilyFailure { name: "MoonshotChatCompletionsError", code: text("code"), message: text("message"), status }),
                    "ZaiTextModelRuntimeError" => RouteError::Provider(ProviderFailure { name: "ZaiTextModelRuntimeError", message: text("message"), code: "zai_quota_unavailable", status, failure_class: "rate_limit", retryable: false, provider_id: None, cause_code: None }),
                    "TextModelProviderError" => RouteError::Provider(ProviderFailure::response_for("zai", "empty_response", false)),
                    "Error" => RouteError::Text(TextError::Code(text("message"))),
                    other => panic!("{other}"),
                };
                started(events.as_ref(), "zai", model, options);
                failed(events.as_ref(), "zai", model, 1, &error, &identity);
            }
            _ => {
                let counted = frozen.as_array().unwrap().iter().any(|event| event["usageSource"] == "provider");
                let mut body = json!({"id": "m", "content": [{"type": "text", "text": "answer"}]});
                if counted {
                    body["usage"] = json!({"input_tokens": 11, "output_tokens": 3});
                }
                let env = BTreeMap::from([("ZAI_API_KEY".to_owned(), "zai-synthetic-key".to_owned())]);
                let context = Context::new(dir.path().join("profile"), env, 1_800_000_000_000, Arc::new(Scripted { status: 200, body: body.to_string() }), Arc::new(NoCustody)).unwrap();
                let models = TextModels::new(context, Arc::new(RuntimeAuthority::new())).with_events(events.clone());
                match models.invoke_as(options, None, &Cancellation::new(), &identity) {
                    Ok(answer) => assert_eq!(case["outcome"]["ok"]["text"], answer.text, "{case}"),
                    Err(error) => assert_eq!(case["outcome"]["error"]["message"], error.message(), "{case}"),
                }
            }
        }
        let mut native = events.0.lock().unwrap().clone();
        for event in frozen.as_array_mut().unwrap().iter_mut().chain(&mut native) {
            let usage = event["scope"] == "ai.usage";
            let line = event.as_object_mut().unwrap();
            // The clock is not part of the answer, and the old logger added the identity of the request to every line.
            for name in ["latencyMs", "aiUsageLatencyMs", "tenantId", "userId"] {
                line.remove(name);
            }
            if !usage {
                line.remove("requestId");
            }
        }
        assert_eq!(json!(native), frozen, "{}", case["name"]);
    }
}
