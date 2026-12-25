//! Managed-local terminal contract qualified through the bundled native consumer.
use super::*;

pub(super) const INCOMPLETE: &str = "codevalanche_local_answer_incomplete";
const CODEX_SHA: &str = codevalanche_engine_control::windows_packs::CODEX_SHA256;
// Consumer protocol replay, not a runtime-pack trust or execution-permission list.
const REPLAYED_CODEX_BINARIES: &[(&str, &str)] = &[
    ("0.162.1", "dd13bdb162a184fa04039488b234a8258ef9b76f84e926c505d5742b19249a6a"),
];

type CancelFlag = std::sync::atomic::AtomicBool;
fn pending_requests() -> &'static std::sync::Mutex<BTreeMap<String, std::sync::Weak<CancelFlag>>> {
    static PENDING: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, std::sync::Weak<CancelFlag>>>> = std::sync::OnceLock::new();
    PENDING.get_or_init(Default::default)
}
/// The ORIGINAL facade request owns this flag across preparation and any
/// future repair. A host request's retirement must not reset this authority.
pub(super) struct RequestScope { id: String, cancelled: Arc<CancelFlag> }
impl RequestScope {
    pub(super) fn register(id: &str) -> Option<Self> {
        let mut pending = pending_requests().lock().ok()?;
        if pending.get(id).and_then(std::sync::Weak::upgrade).is_some() { return None; }
        let cancelled = Arc::new(CancelFlag::new(false));
        pending.insert(id.into(), Arc::downgrade(&cancelled));
        Some(Self { id: id.into(), cancelled })
    }
    pub(super) fn is_cancelled(&self) -> bool { self.cancelled.load(std::sync::atomic::Ordering::Acquire) }
    pub(super) fn cancellation_flag(&self)->Arc<CancelFlag>{Arc::clone(&self.cancelled)}
}

pub(super) type RoundHeaders=crate::round_rpc::request_authority::Headers;
pub(super) fn round_headers(request:&tiny_http::Request)->Result<Option<RoundHeaders>,ResponsesRefusal>{
    crate::round_rpc::request_authority::read_headers(request).map_err(|error|invalid(error.code,error.message))
}
impl Drop for RequestScope {
    fn drop(&mut self) {
        if let Ok(mut pending) = pending_requests().lock() {
            if pending.get(&self.id).and_then(std::sync::Weak::upgrade)
                .is_some_and(|flag| Arc::ptr_eq(&flag, &self.cancelled)) { pending.remove(&self.id); }
        }
    }
}
pub(super) fn cancel_pending_request(id: &str) -> bool {
    let Ok(pending) = pending_requests().lock() else { return false };
    let flag = pending.get(id).and_then(std::sync::Weak::upgrade);
    let Some(flag) = flag else { return false };
    flag.store(true, std::sync::atomic::Ordering::Release);
    true
}

pub(super) fn reject_round_output(emitter:&mut Emitter<'_>,open:&mut OpenItem,items:&mut Vec<Value>,
    id:&str,created:u64,model:&str,code:&str){
    // Round-contract emitters hold tool done/delta until this authority fence.
    let _=close_open_item(emitter,open,items);
    for item in items.iter_mut().filter(|item|is_tool_call_item(item)){item["status"]=json!("incomplete");}
    let _=emitter.emit("response.failed",json!({"response":{"id":id,"object":"response","created_at":created,
        "model":model,"status":"failed","output":items,"error":{"type":"server_error","code":code,
            "message":"The round was released before output publication."}}}));
    let _=emitter.terminate();
}

