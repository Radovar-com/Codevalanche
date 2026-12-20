//! Budgeting occurs while handle_chat holds the actual slot lease. A qualified
//! native context stop avoids a second render/tokenization; the legacy fallback
//! counts exactly. Unsupported runtimes never receive a byte/character estimate.
use super::*;

const MAX_TOKEN_REPLY: u64 = 16 * 1024 * 1024;

/// Counts only, never raw prompts. Exact request+authority reuse deliberately
/// avoids adding separately tokenized BPE prefixes and suffixes.
#[derive(Default)]
struct BudgetCache(std::sync::Mutex<std::collections::VecDeque<(String, (u64, String))>>);
impl BudgetCache {
    fn get(&self, key: &str) -> Option<(u64, String)> {
        self.0.lock().ok()?.iter().find(|(known, _)| known == key).map(|(_, count)| count.clone())
    }
    fn put(&self, key: String, count: (u64, String)) {
        if let Ok(mut entries) = self.0.lock() {
            entries.retain(|(known, _)| known != &key);
            if entries.len() == 32 { entries.pop_front(); }
            entries.push_back((key, count));
        }
    }
}
fn budget_cache() -> &'static BudgetCache {
    static CACHE: std::sync::OnceLock<BudgetCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(BudgetCache::default)
}

fn digest(bytes: &[u8]) -> String {
    codevalanche_sha256::sha256_hex(bytes)
}
/// b10453 /props exposes the lexer's source, which drops one final LF.
/// Reconstruct that exact pinned byte sequence; never trim arbitrary text.
/// common/jinja/lexer.cpp:39-53. The launch still verifies the original file.
fn template_matches_pin(template: &str, template_sha: &str, expected: &str) -> bool {
    if expected == template_sha {
        return true;
    }
    let mut original = Vec::with_capacity(template.len() + 1);
    original.extend_from_slice(template.as_bytes());
    original.push(b'\n');
    digest(&original) == expected
}
fn valid_digest(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Any llama.cpp build `b12977` or newer supports `--no-context-shift` default,
/// `-n -1`, `/tokenize`, `/apply-template` and `timings_per_token`.
fn supports_llama_request_budget(version: Option<&str>) -> bool {
    let Some(version) = version else {
        return false;
    };
    version
        .trim()
        .strip_prefix('b')
        .and_then(|digits| digits.parse::<u64>().ok())
        .is_some_and(|build| build >= 12977)
}

/// Facts from the final owned launch vector, never from a chat caller.
/// b10453 defaults to no context shift and unlimited server prediction, and
/// so does b12977+ (its `--help`: context shift "default: disabled",
/// n-predict "default: -1"). A
/// qualified profile may override either, so inspect the effective flags.
pub(super) fn record_launch_policy(receipt: &mut Value, args: &[String], env: &[(String, String)]) {
    if !supports_llama_request_budget(receipt["runtimeVersion"].as_str()) {
        return;
    }
    let mut context_shift = false;
    let mut predict = Some(-1_i64);
    let mut known = !env.iter().any(|(key, _)| matches!(key.as_str(), "LLAMA_ARG_CONTEXT_SHIFT" | "LLAMA_ARG_N_PREDICT"));
    for (index, arg) in args.iter().enumerate() {
        match arg.as_str() {
            "--context-shift" => context_shift = true,
            "--no-context-shift" => context_shift = false,
            "-n" | "--predict" | "--n-predict" => {
                predict = args.get(index + 1).and_then(|n| n.parse().ok());
                known &= predict.is_some();
            }
            _ if arg.starts_with("--context-shift=") || arg.starts_with("--no-context-shift=")
                || arg.starts_with("--predict=") || arg.starts_with("--n-predict=")
                || (arg.starts_with("-n") && !arg.starts_with("--")) => known = false,
            _ => {}
        }
    }
    receipt["requestBudgetCapabilities"] = json!({"version":1,"source":"host_launch_argv_b12977",
        "contextShift":known.then_some(context_shift),"serverPredictionLimit":if known { predict } else { None },
        "nativeContextStop":known && !context_shift && predict == Some(-1)});
}

/// The native engine counts the real rendered prompt once and stops at its
/// loaded context. This mode is explicit; legacy policies retain their margin
/// and exact-tokenizer path. Small caller/model limits still travel unchanged.
fn native_context_budget(
    body: &mut Value, policy: &Value, receipt: &Value, capacity: u64,
    local: Option<u64>, explicit: Option<u64>, authority: (&str, u64),
) -> Option<Value> {
    let capability = &receipt["requestBudgetCapabilities"];
    if policy["mode"] != "native_context" || policy["margin"] != 0
        || !supports_llama_request_budget(receipt["runtimeVersion"].as_str()) || capability["version"] != 1
        || capability["source"] != "host_launch_argv_b12977"
        || capability["nativeContextStop"] != true || capability["contextShift"] != false
        || capability["serverPredictionLimit"] != -1
    {
        return None;
    }
    let (instance, generation) = authority;
    let request_sha = digest(body.to_string().as_bytes());
    // A limit at least as large as the whole context cannot bind before the
    // native context stop. -1 therefore preserves both Automatic and that cap.
    let limit = explicit.into_iter().chain(local).min().filter(|n| *n < capacity);
    let prediction = limit.map_or(json!(-1), |n| json!(n));
    body["max_tokens"] = prediction.clone();
    Some(json!({"version":1,"mode":"native_context","engineInstanceId":instance,"engineGeneration":generation,
        "planId":receipt["planId"],"artifactSha256":receipt["artifactSha256"],"runtimeDescriptorSha256":receipt["runtimeDescriptorSha256"],
        "requestSha256":request_sha,"capacity":capacity,"promptTokens":null,"margin":0,
        "explicitLimit":explicit,"localRequestBudget":local,"maxOutputTokens":limit,"nPredict":prediction}))
}

fn read_json(response: ureq::Response) -> Option<Value> {
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_TOKEN_REPLY + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_TOKEN_REPLY {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn text_request_supported(body: &Value) -> bool {
    let Some(object) = body.as_object() else {
        return false;
    };
    // Deliberate allowlist: new modalities/options require their own exact-count
    // qualification rather than silently inheriting a text-tokenizer proof.
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "model"
                | "messages"
                | "stream"
                | "tools"
                | "tool_choice"
                | "stream_options"
                | "reasoning_effort"
                | "chat_template_kwargs"
                | "reasoning_budget_tokens"
                | "reasoning_budget_message"
                | "parallel_tool_calls"
                | "stop"
                | "response_format"
                | "temperature"
                | "top_p"
                | "top_k"
                | "seed"
                | "max_tokens"
                | "repeat_penalty"
                | "cache_prompt"
                | "timings_per_token"
        )
    }) {
        return false;
    }
    body["messages"].as_array().is_some_and(|messages| {
        !messages.is_empty()
            && messages.iter().all(|message| {
                let Some(fields) = message.as_object() else {
                    return false;
                };
                fields.keys().all(|key| {
                    matches!(
                        key.as_str(),
                        "role"
                            | "content"
                            | "reasoning_content"
                            | "tool_calls"
                            | "tool_call_id"
                            | "name"
                            | "function_call"
                    )
                }) && (message["content"].is_string()
                    || (message["content"].is_null()
                        && message["role"] == "assistant"
                        && message["tool_calls"].is_array()))
                    && message
                        .get("reasoning_content")
                        .is_none_or(|value| value.is_string() || value.is_null())
            })
    })
}