/// Preserve explicit template requests; capability metadata must decide any
/// automatic thinking-level mapping. Unknown models receive no defaults.
pub(super) fn forward_template_controls(record: &Map<String, Value>, out: &mut Map<String, Value>) -> Result<(), ResponsesRefusal> {
    for field in ["chat_template_kwargs", "reasoning_budget_tokens", "reasoning_budget_message"] {
        let Some(value) = record.get(field).filter(|v| !v.is_null()) else { continue };
        let valid = match field {
            "chat_template_kwargs" => value.is_object()
                && value.get("enable_thinking").is_none_or(Value::is_boolean),
            "reasoning_budget_tokens" => value.as_i64().is_some_and(|n| (-1..=i32::MAX as i64).contains(&n)),
            _ => value.is_string(),
        };
        if !valid { return Err(invalid("invalid_template_control", format!("invalid {field}"))); }
        out.insert(field.into(), value.clone());
    }
    Ok(())
}

/// Candidate policy fixture. Production needs a control-owned cancellation
/// latch spanning both host requests; reusing a retired requestId resets the
/// host's mark. Do not wire this seam until that lifecycle contract exists.
#[cfg(test)]
fn repair_buffered_once(
    request: &Value, first: Value,
    cancelled: impl Fn() -> bool,
    mut send: impl FnMut(&Value) -> Result<Value, UpstreamFailure>,
) -> Result<Value, UpstreamFailure> {
    if !malformed_buffered_tools(&first) { return Ok(first); }
    if cancelled() { return Err(UpstreamFailure::transport("request_cancelled".into())); }
    let mut retry = request.clone();
    let Some(messages) = retry["messages"].as_array_mut() else { return Ok(first) };
    // Keep malformed JSON inside plain text, never as a structured historical
    // tool call the template would have to parse. No tool was dispatched yet.
    messages.push(json!({"role":"assistant","content":first["choices"][0]["message"].to_string()}));
    messages.push(json!({"role":"user","content":"Correct the malformed tool call using the declared tools and valid JSON object arguments. Return the corrected call once. No tools from that reply have been executed."}));
    let mut repaired = send(&retry)?;
    if cancelled() { return Err(UpstreamFailure::transport("request_cancelled".into())); }
    repaired["codevalanche_tool_repair"] = json!({"attempts":1,
        "refused":malformed_buffered_tools(&repaired),"previousUsage":first["usage"],"previousTimings":first["timings"]});
    Ok(repaired)
}

#[cfg(test)]
fn malformed_buffered_tools(upstream: &Value) -> bool {
    let choice = &upstream["choices"][0];
    if !matches!(choice["finish_reason"].as_str(), Some("stop" | "tool_calls"))
        || choice["message"]["refusal"].as_str().is_some_and(|s| !s.is_empty()) {
        return false;
    }
    let Some(calls) = choice["message"].get("tool_calls").filter(|v| !v.is_null()) else { return false };
    let Some(calls) = calls.as_array() else { return true };
    calls.iter().any(|call| {
        call["function"]["name"].as_str().is_none_or(str::is_empty)
            || call["function"]["arguments"].as_str().is_none_or(|s| {
                !s.trim().is_empty() && !matches!(serde_json::from_str::<Value>(s), Ok(Value::Object(_)))
            })
    })
}

/// Called after capacity settlement, which must use the last inference's own
/// counts. Billing totals then include both attempts, with both raw receipts.
#[cfg(test)]
fn attach_buffered_repair(document: &mut Value, upstream: &Value) {
    let Some(repair) = upstream.get("codevalanche_tool_repair") else { return };
    document["tool_repair"] = repair.clone();
    document["tool_repair"]["finalUsage"] = upstream["usage"].clone();
    let total = |field: &str| repair["previousUsage"][field].as_u64()?
        .checked_add(upstream["usage"][field].as_u64()?);
    let input = total("prompt_tokens");
    let output = total("completion_tokens");
    if let (Some(input), Some(output), Some(sum)) = (input, output, input.zip(output).and_then(|(a,b)| a.checked_add(b))) {
        document["usage"]["input_tokens"] = json!(input);
        document["usage"]["output_tokens"] = json!(output);
        document["usage"]["total_tokens"] = json!(sum);
        document["tool_repair"]["aggregateUsageKnown"] = json!(true);
    } else { document["tool_repair"]["aggregateUsageKnown"] = json!(false); }
    if repair["refused"] == true {
        document["status"] = json!("failed");
        document["error"] = json!({"type":"server_error","code":"local_tool_repair_failed","message":"The single tool-call repair was still malformed."});
        document["incomplete_details"] = Value::Null;
        if let Some(items) = document["output"].as_array_mut() {
            items.retain(|item| !is_tool_call_item(item));
        }
    }
}

#[derive(Default)]
pub(super) struct Policy {
    pub qualified: bool,
    pub run_id: Option<String>,
    pub plan_id: Option<String>,
}

impl Policy {
    pub fn from_request(request: &tiny_http::Request) -> Self {
        let header = |name| {
            request
                .headers()
                .iter()
                .find(|h| h.field.equiv(name))
                .map(|h| h.value.as_str())
        };
        // An empty pin (a Linux build without its Codex pin) never qualifies.
        let codex_sha = header("X-Codevalanche-Codex-Sha256").filter(|sha| !sha.is_empty());
        let replay_qualified = header("X-Codevalanche-Terminal-Contract") == Some("v1")
            && ((header("X-Codevalanche-Codex-Version") == Some(codevalanche_engine_control::windows_packs::CODEX_VERSION)
                && codex_sha == Some(CODEX_SHA))
                || REPLAYED_CODEX_BINARIES.iter().any(|(version, sha)|
                header("X-Codevalanche-Codex-Version") == Some(*version)
                    && codex_sha == Some(*sha)));
        let plan_id = header(crate::instance_binding::HEADER)
            .filter(|h| h.len() <= 512)
            .and_then(|h| serde_json::from_str::<Value>(h).ok())
            .and_then(|v| {
                v["planVersion"]
                    .as_str()
                    .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                    .map(str::to_owned)
            });
        let run_id = plan_id
            .as_ref()
            .and_then(|_| header("X-Codevalanche-Run-Id"))
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(str::to_owned);
        Self {
            qualified: replay_qualified && plan_id.is_some(),
            plan_id,
            run_id,
        }
    }
}

fn invalid_tool(items: &[Value]) -> bool {
    items
        .iter()
        .filter(|v| v["type"] == "function_call")
        .any(|v| {
            v["name"].as_str().is_none_or(str::is_empty)
                || v["arguments"]
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .is_none_or(|v| !v.is_object())
        })
}

/// D11: only a `length` stop is a cut here (an upstream error never reaches a
/// terminal document: it ends the stream as `response.failed` before any tool
/// is released). A natural stop (`tool_calls`/`stop`) is the model's own end,
/// even when a tool call it wrote does not parse: Codex answers that call with
/// a parse error the model can correct, exactly as before the local contract.
pub(super) fn is_cut(finish: Option<&str>) -> bool {
    finish == Some("length")
}

/// D11: on a natural stop, empty or whitespace-only arguments mean "no
/// arguments" and become `{}`; any other text, malformed or not, passes
/// through to Codex unchanged.
pub(super) fn normalize_natural_arguments(items: &mut [Value]) {
    for item in items.iter_mut().filter(|v| v["type"] == "function_call") {
        if item["arguments"].is_null() || item["arguments"].as_str().is_some_and(|a| a.trim().is_empty()) {
            item["arguments"] = json!("{}");
        }
    }
}