fn selected_text_template<'a>(body: &Value, props: &'a Value) -> Option<&'a str> {
    // b10453 uses process_mtmd_prompt for a multimodal runtime. Even a text-only
    // request on that path is not qualified by our ordinary /tokenize proof.
    if ["vision", "video", "audio"]
        .iter()
        .any(|kind| props["modalities"][kind].as_bool() != Some(false))
    {
        return None;
    }
    let default = props["chat_template"].as_str().filter(|s| !s.is_empty())?;
    // common/chat.cpp: common_chat_tools_to_json_oaicompat returns null for no
    // tools; common_chat_templates_apply_jinja then selects tool_use only for
    // a nonempty parsed tool list. /props exposes that variant only with Jinja.
    let selected = if body["tools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty())
    {
        match props.get("chat_template_tool_use") {
            None | Some(Value::Null) => default,
            Some(Value::String(template)) if template.is_empty() => default,
            Some(Value::String(template)) => template,
            _ => return None,
        }
    } else {
        default
    };
    (!selected.contains("strftime_now")).then_some(selected)
}

/// The same b10453 parser renders /apply-template and /v1/chat/completions.
/// Inference tokenizes that result with add_special=true, parse_special=true:
/// https://github.com/ggml-org/llama.cpp/blob/b10453/tools/server/server-context.cpp
/// (handle_completions_impl, post_apply_template, post_tokenize). Both options
/// MUST be explicit because /tokenize defaults add_special to false.
#[cfg(test)]
fn count_and_apply(
    body: &mut Value, policy: &Value, receipt: &Value, instance: &str, generation: u64,
    call: impl FnMut(&str, Option<&Value>) -> Option<Value>,
) -> Result<Option<Value>, &'static str> {
    count_and_apply_cached(body, policy, receipt, instance, generation, &BudgetCache::default(), call)
}

fn count_and_apply_cached(
    body: &mut Value,
    policy: &Value,
    receipt: &Value,
    instance: &str,
    generation: u64,
    cache: &BudgetCache,
    mut call: impl FnMut(&str, Option<&Value>) -> Option<Value>,
) -> Result<Option<Value>, &'static str> {
    if !text_request_supported(body)
        || policy["version"] != 1
        || !valid_digest(&receipt["artifactSha256"])
        || !valid_digest(&receipt["runtimeDescriptorSha256"])
        || receipt["planId"].as_str().is_none()
    {
        return Ok(None);
    }
    let Some(capacity) = receipt["observed"]["contextPerSlot"]
        .as_u64()
        .filter(|v| *v > 0)
    else {
        return Ok(None);
    };
    if receipt["accepted"]["contextPerSlot"].as_u64() != Some(capacity) {
        return Ok(None);
    }
    // Owner Q1: no fixed per-answer cap. An explicit local budget is optional and only
    // ever tightens G = min(explicit, C - P - M); when absent the receipt records null.
    let local = policy["localRequestBudget"].as_u64().filter(|v| *v > 0);
    let Some(margin) = policy["margin"].as_u64() else {
        return Ok(None);
    };
    let explicit = body["max_tokens"].as_u64().filter(|v| *v > 0);
    if let Some(proof) = native_context_budget(body, policy, receipt, capacity, local, explicit, (instance, generation)) {
        return Ok(Some(proof));
    }
    let Some(props) = call("/props", None) else {
        return Ok(None);
    };
    let Some(template) = selected_text_template(body, &props) else {
        return Ok(None);
    };
    let template_sha = digest(template.as_bytes());
    if let Some(expected) = receipt["templateSha256"].as_str() {
        if !template_matches_pin(template, &template_sha, expected) {
            return Ok(None);
        }
    }
    let request_sha = digest(body.to_string().as_bytes());
    // Artifact/runtime bytes bind the tokenizer. Props are read on every call
    // so changed template variants/metadata cannot inherit a prior count.
    let cache_key = digest(json!({"body":body,"policy":policy,"receipt":receipt,
        "props":props,"instance":instance,"generation":generation}).to_string().as_bytes());
    let (prompt_tokens, prompt_sha) = if let Some(count) = cache.get(&cache_key) { count } else {
        let Some(rendered) = call("/apply-template", Some(body)) else {
            return Ok(None);
        };
        let Some(prompt) = rendered["prompt"].as_str() else {
            return Ok(None);
        };
        let Some(tokenized) = call(
            "/tokenize",
            Some(
                &json!({"content":prompt,"add_special":true,"parse_special":true,"with_pieces":false}),
            ),
        ) else {
            return Ok(None);
        };
        let Some(tokens) = tokenized["tokens"].as_array().filter(|a| {
            !a.is_empty()
                && a.iter()
                    .all(|v| v.as_u64().is_some_and(|n| n <= i32::MAX as u64))
        }) else {
            return Ok(None);
        };
        let prompt_tokens = tokens.len() as u64;
            let count = (prompt_tokens, digest(prompt.as_bytes()));
        cache.put(cache_key, count.clone());
        count
    };
    let available = capacity
        .saturating_sub(prompt_tokens)
        .saturating_sub(margin);
    if available == 0 {
        return Err(CONTEXT_WINDOW_EXCEEDED_ERROR);
    }
    let generated = available
        .min(local.unwrap_or(u64::MAX))
        .min(explicit.unwrap_or(u64::MAX));
    body["max_tokens"] = json!(generated);
    Ok(Some(
        json!({"version":1,"engineInstanceId":instance,"engineGeneration":generation,
        "planId":receipt["planId"],"artifactSha256":receipt["artifactSha256"],"runtimeDescriptorSha256":receipt["runtimeDescriptorSha256"],
        "templateSha256":template_sha,"requestSha256":request_sha,"renderedPromptSha256":prompt_sha,
        "addSpecial":true,"parseSpecial":true,"capacity":capacity,"promptTokens":prompt_tokens,"margin":margin,
        "explicitLimit":explicit,"localRequestBudget":local,"maxOutputTokens":generated}),
    ))
}

fn budget_refusal(code: &'static str) -> (u16, Value) {
    (400, refusal_envelope(code))
}

pub(super) fn apply(
    config: &HostConfig,
    slot: Option<usize>,
    parsed: &Value,
    body: &mut Value,
    chat_url: &str,
    upstream_auth: Option<&str>,
) -> Result<Option<Value>, (u16, Value)> {
    let Some(policy) = parsed.get("codevalanche_request_budget") else {
        return Ok(None);
    };
    if policy["version"] != 1 {
        return Ok(None);
    }
    if config.dialect != "openai-compatible" {
        return Ok(None);
    }
    let (Backing::Managed(pool), Some(slot)) = (&config.backing, slot) else {
        return Ok(None);
    };
    let receipt = {
        let resident = pool.slots[slot].lock().map_err(|_| {
            let failure = ManagedSlotFailure::Internal("backing_not_resident".to_string());
            (failure.status(), failure.envelope())
        })?;
        resident
            .backing
            .as_ref()
            .and_then(|backing| backing.execution_receipt.clone())
    };
    let Some(receipt) = receipt else {
        return Ok(None);
    };
    if !supports_llama_request_budget(receipt["runtimeVersion"].as_str()) {
        return Ok(None);
    }
    // Only this reviewed runtime supports per-token timings on the chat wire.
    body["timings_per_token"] = json!(true);
    let Some(origin) = chat_url.strip_suffix("/v1/chat/completions") else {
        return Ok(None);
    };
    // No redirects, caller URLs or environment proxy. The owned backing URL
    // came from this exact slot while its lease is held.
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(10))
        .build();
    let generation = config.generation();
    count_and_apply_cached(
        body,
        policy,
        &receipt,
        &config.engine_instance_id,
        generation,
        budget_cache(),
        |endpoint, data| {
            if parsed["requestId"]
                .as_str()
                .is_some_and(|id| config.cancellations.is_cancelled(id))
            {
                return None;
            }
            let url = format!("{origin}{endpoint}");
            let mut request = if data.is_some() {
                agent.post(&url)
            } else {
                agent.get(&url)
            };
            if let Some(auth) = upstream_auth {
                request = request.set("Authorization", auth);
            }
            let response = if let Some(data) = data {
                request.send_json(data)
            } else {
                request.call()
            }
            .ok()?;
            read_json(response)
        },
    )
    .map_err(budget_refusal)
}