/// D8: a `length` stop the request-budget receipt proves was bounded by the
/// window (`maxOutputTokens == capacity − promptTokens − margin`, and the
/// measured answer used all of it) is a filled context window, not an
/// incomplete answer. Codex's native handling (auto-compaction, the localized
/// context-full message) keys on `context_length_exceeded`, so that is the
/// code; it is still a failure, never a success. A stop at a smaller explicit
/// limit is the caller's own cap and stays with `settle`.
pub(super) fn settle_capacity_bound(
    document: &mut Value,
    finish: Option<&str>,
    budget: Option<&Value>,
    usage: Option<&Value>,
) -> Option<ContextWindowFilled> {
    if !is_cut(finish) || document["error"]["code"] == RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE {
        return None;
    }
    let budget = budget?;
    let capacity = budget["capacity"].as_u64().filter(|c| *c > 0)?;
    let receipt_prompt = budget["promptTokens"].as_u64()?;
    let margin = budget["margin"].as_u64()?;
    let limit = budget["maxOutputTokens"].as_u64().filter(|g| *g > 0)?;
    if limit != capacity.saturating_sub(receipt_prompt).saturating_sub(margin) {
        return None;
    }
    let generated = usage.and_then(|u| u["completion_tokens"].as_u64())?;
    if generated < limit {
        return None;
    }
    let filled = ContextWindowFilled {
        context_window_tokens: capacity,
        prompt_tokens: usage.and_then(|u| u["prompt_tokens"].as_u64()).unwrap_or(receipt_prompt),
        completion_tokens: generated,
    };
    document["status"] = json!("failed");
    document["error"] = filled.error();
    document["incomplete_details"] = Value::Null;
    Some(filled)
}

/// The two causes are independent. Unknown is null, never guessed from length.
/// A document already failed as `context_length_exceeded` keeps that code (D8).
pub(super) fn settle(
    document: &mut Value,
    finish: Option<&str>,
    capacity: Option<u64>,
    cap: Option<u64>,
) -> bool {
    if document["error"]["code"] == RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE {
        return true;
    }
    let items = document["output"].as_array().cloned().unwrap_or_default();
    if !is_cut(finish) {
        return false;
    }
    let prompt = document["usage"]["input_tokens"].as_u64();
    let generated = document["usage"]["output_tokens"].as_u64();
    let capacity_reached = capacity
        .zip(prompt.zip(generated))
        .map(|(c, (p, g))| p.saturating_add(g) >= c);
    let cap_reached = cap.zip(generated).map(|(c, g)| g >= c);
    document["status"] = json!("failed");
    document["error"] =
        json!({"type":"invalid_request_error","code":INCOMPLETE,"message":INCOMPLETE});
    document["incomplete_details"] = json!({"reason":if invalid_tool(&items) {"incomplete_tool_arguments"} else {"max_output_tokens"},
        "capacity_reached":capacity_reached,"requested_cap_reached":cap_reached});
    if let Some(items) = document["output"].as_array_mut() {
        for item in items {
            item["status"] = json!("incomplete");
        }
    }
    true
}

pub(super) fn settle_measured(
    document: &mut Value,
    finish: Option<&str>,
    capacity: Option<u64>,
    cap: Option<u64>,
    usage: Option<&Value>,
) -> bool {
    // Responses serialization has legacy zero defaults; those are not evidence
    // that an upstream which omitted usage measured zero tokens.
    let generated_known = usage.is_some_and(|u| u["completion_tokens"].is_u64());
    let prompt_known = usage.is_some_and(|u| u["prompt_tokens"].is_u64());
    settle(
        document,
        finish,
        capacity.filter(|_| generated_known && prompt_known),
        cap.filter(|_| generated_known),
    )
}

/// A tool item is held until the whole upstream response has a safe terminal.
/// Even valid JSON can be a prefix of a deliberately cut tool call.
pub(super) fn emit_custom_input(
    emitter: &mut Emitter<'_>, item_id: &Value, output_index: usize, input: &Value,
) -> std::io::Result<()> {
    // Emit decoded freeform input, never fragments of the chat JSON envelope.
    // A single delta at settlement preserves the no-tool-before-terminal rule.
    emitter.emit("response.custom_tool_call_input.delta",
        json!({"item_id":item_id,"output_index":output_index,"delta":input}))?;
    emitter.emit("response.custom_tool_call_input.done",
        json!({"item_id":item_id,"output_index":output_index,"input":input}))
}