/// 6 Dec 2026 (1.1.80.1): exact BPE token counting via llama-server's own
/// `/apply-template` + `/tokenize` endpoints, so `/v1/messages/count_tokens`
/// does not undercount prompts by thousands of tokens using `chars/4`.
pub(super) fn count_tokens_on_origin(
    origin: &str,
    upstream_auth: Option<&str>,
    body: &Value,
) -> Result<u64, &'static str> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(5))
        .build();
    let post = |endpoint: &str, payload: &Value| -> Option<Value> {
        let url = format!("{origin}{endpoint}");
        let mut req = agent.post(&url);
        if let Some(auth) = upstream_auth {
            req = req.set("Authorization", auth);
        }
        let response = req.send_json(payload).ok()?;
        read_json(response)
    };
    let prompt = if body.get("messages").is_some() {
        let rendered = post("/apply-template", body).ok_or("tokenize_apply_template_failed")?;
        rendered["prompt"]
            .as_str()
            .ok_or("tokenize_apply_template_missing_prompt")?
            .to_owned()
    } else if let Some(content) = body.get("content").and_then(Value::as_str) {
        content.to_owned()
    } else {
        return Err("tokenize_body_missing_messages_or_content");
    };
    let tokenized = post(
        "/tokenize",
        &json!({"content": prompt, "add_special": true, "parse_special": true, "with_pieces": false}),
    )
    .ok_or("tokenize_upstream_failed")?;
    let tokens = tokenized["tokens"]
        .as_array()
        .filter(|arr| arr.iter().all(|v| v.as_u64().is_some_and(|n| n <= i32::MAX as u64)))
        .ok_or("tokenize_response_invalid")?;
    Ok(tokens.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    mod failure_tests;

    #[test]
    fn count_tokens_on_origin_renders_template_and_calls_llama_tokenize() {
        let server = tiny_http::Server::http("127.0.0.1:0").expect("bind mock llama");
        let port = server.server_addr().to_ip().unwrap().port();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                let mut req = server.recv().expect("recv");
                let auth = req
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.as_str().to_string());
                assert_eq!(auth.as_deref(), Some("Bearer secret-k"));
                let mut raw = String::new();
                req.as_reader().read_to_string(&mut raw).unwrap();
                let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
                match req.url() {
                    "/apply-template" => {
                        let parsed: Value = serde_json::from_str(&raw).unwrap();
                        assert!(parsed["messages"].is_array());
                        req.respond(tiny_http::Response::from_string(r#"{"prompt":"<|im_start|>user\nhi<|im_end|>"}"#).with_header(header)).unwrap();
                    }
                    "/tokenize" => {
                        let parsed: Value = serde_json::from_str(&raw).unwrap();
                        assert_eq!(parsed["add_special"], json!(true));
                        assert_eq!(parsed["parse_special"], json!(true));
                        req.respond(tiny_http::Response::from_string(r#"{"tokens":[1,2,3,4,5,6,7]}"#).with_header(header)).unwrap();
                    }
                    other => panic!("unexpected endpoint: {other}"),
                }
            }
        });
        let count = count_tokens_on_origin(
            &format!("http://127.0.0.1:{port}"),
            Some("Bearer secret-k"),
            &json!({"messages": [{"role": "user", "content": "hi"}]}),
        )
        .expect("exact count");
        assert_eq!(count, 7);
        handle.join().unwrap();
    }

    #[test]
    fn host_whitelist_preserves_explicit_template_controls_and_refuses_wrong_types() {
        let base = json!({"model":"m","stream":false,"messages":[{"role":"user","content":"text"}]});
        let mut body = base.clone();
        body["chat_template_kwargs"] = json!({"enable_thinking":false,"reasoning_effort":"low"});
        body["reasoning_budget_tokens"] = json!(42);
        body["reasoning_budget_message"] = json!("Finish reasoning.");
        let forwarded = validate_chat_request(&body).unwrap();
        for field in ["chat_template_kwargs", "reasoning_budget_tokens", "reasoning_budget_message"] {
            assert_eq!(forwarded[field], body[field], "{field}");
        }
        for (field, value, error) in [
            ("chat_template_kwargs", json!([]), "chat_template_kwargs_not_object"),
            ("chat_template_kwargs", json!({"enable_thinking":"false"}), "chat_enable_thinking_not_boolean"),
            ("reasoning_budget_tokens", json!(-2), "chat_reasoning_budget_tokens_invalid"),
            ("reasoning_budget_tokens", json!(1.5), "chat_reasoning_budget_tokens_invalid"),
            ("reasoning_budget_message", json!(3), "chat_reasoning_budget_message_not_string"),
        ] {
            let mut invalid = base.clone(); invalid[field] = value;
            assert_eq!(validate_chat_request(&invalid).unwrap_err(), error);
        }
        assert!(validate_chat_request(&base).unwrap().get("chat_template_kwargs").is_none());
    }
    #[test]
    fn an_identical_budget_request_reuses_only_its_exact_count() {
        let mut calls = Vec::new();
        let cache = BudgetCache::default();
        for _ in 0..2 {
            let mut body = json!({"model":"fixture","messages":[{"role":"user","content":"a"}]});
            let proof = count_and_apply_cached(&mut body, &production_policy(), &receipt(), "cache-fixture", 1, &cache,
                |endpoint, _| {
                    calls.push(endpoint.to_string());
                    Some(match endpoint { "/props" => modality_props(), "/apply-template" => json!({"prompt":"a"}), _ => json!({"tokens":[1]}) })
                }).unwrap().unwrap();
            assert_eq!(proof["promptTokens"], 1);
            assert_eq!(body["max_tokens"], 89);
        }
        assert_eq!(calls.iter().filter(|s| *s == "/props").count(), 2, "always revalidate props");
        assert_eq!(calls.iter().filter(|s| *s == "/apply-template").count(), 1);
        assert_eq!(calls.iter().filter(|s| *s == "/tokenize").count(), 1);
    }

    #[test]
    fn budget_reuse_invalidates_every_prompt_and_load_authority_and_keeps_bpe_boundaries_exact() {
        let base = json!({"model":"m","messages":[{"role":"user","content":"a"}],"tools":[]});
        for dimension in ["model", "suffix", "tools", "template", "tokenizer", "artifact", "runtime", "context", "plan", "instance", "generation", "policy"] {
            let cache = BudgetCache::default();
            let mut tokenizations = 0;
            for changed in [false, true] {
                let mut body = base.clone();
                let mut props = modality_props();
                let mut r = receipt();
                let mut policy = production_policy();
                let mut instance = "one";
                let mut generation = 1;
                if changed {
                    match dimension {
                        "model" => body["model"] = json!("another"),
                        "suffix" => body["messages"][0]["content"] = json!("ab"),
                        "tools" => body["tools"] = json!([{"type":"function","function":{"name":"new","parameters":{}}}]),
                        "template" => props["chat_template"] = json!("changed template"),
                        "tokenizer" => props["tokenizer"] = json!("changed tokenizer"),
                        "artifact" => r["artifactSha256"] = json!("c".repeat(64)),
                        "runtime" => r["runtimeDescriptorSha256"] = json!("d".repeat(64)),
                        "context" => { r["accepted"]["contextPerSlot"] = json!(101); r["observed"]["contextPerSlot"] = json!(101); },
                        "plan" => r["planId"] = json!("new plan"),
                        "instance" => instance = "two",
                        "generation" => generation = 2,
                        "policy" => policy["margin"] = json!(11),
                        _ => unreachable!(),
                    }
                }
                let expected_prompt = if dimension == "suffix" && changed { "ab" } else { "a" };
                let proof = count_and_apply_cached(&mut body, &policy, &r, instance, generation, &cache,
                    |endpoint, data| Some(match endpoint {
                        "/props" => props.clone(),
                        "/apply-template" => json!({"prompt":expected_prompt}),
                        "/tokenize" => {
                            tokenizations += 1;
                            assert_eq!(data.unwrap()["content"], expected_prompt);
                            // Fixture BPE: tokenize("a") + tokenize("b") would
                            // have two tokens; the full "ab" is ONE token.
                            json!({"tokens":[9]})
                        },
                        _ => unreachable!(),
                    })).unwrap().unwrap();
                assert_eq!(proof["promptTokens"], 1, "{dimension}");
            }
            assert_eq!(tokenizations, 2, "must invalidate {dimension}");
        }
    }
    fn receipt() -> Value {
        json!({"planId":"plan-1","artifactSha256":"a".repeat(64),"runtimeDescriptorSha256":"b".repeat(64),
        "accepted":{"contextPerSlot":100},"observed":{"contextPerSlot":100}})
    }
    fn modality_props() -> Value {
        json!({"chat_template":"main fixture","modalities":{"vision":false,"video":false,"audio":false}})
    }
    fn gate_fixture(mut body: Value, props: Value) -> (Option<Value>, Value) {
        body["max_tokens"] = json!(17);
        let result = count_and_apply(
            &mut body,
            &json!({"version":1,"margin":10}),
            &receipt(),
            "instance",
            1,
            |endpoint, _| {
                Some(match endpoint {
                    "/props" => props.clone(),
                    "/apply-template" => json!({"prompt":"rendered"}),
                    _ => json!({"tokens":[1,2,3]}),
                })
            },
        )
        .unwrap();
        (result, body)
    }
    #[test]
    fn multimodal_or_unproven_render_paths_stay_uncapped() {
        let plain = json!({"messages":[{"role":"user","content":"text"}]});
        for body in [
            json!({"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"fixture"}}]}]}),
            json!({"messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"fixture","format":"wav"}}]}]}),
            json!({"messages":[{"role":"assistant","content":"text","audio":{"id":"fixture"}}]}),
            json!({"messages":[{"role":"user","content":"text"}],"images":["fixture"]}),
        ] {
            let (proof, unchanged) = gate_fixture(body, modality_props());
            assert!(
                proof.is_none(),
                "a text tokenizer cannot count media embeddings"
            );
            assert_eq!(unchanged["max_tokens"], 17);
        }
        for props in [
            json!({"chat_template":"main fixture"}),
            json!({"chat_template":"main fixture","modalities":{"vision":true,"video":false,"audio":false}}),
            json!({"chat_template":"main fixture","modalities":{"vision":false,"video":true,"audio":false}}),
            json!({"chat_template":"main fixture","modalities":{"vision":false,"video":false,"audio":true}}),
        ] {
            assert!(
                gate_fixture(plain.clone(), props).0.is_none(),
                "mtmd is not the ordinary tokenize path"
            );
        }
    }
    #[test]
    fn proof_and_dynamic_guard_follow_the_runtime_selected_tool_template() {
        let mut props = modality_props();
        props["chat_template_tool_use"] = json!("alternate fixture");
        let tools = json!({"messages":[{"role":"user","content":"text"}],"tools":[{"type":"function","function":{"name":"probe","parameters":{}}}]});
        let proof = gate_fixture(tools.clone(), props.clone()).0.unwrap();
        assert_eq!(proof["templateSha256"], digest(b"alternate fixture"));
        props["chat_template_tool_use"] = json!("{{ strftime_now('%Y') }}");
        assert!(gate_fixture(tools.clone(), props.clone()).0.is_none());
        let no_tools = json!({"messages":[{"role":"user","content":"text"}],"tools":[]});
        assert_eq!(
            gate_fixture(no_tools, props.clone()).0.unwrap()["templateSha256"],
            digest(b"main fixture")
        );
        props["chat_template_tool_use"] = json!({"unrecognized":"variant"});
        assert!(gate_fixture(tools, props).0.is_none());
    }
    /// The production facade policy: no fixed per-answer cap (owner Q1), only the margin.
    fn production_policy() -> Value {
        json!({"version":1,"margin":10})
    }
    fn exercise(
        prompt: usize,
        explicit: Option<u64>,
        r: Value,
    ) -> (Result<Option<Value>, &'static str>, Value) {
        exercise_with(prompt, explicit, r, production_policy())
    }
    fn exercise_with(
        prompt: usize,
        explicit: Option<u64>,
        r: Value,
        policy: Value,
    ) -> (Result<Option<Value>, &'static str>, Value) {
        let mut body = json!({"model":"any-model","messages":[{"role":"user","content":"Unicode 🧠 and tool schemas are rendered"}],"tools":[{"type":"function"}]});
        if let Some(cap) = explicit {
            body["max_tokens"] = json!(cap);
        }
        let result = count_and_apply(
            &mut body,
            &policy,
            &r,
            "instance",
            7,
            |endpoint, data| match endpoint {
                "/props" => Some(
                    json!({"chat_template":"fixture template","modalities":{"vision":false,"video":false,"audio":false}}),
                ),
                "/apply-template" => {
                    assert!(data.unwrap()["tools"].is_array());
                    Some(json!({"prompt":"rendered special <s> 🧠"}))
                }
                "/tokenize" => {
                    let d = data.unwrap();
                    assert_eq!(d["add_special"], true);
                    assert_eq!(d["parse_special"], true);
                    assert_eq!(d["content"], "rendered special <s> 🧠");
                    Some(json!({"tokens":vec![1;prompt]}))
                }
                _ => panic!("unexpected endpoint"),
            },
        );
        (result, body)
    }
    #[test]
    fn exact_rendered_count_caps_reasoning_and_tools_with_the_same_generation() {
        // capacity 100, margin 10: G = min(explicit, C - P - M), no fixed local cap.
        for (prompt, explicit, expected) in [(20, None, 70), (70, None, 20), (20, Some(7), 7)] {
            let (result, body) = exercise(prompt, explicit, receipt());
            let proof = result.unwrap().unwrap();
            assert_eq!(body["max_tokens"], expected);
            assert_eq!(proof["promptTokens"], prompt);
            assert_eq!(proof["engineGeneration"], 7);
            assert_eq!(proof["localRequestBudget"], Value::Null);
            assert_eq!(proof["maxOutputTokens"], expected);
            assert!(valid_digest(&proof["renderedPromptSha256"]));
        }
    }
    #[test]
    fn without_a_local_budget_the_answer_gets_the_whole_remaining_window() {
        // Owner Q1: a 32k slot with a 1200-token prompt gives max_tokens = C - P - 256, not 8192.
        let mut r = receipt();
        r["accepted"]["contextPerSlot"] = json!(32_768);
        r["observed"]["contextPerSlot"] = json!(32_768);
        let (result, body) =
            exercise_with(1_200, None, r.clone(), json!({"version":1,"margin":256}));
        let proof = result.unwrap().unwrap();
        assert_eq!(body["max_tokens"], 32_768 - 1_200 - 256);
        assert_eq!(proof["capacity"], 32_768);
        assert_eq!(proof["margin"], 256);
        assert_eq!(proof["explicitLimit"], Value::Null);
        assert!(proof.as_object().unwrap().contains_key("localRequestBudget"));
        assert_eq!(proof["localRequestBudget"], Value::Null);
        // An explicit client limit still tightens it, and an explicit local budget is optional.
        let (_, capped) = exercise_with(1_200, Some(500), r.clone(), json!({"version":1,"margin":256}));
        assert_eq!(capped["max_tokens"], 500);
        let (proof, tightened) =
            exercise_with(1_200, None, r, json!({"version":1,"localRequestBudget":4096,"margin":256}));
        assert_eq!(tightened["max_tokens"], 4096);
        assert_eq!(proof.unwrap().unwrap()["localRequestBudget"], 4096);
    }
    #[test]
    fn oversized_prompt_refuses_before_generation_and_unknown_receipts_stay_uncapped() {
        assert_eq!(
            exercise(100, None, receipt()).0,
            Err(CONTEXT_WINDOW_EXCEEDED_ERROR)
        );
        for field in [
            "artifactSha256",
            "runtimeDescriptorSha256",
            "observed",
            "planId",
        ] {
            let mut r = receipt();
            r.as_object_mut().unwrap().remove(field);
            let (result, body) = exercise(20, None, r);
            assert!(result.unwrap().is_none());
            assert!(body.get("max_tokens").is_none());
        }
        let mut r = receipt();
        r["accepted"]["contextPerSlot"] = json!(200);
        assert!(exercise(20, None, r).0.unwrap().is_none());
        let mut r = receipt();
        r["templateSha256"] = json!("d".repeat(64));
        assert!(exercise(20, None, r).0.unwrap().is_none());
    }
    #[test]
    fn loopback_fake_backend_receives_the_actual_template_body_and_special_token_options() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.server_addr());
        let worker = std::thread::spawn(move || {
            for expected in ["/props", "/apply-template", "/tokenize"] {
                let mut request = server
                    .recv_timeout(Duration::from_secs(3))
                    .unwrap()
                    .expect("count request");
                assert_eq!(request.url(), expected);
                let reply = match expected {
                    "/props" => modality_props(),
                    "/apply-template" => {
                        let mut text = String::new();
                        request.as_reader().read_to_string(&mut text).unwrap();
                        let body: Value = serde_json::from_str(&text).unwrap();
                        assert_eq!(body["messages"][0]["content"], "🧠");
                        json!({"prompt":"<s> rendered 🧠"})
                    }
                    _ => {
                        let mut text = String::new();
                        request.as_reader().read_to_string(&mut text).unwrap();
                        let body: Value = serde_json::from_str(&text).unwrap();
                        assert_eq!(body["add_special"], true);
                        assert_eq!(body["parse_special"], true);
                        json!({"tokens":[1,2,3]})
                    }
                };
                request
                    .respond(tiny_http::Response::from_string(reply.to_string()))
                    .unwrap();
            }
        });
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout(Duration::from_secs(2))
            .build();
        let mut body = json!({"model":"fixture","messages":[{"role":"user","content":"🧠"}]});
        let proof = count_and_apply(
            &mut body,
            &json!({"version":1,"margin":10}),
            &receipt(),
            "instance",
            1,
            |endpoint, data| {
                let url = format!("{origin}{endpoint}");
                let response = match data {
                    Some(data) => agent.post(&url).send_json(data),
                    None => agent.get(&url).call(),
                }
                .ok()?;
                read_json(response)
            },
        )
        .unwrap()
        .unwrap();
        worker.join().unwrap();
        assert_eq!(proof["promptTokens"], 3);
        assert_eq!(body["max_tokens"], 100 - 3 - 10);
    }
    #[test]
    fn unsupported_counting_never_estimates_tokens_or_changes_existing_cap() {
        for bad in [json!({}), json!({"tokens":["1"]}), json!({"tokens":[]})] {
            let mut body = json!({"max_tokens":17,"messages":[{"role":"user","content":"text"}]});
            let result = count_and_apply(
                &mut body,
                &json!({"version":1,"margin":10}),
                &receipt(),
                "instance",
                1,
                |endpoint, _| {
                    Some(match endpoint {
                        "/props" => modality_props(),
                        "/apply-template" => json!({"prompt":"very long".repeat(1000)}),
                        _ => bad.clone(),
                    })
                },
            )
            .unwrap();
            assert!(result.is_none());
            assert_eq!(body["max_tokens"], 17);
        }
    }

    fn native_receipt() -> Value {
        let mut r = receipt();
        r["runtimeVersion"] = json!("b12977");
        record_launch_policy(&mut r, &["--model".into(), "m.gguf".into(), "--ctx-size".into(), "100".into()], &[]);
        r
    }
    fn native_policy(local: Option<u64>) -> Value {
        let mut policy = json!({"version":1,"margin":0,"mode":"native_context"});
        if let Some(local) = local { policy["localRequestBudget"] = json!(local); }
        policy
    }

    #[test]
    fn the_launch_vector_alone_proves_the_native_context_stop() {
        let caps = |args: &[&str], env: &[(&str, &str)]| {
            let mut r = json!({"runtimeVersion":"b12977"});
            let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
            let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            record_launch_policy(&mut r, &args, &env);
            r["requestBudgetCapabilities"].clone()
        };
        let plain = caps(&["--model", "m.gguf"], &[]);
        assert_eq!(plain, json!({"version":1,"source":"host_launch_argv_b12977","contextShift":false,"serverPredictionLimit":-1,"nativeContextStop":true}));
        assert_eq!(caps(&["--context-shift"], &[])["nativeContextStop"], false);
        assert_eq!(caps(&["--context-shift", "--no-context-shift"], &[])["nativeContextStop"], true);
        let predict = caps(&["-n", "512"], &[]);
        assert_eq!((predict["serverPredictionLimit"].clone(), predict["nativeContextStop"].clone()), (json!(512), json!(false)));
        // Anything the argv alone cannot settle is unknown, never assumed.
        for unknown in [caps(&["--predict=64"], &[]), caps(&["-n64"], &[]), caps(&[], &[("LLAMA_ARG_CONTEXT_SHIFT", "1")]), caps(&["-n", "lots"], &[])] {
            assert_eq!(unknown["nativeContextStop"], false, "{unknown}");
            assert!(unknown["contextShift"].is_null() || unknown["serverPredictionLimit"].is_null(), "{unknown}");
        }
        let mut other = json!({"runtimeVersion":"b9999"});
        record_launch_policy(&mut other, &[], &[]);
        assert!(other.get("requestBudgetCapabilities").is_none());
    }

    #[test]
    fn the_native_context_stop_skips_the_second_count_and_keeps_only_binding_limits() {
        for (explicit, local, expected) in [(None, None, json!(-1)), (Some(40), None, json!(40)), (Some(40), Some(30), json!(30)),
            (None, Some(30), json!(30)), (Some(500), None, json!(-1)), (Some(100), None, json!(-1))] {
            let mut body = json!({"model":"m","messages":[{"role":"user","content":"a"}]});
            if let Some(explicit) = explicit { body["max_tokens"] = json!(explicit); }
            let proof = count_and_apply_cached(&mut body, &native_policy(local), &native_receipt(), "native", 3, &BudgetCache::default(),
                |endpoint, _| panic!("no render or tokenization on the native path: {endpoint}")).unwrap().unwrap();
            assert_eq!(body["max_tokens"], expected, "{explicit:?} {local:?}");
            assert_eq!((proof["mode"].as_str(), proof["margin"].as_u64(), proof["capacity"].as_u64()), (Some("native_context"), Some(0), Some(100)));
            assert!(proof["promptTokens"].is_null());
            assert_eq!(proof["nPredict"], expected);
        }
    }

    #[test]
    fn without_full_native_proof_the_exact_count_still_runs() {
        let mut no_caps = receipt();
        no_caps["runtimeVersion"] = json!("b12977");
        let mut shifting = receipt();
        shifting["runtimeVersion"] = json!("b12977");
        record_launch_policy(&mut shifting, &["--context-shift".into()], &[]);
        let mut margin = native_policy(None);
        margin["margin"] = json!(10);
        let mut legacy = native_policy(None);
        legacy.as_object_mut().unwrap().remove("mode");
        for (policy, r) in [(native_policy(None), no_caps), (native_policy(None), shifting), (margin, native_receipt()), (legacy, native_receipt())] {
            let mut counted = false;
            let mut body = json!({"model":"m","messages":[{"role":"user","content":"a"}]});
            let _ = count_and_apply_cached(&mut body, &policy, &r, "legacy", 1, &BudgetCache::default(), |endpoint, _| {
                counted |= endpoint == "/props";
                None
            });
            assert!(counted, "{policy} fell back to the exact count");
        }
    }

    #[test]
    fn the_host_accepts_only_positive_or_native_sentinel_output_limits() {
        let base = json!({"model":"m","stream":false,"messages":[{"role":"user","content":"text"}]});
        for ok in [json!(1), json!(4096), json!(-1), json!(-2)] {
            let mut body = base.clone(); body["max_tokens"] = ok.clone();
            assert_eq!(validate_chat_request(&body).unwrap()["max_tokens"], ok);
        }
        for bad in [json!(0), json!(-3), json!(1.5)] {
            let mut body = base.clone(); body["max_tokens"] = bad.clone();
            assert_eq!(validate_chat_request(&body).unwrap_err(), "chat_output_limit_invalid", "{bad}");
        }
    }

    #[test]
    fn future_llama_builds_above_b12977_keep_request_budget_and_native_context_enabled() {
        for version in ["b12977", "b13000", "b15500"] {
            let mut r = receipt();
            r["runtimeVersion"] = json!(version);
            record_launch_policy(
                &mut r,
                &["--model".into(), "m.gguf".into(), "--ctx-size".into(), "100".into()],
                &[],
            );
            assert_eq!(
                r["requestBudgetCapabilities"]["nativeContextStop"],
                json!(true),
                "{version} must enable native context capabilities"
            );
            let mut body = json!({"model":"m","messages":[{"role":"user","content":"a"}]});
            let proof = count_and_apply_cached(
                &mut body,
                &native_policy(None),
                &r,
                "native",
                1,
                &BudgetCache::default(),
                |endpoint, _| panic!("native context stop should not re-tokenize {endpoint} on {version}"),
            )
            .unwrap();
            assert!(proof.is_some(), "{version} must apply native context budget");
        }
    }
}