pub(super) fn release_tools(
    emitter: &mut Emitter<'_>,
    items: &mut [Value],
    cut: bool,
) -> std::io::Result<()> {
    for (index, item) in items
        .iter_mut()
        .enumerate()
        .filter(|(_, v)| v["type"] == "function_call" || v["type"] == "custom_tool_call")
    {
        if cut {
            item["status"] = json!("incomplete");
            continue;
        }
        item["status"] = json!("completed");
        if item["type"] == "custom_tool_call" {
            emit_custom_input(emitter, &item["id"], index, &item["input"])?;
            emitter.emit("response.output_item.done", json!({"output_index":index,"item":item}))?;
            continue;
        }
        emitter.emit(
            "response.function_call_arguments.done",
            json!({"item_id":item["id"],"output_index":index,"arguments":item["arguments"]}),
        )?;
        emitter.emit(
            "response.output_item.done",
            json!({"output_index":index,"item":item}),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn control_cancel_latch_survives_the_gap_between_inference_requests() {
        let id = mint_id("cancel-fixture");
        let scope = RequestScope::register(&id).unwrap();
        assert!(!scope.is_cancelled());
        assert!(cancel_pending_request(&id), "the original request stays active between host calls");
        assert!(scope.is_cancelled());
        assert!(repair_buffered_once(&json!({"messages":[]}), repair_reply("{"), || scope.is_cancelled(),
            |_| panic!("a cancelled original request cannot issue repair inference")).is_err());
        assert!(cancel_pending_request(&id), "repeated cancel is idempotent");
        assert!(RequestScope::register(&id).is_none(), "a live scope cannot be replaced by a retry");
        drop(scope);
        assert!(!cancel_pending_request(&id));
        let later = RequestScope::register(&id).unwrap();
        assert!(!later.is_cancelled(), "a retired request does not cancel a later registration");
    }
    fn repair_reply(arguments: &str) -> Value {
        json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[
            {"id":"call-a","type":"function","function":{"name":"write","arguments":arguments}}]}}],
            "usage":{"prompt_tokens":10,"completion_tokens":3}})
    }
    #[test]
    fn malformed_buffered_tools_receive_exactly_one_repair_before_any_tool_is_published() {
        let body = json!({"model":"m","stream":false,"requestId":"same-request","messages":[{"role":"user","content":"task"}],
            "tools":[{"type":"function","function":{"name":"write","parameters":{}}}]});
        for repaired_arguments in ["{\"path\":\"x\"}", "{broken"] {
            let mut attempts = 0;
            let result = repair_buffered_once(&body, repair_reply("{broken"), || false, |retry| {
                attempts += 1;
                assert_eq!(retry["tools"], body["tools"]);
                assert_eq!(retry["requestId"], body["requestId"], "same cancellation authority");
                assert!(retry["messages"].as_array().unwrap().iter().all(|m| m.get("tool_calls").is_none()), "invalid tool calls must not become template inputs");
                Ok(repair_reply(repaired_arguments))
            }).unwrap_or_else(|_| panic!("fixture reply must be available"));
            assert_eq!(attempts, 1);
            assert_eq!(result["codevalanche_tool_repair"]["attempts"], 1);
            assert_eq!(result["codevalanche_tool_repair"]["refused"], repaired_arguments == "{broken");
            assert_eq!(result["codevalanche_tool_repair"]["previousUsage"]["completion_tokens"], 3);
        }
        for reply in [repair_reply("{}"), json!({"choices":[{"finish_reason":"stop","message":{"content":"answer"}}]}),
            json!({"choices":[{"finish_reason":"length","message":{"tool_calls":[{}]}}]})] {
            let result = repair_buffered_once(&body, reply.clone(), || false, |_| panic!("healthy/cut responses must not retry"))
                .unwrap_or_else(|_| panic!("fixture reply must be available"));
            assert_eq!(result, reply);
        }
    }

    #[test]
    fn candidate_repair_preserves_failure_usage_and_a_persistent_cancel_latch() {
        let body = json!({"messages":[],"tools":[]});
        let cancelled = std::cell::Cell::new(true);
        assert!(repair_buffered_once(&body, repair_reply("{"), || cancelled.get(), |_| panic!("cancelled before retry")).is_err());
        cancelled.set(false);
        let result = repair_buffered_once(&body, repair_reply("{"), || cancelled.get(), |_| {
            cancelled.set(true);
            Ok(repair_reply("{}"))
        });
        assert!(result.is_err(), "a late cancellation never commits the repaired call");
        let failed = repair_buffered_once(&body, repair_reply("{"), || false, |_| Ok(repair_reply("{")))
            .unwrap_or_else(|_| panic!("fixture"));
        let mut document = build_responses_document("m", &failed, "resp", 0, None);
        attach_buffered_repair(&mut document, &failed);
        assert_eq!(document["status"], "failed");
        assert_eq!(document["error"]["code"], "local_tool_repair_failed");
        assert!(!document["output"].as_array().unwrap().iter().any(is_tool_call_item));
        assert_eq!(document["usage"]["input_tokens"], 20);
        assert_eq!(document["usage"]["output_tokens"], 6);
        assert_eq!(document["usage"]["total_tokens"], 26);
        let mut unknown = failed.clone(); unknown["usage"] = Value::Null;
        let mut unknown_doc = build_responses_document("m", &unknown, "resp", 0, None);
        attach_buffered_repair(&mut unknown_doc, &unknown);
        assert_eq!(unknown_doc["tool_repair"]["aggregateUsageKnown"], false);
    }
    #[test]
    fn deliberate_cap_and_capacity_are_independent_and_text_survives() {
        for (capacity, cap, both) in [(100, 4, false), (12, 4, true)] {
            let mut doc = json!({"status":"completed","output":[{"type":"message","content":[{"text":"partial"}]}],"usage":{"input_tokens":8,"output_tokens":4}});
            assert!(settle(&mut doc, Some("length"), Some(capacity), Some(cap)));
            assert_eq!(doc["incomplete_details"]["capacity_reached"], both);
            assert_eq!(doc["incomplete_details"]["requested_cap_reached"], true);
            assert_eq!(doc["output"][0]["content"][0]["text"], "partial");
            assert_eq!(doc["error"]["code"], INCOMPLETE);
        }
        let mut unknown = json!({"output":[],"usage":{"input_tokens":0,"output_tokens":0}});
        assert!(settle_measured(
            &mut unknown,
            Some("length"),
            Some(100),
            Some(40),
            None
        ));
        assert!(unknown["incomplete_details"]["capacity_reached"].is_null());
        assert!(unknown["incomplete_details"]["requested_cap_reached"].is_null());
    }
    fn budget(capacity: u64, prompt: u64, margin: u64, max_output: u64) -> Value {
        json!({"capacity":capacity,"promptTokens":prompt,"margin":margin,"maxOutputTokens":max_output,"localRequestBudget":null})
    }
    #[test]
    fn a_capacity_bound_cut_keeps_codex_native_context_window_handling() {
        // D8: G == C - P - M and the answer used all of it: the window bound it.
        let usage = json!({"prompt_tokens":30,"completion_tokens":60});
        let mut doc = json!({"status":"completed","output":[{"type":"message","content":[{"text":"partial"}]}],"usage":{"input_tokens":30,"output_tokens":60}});
        let filled = settle_capacity_bound(&mut doc, Some("length"), Some(&budget(100, 30, 10, 60)), Some(&usage)).expect("capacity bound");
        assert_eq!(filled.context_window_tokens, 100);
        assert_eq!(doc["status"], "failed");
        assert_eq!(doc["error"]["code"], RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE);
        assert_eq!(doc["error"]["source_code"], crate::CONTEXT_WINDOW_EXCEEDED_CODE);
        // settle never overwrites it with the incomplete-answer code.
        assert!(settle_measured(&mut doc, Some("length"), Some(100), Some(60), Some(&usage)));
        assert_eq!(doc["error"]["code"], RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE);
        assert_eq!(doc["output"][0]["content"][0]["text"], "partial");
        // A window filled without a budget (settle_length_stop's code) also survives settle.
        let mut unbudgeted = json!({"status":"failed","output":[],"error":{"code":RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE},"usage":{"input_tokens":90,"output_tokens":10}});
        assert!(settle(&mut unbudgeted, Some("length"), Some(100), None));
        assert_eq!(unbudgeted["error"]["code"], RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE);
    }
    #[test]
    fn a_smaller_explicit_limit_or_a_short_answer_is_not_a_capacity_cut() {
        let usage = json!({"prompt_tokens":30,"completion_tokens":20});
        for (b, finish) in [
            (budget(100, 30, 10, 20), Some("length")),  // the caller's own cap bound it
            (budget(100, 30, 10, 60), Some("length")),  // generated 20 < 60: not the window
            (budget(100, 30, 10, 60), Some("stop")),    // a natural end is never a cut
        ] {
            let mut doc = json!({"status":"completed","output":[],"usage":{"input_tokens":30,"output_tokens":20}});
            assert!(settle_capacity_bound(&mut doc, finish, Some(&b), Some(&usage)).is_none());
            assert_eq!(doc["status"], "completed");
        }
        let mut capped = json!({"status":"completed","output":[],"usage":{"input_tokens":30,"output_tokens":20}});
        assert!(settle_capacity_bound(&mut capped, Some("length"), Some(&budget(100, 30, 10, 20)), Some(&usage)).is_none());
        assert!(settle_measured(&mut capped, Some("length"), Some(100), Some(20), Some(&usage)));
        assert_eq!(capped["error"]["code"], INCOMPLETE);
        // Unknown usage is never guessed into a capacity claim.
        let mut unknown = json!({"status":"completed","output":[],"usage":{"input_tokens":0,"output_tokens":0}});
        assert!(settle_capacity_bound(&mut unknown, Some("length"), Some(&budget(100, 30, 10, 60)), None).is_none());
    }
    #[test]
    fn a_natural_stop_with_a_malformed_tool_call_reaches_codex() {
        // D11: only `length` is a cut. Empty/whitespace arguments become {}; other
        // malformed JSON passes through so Codex can answer it with a parse error.
        for finish in [Some("tool_calls"), Some("stop")] {
            let mut items = vec![
                json!({"type":"function_call","name":"a","arguments":""}),
                json!({"type":"function_call","name":"b","arguments":" 
	"}),
                json!({"type":"function_call","name":"c","arguments":"{\"cut\":"}),
                json!({"type":"function_call","name":"d","arguments":"{\"ok\":1}"}),
            ];
            assert!(!is_cut(finish));
            normalize_natural_arguments(&mut items);
            assert_eq!(items[0]["arguments"], "{}");
            assert_eq!(items[1]["arguments"], "{}");
            assert_eq!(items[2]["arguments"], "{\"cut\":");
            assert_eq!(items[3]["arguments"], "{\"ok\":1}");
            let mut doc = json!({"status":"completed","output":items,"usage":{"input_tokens":3,"output_tokens":3}});
            assert!(!settle(&mut doc, finish, Some(100), Some(50)), "a natural stop never fails the run");
            assert_eq!(doc["status"], "completed");
        }
        assert!(is_cut(Some("length")));
    }
    #[test]
    fn a_cut_tool_never_gets_done_even_when_its_prefix_is_valid_json() {
        let namespaces = ToolNamespaces::new();
        for args in ["{\"cut\":", "{}"] {
            let mut bytes = Vec::new();
            let mut emitter = Emitter {
                client: &mut bytes,
                sequence_number: 0,
                namespaces: &namespaces,
                last_client_write: std::time::Instant::now(),
                managed_terminal: true,
            };
            let mut open = OpenItem::FunctionCall {
                item_id: "i".into(),
                output_index: 0,
                call_id: "c".into(),
                name: "probe".into(),
                arguments: args.into(),
                upstream_index: 0,
            };
            let mut items = Vec::new();
            close_open_item(&mut emitter, &mut open, &mut items).unwrap();
            release_tools(&mut emitter, &mut items, true).unwrap();
            assert!(bytes.is_empty());
            assert_eq!(items[0]["arguments"], args);
            assert_eq!(items[0]["status"], "incomplete");
        }
    }
    #[test]
    fn a_whole_tool_is_released_once_only_after_validation() {
        let namespaces = ToolNamespaces::new();
        let mut bytes = Vec::new();
        let mut emitter = Emitter {
            client: &mut bytes,
            sequence_number: 0,
            namespaces: &namespaces,
            last_client_write: std::time::Instant::now(),
            managed_terminal: true,
        };
        let mut open = OpenItem::FunctionCall {
            item_id: "i".into(),
            output_index: 0,
            call_id: "c".into(),
            name: "probe".into(),
            arguments: "{}".into(),
            upstream_index: 0,
        };
        let mut items = Vec::new();
        close_open_item(&mut emitter, &mut open, &mut items).unwrap();
        assert!(!invalid_tool(&items));
        release_tools(&mut emitter, &mut items, false).unwrap();
        let wire = String::from_utf8(bytes).unwrap();
        assert_eq!(
            wire.matches("event: response.function_call_arguments.done")
                .count(),
            1
        );
        assert_eq!(wire.matches("event: response.output_item.done").count(), 1);
    }
}

/// The streamed turn's terminal event and the document it carries.
pub(crate) struct StreamTerminal {
    /// `response.completed`, or `response.failed` when the window filled.
    pub event: &'static str,
    pub document: Value,
    pub filled: Option<ContextWindowFilled>,
}

/// The streamed turn's closing document, from what the stream reported. Pure,
/// so the `length` split (14 Oct 2026, see `ContextWindowFilled`) is testable
/// without a socket: the same rule `build_responses_document` applies to the
/// buffered path, over the items this stream already published.
#[allow(clippy::too_many_arguments)]
pub(crate) fn stream_terminal_document(
    response_id: &str,
    created_at: u64,
    tag: &str,
    finished_items: Vec<Value>,
    finish_reason: Option<&str>,
    usage: Option<&Value>,
    timings: Option<&Value>,
    context_window_tokens: Option<u64>,
) -> StreamTerminal {
    let input_tokens = usage
        .and_then(|usage| usage.get("prompt_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = usage
        .and_then(|usage| usage.get("completion_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total_tokens = usage
        .and_then(|usage| usage.get("total_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(input_tokens + output_tokens);
    let mut document = json!({
        "id": response_id,
        "object": "response",
        "created_at": created_at,
        "status": "completed",
        "model": tag,
        "output": finished_items,
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": total_tokens,
        },
        "incomplete_details": if finish_reason == Some("length") {
            json!({ "reason": "max_output_tokens" })
        } else {
            Value::Null
        },
    });
    if let Some(cached) = usage
        .and_then(|usage| usage.get("prompt_tokens_details"))
        .and_then(|details| details.get("cached_tokens"))
        .and_then(Value::as_u64)
    {
        document["usage"]["input_tokens_details"] = json!({ "cached_tokens": cached });
    }
    crate::runtime::attach_usage_extension(&mut document, timings);
    let filled = settle_length_stop(&mut document, finish_reason, context_window_tokens);
    StreamTerminal {
        event: if filled.is_some() {
            "response.failed"
        } else {
            "response.completed"
        },
        document,
        filled,
    }
}
