//! POST /v1/responses — the OpenAI Responses FACADE over the one canonical
//! executor.
//!
//! Consumer: Codex configured with a custom provider (`wire_api = "responses"`)
//! pointed at this loopback control plane with the engine token as Bearer.
//! The facade translates the Responses wire to the SAME OpenAI-style chat
//! body `handle_openai_chat` forwards, rides the SAME start-on-demand +
//! `chat_target()` upstream (always `http://127.0.0.1:{host_port}` — no
//! caller-supplied URL exists on this path), and translates the answer back.
//! No agent loop, no second executor, no model aliasing: `find_by_tag` on the
//! incoming model string, byte-exact, or a 404 with code `model_not_found`.
//!
//! STATELESSNESS IS DECLARED, NOT FAKED: `previous_response_id` is REFUSED
//! with a 400 — this facade stores nothing, so it cannot resume a response
//! chain, and Codex operates stateless with `store:false` anyway. `store` is
//! accepted and ignored (the behavior is always store:false).
//!
//! Streaming speaks the NAMED-event Responses sequence with monotonically
//! increasing `sequence_number`s. Reasoning stays OUT of `output_text`: it is
//! its own `reasoning` output item, opened and closed like any other, and
//! streamed as `response.reasoning_summary_text.delta` while the model thinks
//! (M8.3a). Folding it into a single item at `response.completed` — which is
//! what this facade used to do — is a legal shape, and it is also why a
//! 591-second turn showed nothing for its first 449 seconds.

#[path = "facade_terminal.rs"]
mod terminal;
#[path = "facade_tool_output.rs"]
mod tool_output;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::runtime::{
    cancel_upstream_request, openai_stream_upstream_with_custody, parse_openai_stream_payload,
    UpstreamFailure,
};
use crate::{
    mint_id, now_ms, read_json_body_checked, respond_json, respond_json_error, start_and_target,
    write_flushed,
    write_sse_event_chunk, AppState, BodyRefusal,
};

/// Control-owned cancel routing may mark the original facade request before
/// forwarding to a backing host. True means marked, not a tool rollback.
pub(crate) fn cancel_pending_response_request(id: &str) -> bool { terminal::cancel_pending_request(id) }

fn chat_tool_name(namespace: Option<&str>, name: &str) -> String {
    namespace.map(|namespace| format!("{namespace}__{name}")).unwrap_or_else(|| name.to_string())
}

fn translate_function_tool(tool: &Value, namespace: Option<&str>) -> Result<Value, ResponsesRefusal> {
    let name = tool.get("name").and_then(Value::as_str).filter(|name| !name.is_empty())
        .ok_or_else(|| invalid("invalid_tools", "function must have a name"))?;
    // The description is optional on Responses; llama.cpp requires a string.
    let description = match tool.get("description") {
        None | Some(Value::Null) => "",
        Some(Value::String(description)) => description,
        _ => return Err(invalid("invalid_tools", "function description must be a string")),
    };
    Ok(json!({"type":"function","function":{
        "name":chat_tool_name(namespace,name),
        "description":description,
        "parameters":tool.get("parameters").cloned().unwrap_or(json!({})),
    }}))
}

#[path = "facade_custom_tool.rs"]
mod custom_tool;
use custom_tool::{custom_tool_calls, custom_tool_input_for, translate as translate_custom_tool};

/// Request-scoped tool-name bookkeeping, keyed by the CHAT name the model
/// answers with: which flattened names carry a namespace, and which names are
/// freeform (`custom`) tools whose calls go back as `custom_tool_call`.
#[derive(Default)]
pub(crate) struct ToolNamespaces {
    namespaced: BTreeMap<String, (String, String)>,
    custom: BTreeSet<String>,
    structured_patch: BTreeSet<String>,
}

impl ToolNamespaces {
    #[cfg(test)]
    pub(crate) fn new() -> Self { Self::default() }

    fn is_custom(&self, chat_name: &str) -> bool { self.custom.contains(chat_name) }
}

fn tool_namespaces(body: &Value) -> ToolNamespaces {
    let mut names = ToolNamespaces::default();
    for tool in body.get("tools").and_then(Value::as_array).into_iter().flatten() {
        match tool.get("type").and_then(Value::as_str) {
            Some("custom") => {
                if let Some(name) = tool.get("name").and_then(Value::as_str) {
                    names.custom.insert(name.to_string());
                    if custom_tool::supports_structured_patch(tool) { names.structured_patch.insert(name.to_string()); }
                }
                continue;
            }
            Some("namespace") => {}
            _ => continue,
        }
        let Some(namespace) = tool.get("name").and_then(Value::as_str) else { continue; };
        for child in tool.get("tools").and_then(Value::as_array).into_iter().flatten() {
            let child_type = child.get("type").and_then(Value::as_str);
            if child_type != Some("function") && child_type != Some("custom") { continue; }
            if let Some(name) = child.get("name").and_then(Value::as_str) {
                let chat_name = chat_tool_name(Some(namespace),name);
                if custom_tool::supports_structured_patch(child) { names.structured_patch.insert(chat_name.clone()); }
                if child_type == Some("custom") { names.custom.insert(chat_name.clone()); }
                names.namespaced.insert(chat_name, (namespace.to_string(),name.to_string()));
            }
        }
    }
    names
}

fn restore_tool_namespaces(value: &mut Value, names: &ToolNamespaces) {
    match value {
        Value::Object(object) => {
            if matches!(object.get("type").and_then(Value::as_str), Some("function_call" | "custom_tool_call")) {
                if let Some((namespace,name)) = object.get("name").and_then(Value::as_str).and_then(|name| names.namespaced.get(name)) {
                    object.insert("namespace".to_string(),json!(namespace));
                    object.insert("name".to_string(),json!(name));
                }
            }
            for child in object.values_mut() { restore_tool_namespaces(child,names); }
        }
        Value::Array(array) => for child in array { restore_tool_namespaces(child,names); },
        _ => {}
    }
}

// ---------------------------------------------------------------- refusals

/// The OpenAI error envelope: `{"error":{message,type,code}}`, answered with
/// the RC-4 `x-should-retry` header derived from the typed `code`.
fn refuse(request: tiny_http::Request, status: u16, error_type: &str, code: &str, message: &str) {
    respond_json_error(
        request,
        status,
        code,
        &json!({ "error": { "message": message, "type": error_type, "code": code } }),
    );
}

/// M8.3b: the OpenAI error envelope for a refusal the engine host declared
/// TRANSIENT. Pure, so the shape is testable without a socket.
///
/// `type` follows the OpenAI vocabulary the rest of this facade speaks: a 429
/// is a `rate_limit_error`, anything else the host declared retryable is a
/// `server_error`. `code` is the host's own typed name, verbatim — the renderer
/// shows that, not a paraphrase — and `retryAfterMs` carries the delay the host
/// measured, in the same unit the host published it in.
pub(crate) fn retryable_refusal_document(refusal: &crate::runtime::RetryableRefusal) -> Value {
    json!({
        "error": {
            "message": refusal.message(),
            "type": if refusal.status == 429 { "rate_limit_error" } else { "server_error" },
            "code": refusal.code,
            "retryAfterMs": refusal.retry_after_ms,
        },
    })
}

/// F-5: one upstream failure in this facade's error shape. A prompt that does
/// not fit the loaded window becomes a typed, permanent 400 carrying the two
/// numbers the engine measured; a busy engine becomes the host's own typed,
/// retryable status (M8.3b); everything else keeps the anonymous 502.
fn refuse_upstream(request: tiny_http::Request, failure: crate::runtime::UpstreamFailure) {
    if failure.detail=="round_request_cancelled" {
        refuse(request,409,"server_error","round_request_cancelled","The round was released before output publication.");return;
    }
    if let Some(overflow) = crate::runtime::read_context_window_exceeded(&failure) {
        respond_json_error(
            request,
            400,
            crate::CONTEXT_WINDOW_EXCEEDED_CODE,
            &json!({
                "error": {
                    "message": overflow.message(),
                    "type": "invalid_request_error",
                    "code": crate::CONTEXT_WINDOW_EXCEEDED_CODE,
                    "effectiveContextTokens": overflow.effective_tokens,
                    "requestedTokens": overflow.requested_tokens,
                },
            }),
        );
        return;
    }
    if let Some(busy) = crate::runtime::read_retryable_refusal(&failure) {
        let document = retryable_refusal_document(&busy);
        crate::runtime::respond_retryable_refusal(request, &busy, &document);
        return;
    }
    if let Some(code) = crate::runtime::read_host_request_refusal(&failure) {
        refuse(request, 400, "invalid_request_error", &code, &crate::runtime::describe_upstream_refusal(&failure));
        return;
    }
    // Everything else keeps the 502, but no longer keeps the REASON to itself:
    // a refusal that cannot say what the engine said is a refusal nobody can
    // act on.
    refuse(
        request,
        502,
        "server_error",
        "upstream_error",
        &crate::runtime::describe_upstream_refusal(&failure),
    );
}

fn refuse_body(request: tiny_http::Request, refusal: BodyRefusal) {
    let (status, kind, code, message) = body_refusal(refusal);
    refuse(request, status, kind, code, message);
}

pub(super) fn body_refusal(refusal: BodyRefusal) -> (u16, &'static str, &'static str, &'static str) {
    match refusal {
        BodyRefusal::TooLarge => (413, "invalid_request_error", "request_too_large", "request body exceeds the 8MiB limit"),
        BodyRefusal::Malformed => (400, "invalid_request_error", "invalid_json", "request body is not a valid JSON object"),
    }
}

// ---------------------------------------------------- request translation

#[derive(Debug)]
pub(crate) struct ResponsesRefusal {
    pub code: &'static str,
    pub message: String,
}

fn invalid(code: &'static str, message: impl Into<String>) -> ResponsesRefusal {
    ResponsesRefusal { code, message: message.into() }
}

/// OpenAI Responses request → the OpenAI-style CHAT body the canonical
/// executor forwards. Pure, so call-id stability and every refusal are
/// unit-testable without a socket.
pub(crate) fn translate_responses_request(body: &Value) -> Result<Value, ResponsesRefusal> {
    translate_responses_request_with_vision(body, false)
}

/// `vision`: the model was downloaded with its vision adapter and the engine
/// is started with `--mmproj`, so `input_image` parts become OpenAI
/// `image_url` parts instead of a refusal.
pub(crate) fn translate_responses_request_with_vision(body: &Value, vision: bool) -> Result<Value, ResponsesRefusal> {
    let record = body
        .as_object()
        .ok_or_else(|| invalid("invalid_json", "request body must be a JSON object"))?;

    // Statefulness is not offered: nothing is stored, so nothing can be
    // resumed. Codex runs stateless (store:false) against custom providers,
    // which is exactly the behavior this facade always has.
    if record
        .get("previous_response_id")
        .is_some_and(|value| !value.is_null())
    {
        return Err(invalid(
            "previous_response_not_supported",
            "previous_response_id is not supported: this facade is stateless (behaves as store:false)",
        ));
    }

    let mut messages: Vec<Value> = Vec::new();
    if let Some(instructions) = record.get("instructions").and_then(Value::as_str) {
        if !instructions.is_empty() {
            messages.push(json!({ "role": "system", "content": instructions }));
        }
    }

    match record.get("input") {
        None => {}
        Some(Value::String(text)) => {
            messages.push(json!({ "role": "user", "content": text }));
        }
        Some(Value::Array(items)) => {
            let mut pending_reasoning = None;
            // Images a tool returned (Codex `view_image`): a chat `tool`
            // message carries text only, so they follow the run of tool
            // results as one user message.
            let mut tool_images: Vec<Value> = Vec::new();
            for (at, item) in items.iter().enumerate() {
                translate_input_item(item, &mut messages, &mut pending_reasoning, vision.then_some(&mut tool_images))?;
                let next_is_output = items.get(at + 1).and_then(|next| next.get("type")).and_then(Value::as_str)
                    .is_some_and(|kind| matches!(kind, "function_call_output" | "custom_tool_call_output"));
                if !tool_images.is_empty() && !next_is_output {
                    messages.push(json!({ "role": "user", "content": std::mem::take(&mut tool_images) }));
                }
            }
            // A trailing reasoning item has no assistant message or tool call
            // to attach to. It must not manufacture an empty assistant prefill.
        }
        Some(_) => {
            return Err(invalid(
                "invalid_input",
                "input must be a string or an array of input items",
            ));
        }
    }

    let leading = messages.iter().take_while(|message| message["role"] == "system").count();
    if leading > 1 {
        let content = messages[..leading].iter().map(|message| message["content"].as_str().unwrap_or(""))
            .collect::<Vec<_>>().join("\n\n");
        messages.splice(..leading, [json!({ "role": "system", "content": content })]);
    }
    let mut openai = Map::new();
    openai.insert(
        "model".to_string(),
        record.get("model").cloned().unwrap_or(Value::Null),
    );
    openai.insert("messages".to_string(), Value::Array(messages));

    if let Some(tools) = record.get("tools") {
        let tools = tools
            .as_array()
            .ok_or_else(|| invalid("invalid_tools", "tools must be an array"))?;
        let mut translated = Vec::with_capacity(tools.len());
        for tool in tools {
            let tool_type = tool.get("type").and_then(Value::as_str).unwrap_or("");
            // Namespaces contain client-executed functions, including native
            // Codex subagents. Flatten their names for Chat, then restore the
            // exact namespace on Responses output before native dispatch.
            if tool_type == "namespace" {
                let namespace = tool.get("name").and_then(Value::as_str).filter(|name| !name.is_empty())
                    .ok_or_else(|| invalid("invalid_tools", "namespace must have a name"))?;
                if let Some(children) = tool.get("tools").and_then(Value::as_array) {
                    for child in children {
                        match child.get("type").and_then(Value::as_str) {
                            Some("function") => translated.push(translate_function_tool(child, Some(namespace))?),
                            Some("custom") => translated.push(translate_custom_tool(child, Some(namespace))?),
                            _ => {}
                        }
                    }
                }
                continue;
            }
            // Freeform tools (Codex's `apply_patch`) are client-executed too:
            // one string argument on the chat wire, a custom_tool_call back.
            if tool_type == "custom" {
                translated.push(translate_custom_tool(tool, None)?);
                continue;
            }
            // Hosted tools such as web_search have no local executor.
            if tool_type != "function" && !tool_type.is_empty() {
                continue;
            }
            if tool_type != "function" {
                return Err(invalid(
                    "unsupported_tool_type",
                    format!("unsupported tool type: {tool_type:?} (only function tools exist on this local engine)"),
                ));
            }
            translated.push(translate_function_tool(tool, None)?);
        }
        let mut names = BTreeSet::new();
        for tool in &translated {
            if !names.insert(tool["function"]["name"].as_str().unwrap_or("")) {
                return Err(invalid("invalid_tools", "tool names collide after namespace translation"));
            }
        }
        openai.insert("tools".to_string(), Value::Array(translated));
    }

    if let Some(tool_choice) = record.get("tool_choice") {
        let mapped = match tool_choice {
            Value::String(mode) if ["auto", "none", "required"].contains(&mode.as_str()) => {
                json!(mode)
            }
            Value::Object(choice) if matches!(choice.get("type").and_then(Value::as_str), Some("function" | "custom")) => {
                let name = choice.get("name").and_then(Value::as_str).ok_or_else(|| {
                    invalid("invalid_tool_choice", "tool_choice of type function must name the function")
                })?;
                json!({ "type": "function", "function": { "name": chat_tool_name(choice.get("namespace").and_then(Value::as_str),name) } })
            }
            Value::Null => Value::Null,
            _ => {
                return Err(invalid(
                    "invalid_tool_choice",
                    "tool_choice must be auto | none | required | {type:\"function\",name}",
                ));
            }
        };
        if !mapped.is_null() {
            openai.insert("tool_choice".to_string(), mapped);
        }
    }

    for (source, target) in [
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("max_output_tokens", "max_tokens"),
    ] {
        if let Some(value) = record.get(source) {
            if !value.is_null() {
                openai.insert(target.to_string(), value.clone());
            }
        }
    }
    // `store` is accepted and IGNORED: this facade always behaves as
    // store:false, and refusing it would break callers that send the literal
    // default.

    if let Some(value) = record.get("parallel_tool_calls").filter(|value| !value.is_null()) {
        openai.insert("parallel_tool_calls".into(), value.clone());
    }
    if let Some(effort) = record.get("reasoning").and_then(|value| value.get("effort")).filter(|effort| !effort.is_null()) {
        openai.insert("reasoning_effort".into(), effort.clone());
    }
    terminal::forward_template_controls(record, &mut openai)?;
    if let Some(format) = record.get("text").and_then(|value| value.get("format")).filter(|format| !format.is_null()) {
        match format.get("type").and_then(Value::as_str) {
            Some("json_schema") => {
                let mut schema = format.clone();
                schema.as_object_mut().unwrap().remove("type");
                openai.insert("response_format".into(), json!({ "type": "json_schema", "json_schema": schema }));
            }
            Some("json_object") => { openai.insert("response_format".into(), json!({ "type": "json_object" })); }
            Some("text") => {}
            _ => return Err(invalid("invalid_text_format", "text.format must name text, json_object, or json_schema")),
        }
    }
    custom_tool::encode_history(&mut openai, &tool_namespaces(body).structured_patch);
    Ok(Value::Object(openai))
}

/// One Responses input item → chat messages. `call_id` passes through
/// VERBATIM as the chat `tool_call.id` / `tool_call_id`, so the harness's
/// correlation survives the round trip.
/// The `call_id` a tool turn is addressed by, or a refusal naming the field.
///
/// This used to be `unwrap_or(Value::Null)`, which turned a Responses item with
/// no `call_id` into a chat message carrying `"tool_call_id": null`. The engine
/// host validates that field and answers `chat_tool_call_id_not_string`
/// immediately — a refusal in single-digit milliseconds, which the facade then
/// reported as an anonymous `upstream_error` 502. The caller could not see
/// which item was wrong, and neither could the journal.
///
/// A missing id is a defect in the REQUEST, so it is a typed 400 here rather
/// than a 502 from one layer down. It also cannot be repaired by inventing an
/// id: the id is what pairs a result with the call that asked for it, and a
/// minted one would silently address the wrong turn.
fn require_call_id(item: &Value, item_type: &'static str) -> Result<Value, ResponsesRefusal> {
    match item.get("call_id") {
        Some(Value::String(id)) if !id.is_empty() => Ok(Value::String(id.clone())),
        _ => Err(invalid(
            "invalid_input",
            format!(
                "{item_type} requires a non-empty string call_id: it is what pairs a tool result \
                 with the call that asked for it, and it cannot be invented here"
            ),
        )),
    }
}

/// Which chat role a Responses `system`/`developer` message may take AT THIS
/// POSITION in the conversation.
///
/// MEASURED, 2026-09-20. Every local Codex turn on a RESUMED thread was
/// refused in 6–9 ms with an anonymous `upstream_error` 502. llama-server's own
/// answer, recovered by replaying the exact request against the same build
/// (b10453) and the same weights, was an HTTP 500 carrying a template
/// exception, verbatim:
///
/// ```text
/// While executing CallExpression at line 110, column 28 in source:
/// ...eveloper" %}   {{- raise_exception('System message must be at the beginnin...
/// Error: Jinja Exception: System message must be at the beginning.
/// ```
///
/// Qwen3.8-27B's chat template counts the LEADING RUN of `system`/`developer`
/// messages (`sysns.count == loop.index0`), merges it into one system turn, and
/// raises for any message at or after that index whose role is `system` or
/// `developer`. The template is the model's, not this product's, so the rule
/// cannot be relaxed from here — only obeyed.
///
/// Codex sends a `developer` item mid-conversation whenever it re-states its
/// context on a resumed thread — a changed skills list, a changed workspace, a
/// new day. Mapping that to `system`, which the OpenAI chat wire does allow,
/// produced a body the ENGINE cannot render, so the whole turn died before
/// inference.
///
/// The leading run is merged into one `system` message in order, separated by
/// two newlines: some templates retain only the last system message. A later
/// system/developer item is carried as `user`, with the same text and position.
/// Hoisting it would put newer facts before the history they update.
///
/// THE SIBLING FACADE CHOSE DIFFERENTLY, AND ON PURPOSE. `facade_anthropic.rs`
/// met the same template rule on 2026-08-18 and HOISTS every system turn into
/// one leading message, because on the Messages wire an in-array `role:"system"`
/// turn is an oddity beside a top-level `system` field, and merging them there
/// loses no ordering anyone meant. Here it would: Codex's mid-thread developer
/// item is a RE-STATEMENT — a newer skills list, a later date, a changed
/// workspace — and hoisting it above the history it was written after would put
/// the current facts before the stale ones with nothing to tell them apart.
/// Position is the only thing that says which is current, so position is kept.
fn system_role_for_position(out: &[Value]) -> &'static str {
    let still_leading = out
        .iter()
        .all(|message| message.get("role").and_then(Value::as_str) == Some("system"));
    if still_leading { "system" } else { "user" }
}

fn history_tool_arguments(raw: &str) -> String {
    if raw.trim().is_empty() { return "{}".into(); }
    if matches!(serde_json::from_str::<Value>(raw), Ok(Value::Object(_))) {
        raw.into()
    } else {
        // Preserve every byte of a cut/non-object call in a shape the engine's
        // chat template can render, as the Messages facade already does.
        json!({ "arguments": raw }).to_string()
    }
}

fn translate_input_item(item: &Value, out: &mut Vec<Value>, pending_reasoning: &mut Option<String>, tool_images: Option<&mut Vec<Value>>) -> Result<(), ResponsesRefusal> {
    let vision = tool_images.is_some();
    let explicit_type = item.get("type").and_then(Value::as_str);
    let item_type = explicit_type.unwrap_or_else(|| {
        if item.get("role").is_some() { "message" } else { "" }
    });
    match item_type {
        "message" => {
            let role = match item.get("role").and_then(Value::as_str).unwrap_or("") {
                // The Responses `developer` role is the system channel's
                // spelling on that wire — but only the LEADING run of them can
                // be rendered as a chat `system` turn by the engine's own
                // template. See `system_role_for_position`.
                "developer" | "system" => system_role_for_position(out),
                "user" => "user",
                "assistant" => "assistant",
                other => {
                    return Err(invalid(
                        "invalid_input",
                        format!("unsupported message role: {other:?}"),
                    ));
                }
            };
            let content = item.get("content").unwrap_or(&json!("")).clone();
            let mut images = Vec::new();
            let text = if vision && role == "user" {
                split_input_images(&content, &mut images)?
            } else {
                flatten_input_content(&content)?
            };
            let mut message = json!({ "role": role, "content": text });
            if !images.is_empty() {
                let mut parts = Vec::with_capacity(images.len() + 1);
                if !text.is_empty() { parts.push(json!({ "type": "text", "text": text })); }
                parts.extend(images);
                message["content"] = Value::Array(parts);
            }
            if role == "assistant" {
                if let Some(reasoning) = pending_reasoning.take() { message["reasoning_content"] = json!(reasoning); }
            } else { *pending_reasoning = None; }
            out.push(message);
        }
        "function_call" | "custom_tool_call" => {
            // A freeform call goes back the way it was declared on the chat
            // wire: one `input` string argument (`translate_custom_tool`).
            let arguments = if item_type == "custom_tool_call" {
                json!({ "input": item.get("input").and_then(Value::as_str).unwrap_or("") }).to_string()
            } else {
                history_tool_arguments(item
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or("{}"))
            };
            let call = json!({
                    "id": require_call_id(item, if item_type == "custom_tool_call" { "custom_tool_call" } else { "function_call" })?,
                    "type": "function",
                    "function": {
                        "name": chat_tool_name(item.get("namespace").and_then(Value::as_str), item.get("name").and_then(Value::as_str).unwrap_or("")),
                        "arguments": arguments,
                    },
                });
            if let Some(previous) = out.last_mut().filter(|message| message["role"] == "assistant") {
                if let Some(calls) = previous.get_mut("tool_calls").and_then(Value::as_array_mut) { calls.push(call); }
                else { previous["tool_calls"] = json!([call]); }
                if let Some(reasoning) = pending_reasoning.take() { previous["reasoning_content"] = json!(reasoning); }
            } else {
                let mut message = json!({ "role": "assistant", "content": "", "tool_calls": [call] });
                if let Some(reasoning) = pending_reasoning.take() { message["reasoning_content"] = json!(reasoning); }
                out.push(message);
            }
        }
        "function_call_output" | "custom_tool_call_output" => {
            let output = match item.get("output") {
                Some(Value::String(text)) => text.clone(),
                Some(parts @ Value::Array(_)) if vision => {
                    let images = tool_images.expect("vision carries the tool image list");
                    split_input_images(parts, images)?
                }
                Some(other) => other.to_string(),
                None => String::new(),
            };
            *pending_reasoning = None;
            out.push(json!({
                "role": "tool",
                "tool_call_id": require_call_id(item, if item_type == "custom_tool_call_output" { "custom_tool_call_output" } else { "function_call_output" })?,
                "content": output,
            }));
        }
        "reasoning" => {
            for key in ["summary", "content"] {
                for part in item.get(key).and_then(Value::as_array).into_iter().flatten() {
                    if let Some(text) = part.get("text").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                        pending_reasoning.get_or_insert_with(String::new).push_str(text);
                    }
                }
            }
        }
        other => {
            return Err(invalid(
                "invalid_input",
                format!("unsupported input item type: {other:?}"),
            ));
        }
    }
    Ok(())
}

/// A Responses `input_image` part as an OpenAI `image_url` part.
fn input_image_part(block: &Value) -> Result<Value, ResponsesRefusal> {
    let url = match block.get("image_url") {
        Some(Value::String(url)) => url.as_str(),
        Some(object) => object.get("url").and_then(Value::as_str).unwrap_or(""),
        None => "",
    };
    if url.is_empty() {
        return Err(invalid("invalid_input", "unsupported input_image content part: only an inline or linked image_url can be read"));
    }
    Ok(json!({ "type": "image_url", "image_url": { "url": url } }))
}

/// Text of a content array with its `input_image` parts moved to `images`.
fn split_input_images(content: &Value, images: &mut Vec<Value>) -> Result<String, ResponsesRefusal> {
    let Some(blocks) = content.as_array() else {
        return flatten_input_content(content);
    };
    let mut text_blocks = Vec::with_capacity(blocks.len());
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("input_image") {
            images.push(input_image_part(block)?);
        } else {
            text_blocks.push(block.clone());
        }
    }
    flatten_input_content(&Value::Array(text_blocks))
}

/// Message content on the Responses wire: a string, or an array of
/// input_text/output_text blocks concatenated. Anything else is refused BY
/// NAME (input_image, input_file — a text-only engine cannot see them).
fn flatten_input_content(content: &Value) -> Result<String, ResponsesRefusal> {
    if let Some(text) = content.as_str() {
        return Ok(text.to_string());
    }
    let blocks = content.as_array().ok_or_else(|| {
        invalid("invalid_input", "message content must be a string or an array of content parts")
    })?;
    let mut text = String::new();
    for block in blocks {
        let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
        match block_type {
            "input_text" | "output_text" | "text" => {
                let part = block.get("text").and_then(Value::as_str).unwrap_or("");
                if !part.is_empty() {
                    if !text.is_empty() && !text.ends_with('\n') && !part.starts_with('\n') { text.push('\n'); }
                    text.push_str(part);
                }
            }
            other => {
                return Err(invalid(
                    "invalid_input",
                    format!("unsupported {other} content part: this local engine accepts text only"),
                ));
            }
        }
    }
    Ok(text)
}

// --------------------------------------------------- response translation

fn unix_seconds() -> u64 {
    now_ms().unwrap_or(0) / 1000
}

/// The `error.code` Codex reads as "the model's context window is full".
///
/// Codex 0.156.1 (the shipped CLI) turns a `response.failed` whose
/// `error.code` is exactly this string into its typed context-window error: it
/// does NOT retry it, and it ends the turn as failed. Any other code on a
/// `response.failed` is a stream error it retries, and `response.incomplete` is
/// one as well — each retry would re-run a multi-minute local generation into
/// the same full window. The late-refusal path in `runtime.rs` already renames
/// the facade's `context_window_exceeded` to this spelling for the same reader.
const RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE: &str = "context_length_exceeded";

/// The journal's code for a failed close: a filled window is journaled as the
/// facade's own `context_window_exceeded` (what the owner's 14 Oct fix pinned),
/// never as the Codex wire spelling; any other failure keeps its wire code.
fn journal_error_code(document: &Value) -> Option<&str> {
    if document["error"]["code"] == RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE {
        return Some(crate::CONTEXT_WINDOW_EXCEEDED_CODE);
    }
    document["error"]["code"].as_str()
}

/// A `length` stop that FILLED the window the model is loaded with, as opposed
/// to one that reached a caller's `max_output_tokens`.
///
/// 14 Oct 2026, the owner's local runs: Gemma 4 26B stopped after 7 of 30
/// files and Qwen 3.8 27B stopped early, and the app showed both as completed.
/// The facade journal had the cause on both: `finish_reason:"length"` with
/// 16693 prompt + 16075 generated and 30025 + 2743 tokens, each exactly the
/// 32768-token window the model was loaded with. This facade answered both as
/// `completed` with `incomplete_details.reason = "max_output_tokens"`, a field
/// Codex ignores, so a cut-off answer ended the turn as a success.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ContextWindowFilled {
    pub context_window_tokens: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

impl ContextWindowFilled {
    /// The facade's own `context_window_exceeded` vocabulary leads the
    /// sentence, so the app's existing patterns recognise it if it is ever
    /// surfaced verbatim, and the three numbers say what happened.
    pub(crate) fn message(&self) -> String {
        format!(
            "{}: the model filled its {}-token context window while answering ({} prompt + {} generated tokens).",
            crate::CONTEXT_WINDOW_EXCEEDED_CODE,
            self.context_window_tokens,
            self.prompt_tokens,
            self.completion_tokens,
        )
    }

    /// The Responses `error` object: the same fields the late-refusal path
    /// publishes (`runtime::facade_late_stream_error`), with the counts that
    /// filled the window in place of a prompt that never fit.
    fn error(&self) -> Value {
        json!({
            "type": "invalid_request_error",
            "code": RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE,
            "source_code": crate::CONTEXT_WINDOW_EXCEEDED_CODE,
            "message": self.message(),
            "effectiveContextTokens": self.context_window_tokens,
            "promptTokens": self.prompt_tokens,
            "completionTokens": self.completion_tokens,
        })
    }
}

/// Whether a `length` stop filled the loaded window: the engine's own prompt
/// and completion counts reach the window this model was started with.
///
/// `None` keeps today's answer — `completed` with `incomplete_details` — for
/// every other case: a stop that was not `length`, a `length` stop below the
/// window (a caller's `max_output_tokens` cap, which the caller asked for), a
/// window this facade does not know, and an upstream that reported no counts.
pub(crate) fn context_window_filled(
    finish_reason: Option<&str>,
    prompt_tokens: u64,
    completion_tokens: u64,
    context_window_tokens: Option<u64>,
) -> Option<ContextWindowFilled> {
    if finish_reason != Some("length") {
        return None;
    }
    let context_window_tokens = context_window_tokens.filter(|window| *window > 0)?;
    (prompt_tokens.saturating_add(completion_tokens) >= context_window_tokens).then_some(ContextWindowFilled {
        context_window_tokens,
        prompt_tokens,
        completion_tokens,
    })
}

/// Turn a document that stopped on `length` into the failed document it is
/// when the stop filled the window. The output items stay exactly as they
/// were produced — nothing is retracted and no text is added — and only the
/// status, the error and `incomplete_details` change.
fn settle_length_stop(
    document: &mut Value,
    finish_reason: Option<&str>,
    context_window_tokens: Option<u64>,
) -> Option<ContextWindowFilled> {
    let usage = &document["usage"];
    let filled = context_window_filled(
        finish_reason,
        usage["input_tokens"].as_u64().unwrap_or(0),
        usage["output_tokens"].as_u64().unwrap_or(0),
        context_window_tokens,
    )?;
    document["status"] = json!("failed");
    document["error"] = filled.error();
    // Not a `max_output_tokens` cap: nobody asked for this stop.
    document["incomplete_details"] = Value::Null;
    Some(filled)
}

/// Buffered OpenAI chat response → the Responses document.
///
/// A `length` stop splits two ways (14 Oct 2026, see `ContextWindowFilled`):
///
///   - below the loaded window, `status` stays "completed" with
///     `incomplete_details.reason = "max_output_tokens"` — the caller's own
///     budget ended the text, and the detail records why it stops there;
///   - when prompt + generated tokens reached `context_window_tokens`, the
///     model ran out of room mid-answer, and the document is `failed` with
///     `error.code = "context_length_exceeded"` and the three numbers.
///
/// An unknown window (`None`) keeps the first answer.
pub(crate) fn build_responses_document(
    tag: &str,
    upstream: &Value,
    response_id: &str,
    created_at: u64,
    context_window_tokens: Option<u64>,
) -> Value {
    let choice = upstream
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first());
    let message = choice.and_then(|choice| choice.get("message"));
    let mut output: Vec<Value> = Vec::new();
    if let Some(reasoning) = message
        .and_then(|message| message.get("reasoning_content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        // Reasoning stays OUT of output_text; it is its own output item.
        output.push(json!({
            "type": "reasoning",
            "id": mint_id("rs"),
            "summary": [{ "type": "summary_text", "text": reasoning }],
        }));
    }
    let text = message
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !text.is_empty() {
        output.push(json!({
            "type": "message",
            "id": mint_id("msg"),
            "role": "assistant",
            "status": "completed",
            "content": [{ "type": "output_text", "text": text, "annotations": [] }],
        }));
    }
    if let Some(tool_calls) = message
        .and_then(|message| message.get("tool_calls"))
        .and_then(Value::as_array)
    {
        for tool_call in tool_calls {
            output.push(json!({
                "type": "function_call",
                "id": mint_id("fc"),
                // The chat tool id IS the Responses call_id, verbatim: the
                // caller answers with a function_call_output naming it.
                "call_id": tool_call.get("id").cloned().unwrap_or(Value::Null),
                "name": tool_call
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .cloned()
                    .unwrap_or(Value::Null),
                "arguments": tool_call
                    .get("function")
                    .and_then(|function| function.get("arguments"))
                    .cloned()
                    .unwrap_or(json!("")),
                "status": "completed",
            }));
        }
    }
    if output.is_empty() {
        output.push(json!({
            "type": "message",
            "id": mint_id("msg"),
            "role": "assistant",
            "status": "completed",
            "content": [{ "type": "output_text", "text": "", "annotations": [] }],
        }));
    }
    let finish_reason = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(Value::as_str);
    let usage = upstream.get("usage");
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
        "output": output,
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
    // RC-5: the measured timings ride the usage object as an extension.
    if let Some(cached) = usage.and_then(|usage| usage.get("prompt_tokens_details"))
        .and_then(|details| details.get("cached_tokens")).and_then(Value::as_u64) {
        document["usage"]["input_tokens_details"] = json!({ "cached_tokens": cached });
    }
    crate::runtime::attach_usage_extension(&mut document, upstream.get("timings"));
    settle_length_stop(&mut document, finish_reason, context_window_tokens);
    document
}

// ------------------------------------------------------------- the handler

pub(crate) fn handle_responses(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let entered = std::time::Instant::now();
    let (body, received_bytes) = match read_json_body_checked(&mut request) {
        Ok(measured) => measured,
        Err(refusal) => {
            refuse_body(request, refusal);
            return;
        }
    };
    let terminal_policy = terminal::Policy::from_request(&request);
    crate::generation_progress::clear(terminal_policy.run_id.as_deref());
    // Exact model identity: byte for byte against the catalog and the store's
    // own receipts (the shared admission funnel). No aliasing, no
    // normalization, no fallback.
    let tag = body.get("model").and_then(Value::as_str).unwrap_or("").to_string();
    let Some(entry) = crate::resolve_startable_entry(state, &tag) else {
        refuse(
            request,
            404,
            "invalid_request_error",
            "model_not_found",
            &format!("model not found: {tag}"),
        );
        return;
    };
    let mut openai_body = match translate_responses_request_with_vision(&body, entry.vision_adapter().is_some()) {
        Ok(openai_body) => openai_body,
        Err(refusal) => {
            refuse(request, 400, "invalid_request_error", refusal.code, &refusal.message);
            return;
        }
    };
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    // The id is minted BEFORE the start-on-demand wait, so the journal's first
    // line and the model-ready line carry the same id and the wait itself is
    // measurable. It is the same id `/cancel` names later.
    let request_id = mint_id("req");
    let Some(_lifecycle) = terminal::RequestScope::register(&request_id) else {
        refuse(request, 500, "server_error", "request_lifecycle_unavailable", "Could not register this request lifecycle.");
        return;
    };
    let phase = |phase: &'static str| crate::facade_log::FacadePhase {
        request_id: &request_id,
        route: ROUTE,
        phase,
        model: &tag,
        run_id: terminal_policy.run_id.as_deref(),
        plan_id: terminal_policy.plan_id.as_deref(),
        elapsed_ms: Some(entered.elapsed().as_millis() as u64),
        ..crate::facade_log::FacadePhase::default()
    };
    crate::facade_log::record(&crate::facade_log::FacadePhase {
        stream: Some(stream),
        request_bytes: Some(received_bytes),
        estimated_prompt_tokens: Some(crate::facade_log::estimate_tokens(received_bytes)),
        tool_count: Some(crate::facade_log::count_responses_tools(&body)),
        ..phase("request.received")
    });
    // F-02: `_lease` is bound for the whole handler, streaming included.
    let binding = request.headers().iter().find(|h| h.field.equiv(crate::instance_binding::HEADER)).map(|h| h.value.as_str());
    let round=match terminal::round_headers(&request){Ok(round)=>round,Err(error)=>{refuse(request,400,"invalid_request_error",error.code,&error.message);return;}};
    let target = if let Some(round)=round {
        crate::round_rpc::request_authority::claim(state,&entry,&round.binding,&round.acquisition,&round.token,_lifecycle.cancellation_flag())
            .and_then(|lease|state.runtime.chat_target().filter(|(_,_,tag)|tag==&entry.tag)
                .map(|(port,token,_)|(port,token,lease)).ok_or_else(||crate::runtime::RuntimeRefusal{
                    http_status:409,code:"round_request_instance_unavailable",message:"The acquired round instance is no longer ready.".into()}))
    } else { match binding {
        Some(binding) => state.runtime.chat_lease_bound(&entry, &state.config.model_store_root, &state.config.engine_root, state.identity.generation, binding).map(|(port, token, _, lease)| (port, token, lease)),
        None => start_and_target(state, &entry),
    }};
    let (host_port, token, mut lease) = match target {
        Ok(target) => target,
        Err(refusal) => {
            crate::facade_log::record(&crate::facade_log::FacadePhase {
                error_code: Some(refusal.code),
                error_detail: Some(&refusal.message),
                ..phase("error")
            });
            refuse(
                request,
                refusal.http_status,
                "server_error",
                refusal.code,
                &refusal.message,
            );
            return;
        }
    };
    crate::facade_log::record(&phase("model.ready"));
    if _lifecycle.is_cancelled() {
        refuse(request, 409, "server_error", "request_cancelled", "The request was cancelled before generation.");
        return;
    }
    let settings = match crate::local_response_guard::prepare_request(&state.runtime, &entry, &mut openai_body) {
        Ok(settings) => settings,
        Err(refusal) => {
            refuse(request, refusal.http_status, "invalid_request_error", refusal.code, &refusal.message);
            return;
        }
    };
    if let Some(map) = openai_body.as_object_mut() {
        map.insert("stream".to_string(), Value::Bool(stream));
        map.insert("requestId".to_string(), json!(request_id));
    }
    // The window the loaded model was STARTED with (the plan it accepted),
    // read while this request holds its lease, so the model cannot be swapped
    // underneath it. A `length` stop is measured against it (14 Oct 2026, see
    // `ContextWindowFilled`); `None` keeps the old answer.
    let context_window_tokens = settings.window;

    if !stream {
        match crate::runtime::buffered_round_authority::request(host_port,&token,openai_body.clone(),&request_id,lease,_lifecycle.cancellation_flag()) {
            Ok((upstream,mut lease)) => {
                if let Err(error)=lease.commit_round_authority(){refuse(request,error.http_status,"server_error",error.code,&error.message);return;}
                state.runtime.record_engine_turn(upstream.get("usage"), upstream.get("timings"));
                let mut document = build_responses_document(
                    &tag,
                    &upstream,
                    &mint_id("resp"),
                    unix_seconds(),
                    context_window_tokens,
                );
                let names = tool_namespaces(&body);
                custom_tool_calls(&mut document, &names);
                if terminal_policy.qualified {
                    let budget = upstream.get("codevalanche_request_budget");
                    if budget.is_some_and(|b| b["mode"] == "native_context") { crate::facade_log::record(&phase("budget.native_context")); }
                    let finish = upstream["choices"][0]["finish_reason"].as_str();
                    if let Some(items) = document["output"].as_array_mut().filter(|_| !terminal::is_cut(finish)) { terminal::normalize_natural_arguments(items); }
                    terminal::settle_capacity_bound(&mut document, finish, budget, upstream.get("usage"));
                    terminal::settle_measured(&mut document, finish, context_window_tokens, budget.and_then(|b| b["maxOutputTokens"].as_u64()).or_else(|| openai_body["max_tokens"].as_u64()), upstream.get("usage"));
                    if let Some(budget) = budget { document["request_budget"] = budget.clone(); }
                }
                tool_output::settle(&mut document, &openai_body);
                restore_tool_namespaces(&mut document, &names);
                // A failed document is still an answered request: the Responses
                // API reports a response that failed as a 200 carrying
                // `status: "failed"` and its `error`, not as an HTTP refusal.
                let terminal = if document["status"] == json!("failed") {
                    "response.failed"
                } else {
                    "response.completed"
                };
                record_buffered_completion(&phase(terminal), &document, context_window_tokens);
                respond_json(request, 200, &document);
            }
            Err(failure) => {
                let kept = crate::facade_log::persist_refused_request(&openai_body);
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    error_code: Some("upstream_error"),
                    error_detail: Some(&failure.detail),
                    upstream_status: failure.status,
                    upstream_body_excerpt: crate::facade_log::UpstreamErrorExcerpt::of(
                        &failure.body,
                        &openai_body,
                    ),
                    refused_request_path: kept.as_deref().and_then(std::path::Path::to_str),
                    closed_by: Some("upstream"),
                    ..phase("error")
                });
                refuse_upstream(request, failure)
            }
        }
        return;
    }

    stream_responses(
        &state.runtime,
        request,
        &tag,
        host_port,
        &token,
        &openai_body,
        &request_id,
        &tool_namespaces(&body),
        entered,
        context_window_tokens,
        &terminal_policy,
        &mut lease,
        &_lifecycle.cancellation_flag(),
    );
}

/// The route this facade records itself under. One spelling, so a journal
/// reader can join every line of one turn without knowing the handler.
const ROUTE: &str = "/v1/responses";

/// A tool call, for the journal's "did the model ask for a tool?": a freeform
/// `custom_tool_call` is one exactly as a `function_call` is.
fn is_tool_call_item(item: &Value) -> bool {
    matches!(item.get("type").and_then(Value::as_str), Some("function_call" | "custom_tool_call"))
}

/// What the call carries: a function's `arguments`, a freeform call's `input`.
fn tool_call_payload(call: &Value) -> Option<&str> {
    call.get("arguments").or_else(|| call.get("input")).and_then(Value::as_str)
}

/// The buffered path's terminal line: the same fields the streamed path
/// records, read back off the document that is about to be answered.
fn record_buffered_completion(
    phase: &crate::facade_log::FacadePhase<'_>,
    document: &Value,
    context_window_tokens: Option<u64>,
) {
    let usage = document.get("usage");
    let tool = document
        .get("output")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|item| is_tool_call_item(item));
    // 14 Oct 2026: a filled window is journaled as what it was — a `length`
    // stop closed as failed, with the window it filled and the sentence the
    // client received — so the line no longer reads like a finished answer.
    let filled = document["status"] == json!("failed");
    crate::facade_log::record(&crate::facade_log::FacadePhase {
        finish_reason: Some(if filled { "length" } else if tool.is_some() { "tool_calls" } else { "stop" }),
        error_code: journal_error_code(document),
        error_detail: if filled { document["error"]["message"].as_str() } else { None },
        context_window_tokens: if filled { context_window_tokens } else { None },
        prompt_tokens: usage.and_then(|usage| usage.get("input_tokens")).and_then(Value::as_u64),
        completion_tokens: usage.and_then(|usage| usage.get("output_tokens")).and_then(Value::as_u64),
        run_id: phase.run_id,
        plan_id: document["request_budget"]["planId"].as_str().or(phase.plan_id),
        prompt_evaluated_tokens: document["usage"]["codevalanche"]["promptTokens"].as_u64(),
        prompt_ms: document["usage"]["codevalanche"]["promptMs"].as_f64(),
        predicted_tokens: document["usage"]["codevalanche"]["predictedTokens"].as_u64(),
        predicted_ms: document["usage"]["codevalanche"]["predictedMs"].as_f64(),
        cached_input_tokens: document["usage"]["input_tokens_details"]["cached_tokens"].as_u64(),
        requested_cap_reached: document["incomplete_details"]["requested_cap_reached"].as_bool(),
        capacity_reached: document["incomplete_details"]["capacity_reached"].as_bool().or((document["error"]["code"] == RESPONSES_CONTEXT_LENGTH_EXCEEDED_CODE).then_some(true)),
        exact_prompt_tokens: document["request_budget"]["promptTokens"].as_u64(),
        max_output_tokens: document["request_budget"]["maxOutputTokens"].as_u64(),
        budget_margin: document["request_budget"]["margin"].as_u64(),
        tool_name: tool.and_then(|call| call.get("name")).and_then(Value::as_str),
        tool_arguments_bytes: tool.and_then(tool_call_payload).map(str::len),
        request_id: phase.request_id,
        route: phase.route,
        phase: phase.phase,
        model: phase.model,
        elapsed_ms: phase.elapsed_ms,
        ..crate::facade_log::FacadePhase::default()
    });
}

/// Sequenced named-event emitter: every payload carries its event name as
/// `type` plus the stream-wide `sequence_number`.
struct Emitter<'a> {
    client: &'a mut dyn std::io::Write,
    sequence_number: u64,
    namespaces: &'a ToolNamespaces,
    /// When this stream last put a byte in front of its CLIENT.
    ///
    /// The heartbeat is keyed to THIS, not to upstream silence, and the
    /// difference is the whole second half of W2-H48: an upstream-keyed
    /// heartbeat sees a busy engine and stays quiet while the client hears
    /// nothing for minutes. Since M8.3a a reasoning delta is itself a client
    /// write, so a thinking model now resets this beat by SAYING something
    /// rather than by being covered for; the beat still carries the gaps where
    /// the upstream truly is silent (prefill).
    last_client_write: std::time::Instant,
    managed_terminal: bool,
}

impl Emitter<'_> {
    fn emit(&mut self, event_name: &str, mut payload: Value) -> std::io::Result<()> {
        restore_tool_namespaces(&mut payload,self.namespaces);
        if let Some(map) = payload.as_object_mut() {
            map.insert("type".to_string(), json!(event_name));
            map.insert("sequence_number".to_string(), json!(self.sequence_number));
        }
        self.sequence_number += 1;
        let written = write_sse_event_chunk(self.client, event_name, &payload);
        if written.is_ok() {
            self.last_client_write = std::time::Instant::now();
        }
        written
    }

    /// The chunked-encoding terminator, through the same writer borrow.
    fn terminate(&mut self) -> std::io::Result<()> {
        write_flushed(self.client, b"0\r\n\r\n")
    }
}

/// The open output item of a Responses stream.
enum OpenItem {
    None,
    /// M8.3a: the model's thinking, open for as long as it keeps thinking. It
    /// closes the moment the first content or tool delta arrives, so the
    /// completed document lists it BEFORE the answer — the same order the
    /// buffered path already publishes (`build_responses_document`).
    Reasoning {
        item_id: String,
        output_index: u64,
        text: String,
    },
    Message {
        item_id: String,
        output_index: u64,
        text: String,
    },
    FunctionCall {
        item_id: String,
        output_index: u64,
        call_id: String,
        name: String,
        arguments: String,
        upstream_index: u64,
    },
}

#[allow(clippy::too_many_arguments)]
fn stream_responses(
    runtime: &crate::runtime::RuntimeSupervisor,
    request: tiny_http::Request,
    tag: &str,
    host_port: u16,
    token: &str,
    openai_body: &Value,
    request_id: &str,
    namespaces: &ToolNamespaces,
    entered: std::time::Instant,
    context_window_tokens: Option<u64>,
    terminal_policy: &terminal::Policy,
    request_lease:&mut crate::runtime::RequestLease,
    cancelled:&std::sync::atomic::AtomicBool,
) {
    let phase = |phase: &'static str| crate::facade_log::FacadePhase {
        request_id,
        route: ROUTE,
        phase,
        model: tag,
        run_id: terminal_policy.run_id.as_deref(),
        plan_id: terminal_policy.plan_id.as_deref(),
        elapsed_ms: Some(entered.elapsed().as_millis() as u64),
        ..crate::facade_log::FacadePhase::default()
    };
    // What the engine SAID, kept where the journal can read it: the streaming
    // path consumes its failure inside the helper, so without this the only
    // recorded fact is that something upstream failed.
    let mut failure: Option<UpstreamFailure> = None;
    let Some((mut client, upstream, progress)) = openai_stream_upstream_with_custody(
        request,
        host_port,
        token,
        openai_body,
        request_id,
        Some(tag),
        refuse_upstream,
        &mut |observed| failure = Some(observed.clone()),
        Some(cancelled),
        request_lease,
    ) else {
        let kept = crate::facade_log::persist_refused_request(openai_body);
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            upstream_body_excerpt: failure
                .as_ref()
                .and_then(|failure| {
                    crate::facade_log::UpstreamErrorExcerpt::of(&failure.body, openai_body)
                }),
            ..phase("error").with_stream_refusal(failure.as_ref(), kept.as_deref())
        });
        return;
    };
    crate::facade_log::record(&phase("upstream.answered"));
    let response_id = progress.as_ref().map(|progress| progress.id.clone()).unwrap_or_else(|| mint_id("resp"));
    let created_at = progress.as_ref().map(|progress| progress.created_at).unwrap_or_else(unix_seconds);
    let snapshot = json!({
        "id": response_id,
        "object": "response",
        "created_at": created_at,
        "status": "in_progress",
        "model": tag,
        "output": [],
    });
    let mut emitter = Emitter {
        client: client.as_mut(),
        sequence_number: progress.as_ref().map(|progress| progress.sequence_number).unwrap_or(0),
        namespaces,
        managed_terminal: terminal_policy.qualified || request_lease.has_round_authority(),
        last_client_write: progress.as_ref().map(|progress| progress.last_named).unwrap_or_else(std::time::Instant::now),
    };
    if !progress.as_ref().is_some_and(|progress| progress.started) && emitter
        .emit("response.created", json!({ "response": snapshot }))
        .and_then(|()| emitter.emit("response.in_progress", json!({ "response": snapshot })))
        .is_err()
    {
        cancel_upstream_request(host_port, token, request_id);
        return;
    }

    // The upstream is read on its own thread (`UpstreamPump`) so this loop can
    // keep speaking while llama-server prefills. Every idle tick re-states
    // `response.in_progress`: measured against the real codex.exe 0.154.0, an
    // SSE COMMENT does not reset its `stream_idle_timeout_ms` and a named
    // event does.
    let mut pump = crate::runtime::UpstreamPump::start_with_custody(upstream.into_reader(),request_lease.retain_upstream());
    let heartbeat = crate::runtime::stream_keepalive_interval();
    // The ONE decode/framing contract (`stream_sse`): a socket read is neither
    // a UTF-8 character boundary nor an SSE event boundary.
    let mut events = crate::stream_sse::SseFrameReader::new();
    let mut open = OpenItem::None;
    let mut next_output_index: u64 = 0;
    let mut finished_items: Vec<Value> = Vec::new();
    let mut finish_reason: Option<String> = None;
    let mut usage: Option<Value> = None;
    let mut timings: Option<Value> = None;
    let mut client_gone = false;
    let mut upstream_error: Option<crate::runtime::StreamFailure> = None;
    let mut saw_done = false;
    let mut keepalives: u64 = 0;
    let mut first_token_seen = false;
    let mut first_visible_seen = false;
    let mut request_budget: Option<Value> = None;
    // W6 item 10: an obvious loop or a stall ends this ONE answer as failed.
    let mut guard = crate::local_response_guard::StreamGuard::new(crate::local_response_guard::feature_enabled());
    let mut guard_stop: Option<&'static str> = None;

    // The heartbeat is due when the CLIENT has heard nothing for the interval
    // — not when the upstream has sent nothing. Reasoning deltas are upstream
    // bytes that produce no Responses event, so an upstream-keyed beat would
    // sit watching a busy engine while the client heard silence.
    let mut last_disconnect_probe = std::time::Instant::now();
    macro_rules! probe_disconnect_if_due {
        ($label:lifetime) => {
            if last_disconnect_probe.elapsed() >= std::time::Duration::from_millis(250) {
                if write_flushed(emitter.client, b"e\r\n: keep-alive\n\n\r\n").is_err() {
                    client_gone = true;
                    break $label;
                }
                last_disconnect_probe = std::time::Instant::now();
            }
        };
    }
    macro_rules! heartbeat_if_due {
        ($label:lifetime) => {
            if emitter.last_client_write.elapsed() >= heartbeat {
                keepalives += 1;
                if emitter
                    .emit("response.in_progress", json!({ "response": snapshot }))
                    .is_err()
                {
                    client_gone = true;
                    break $label;
                }
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    keepalives: Some(keepalives),
                    ..phase("stream.keepalive")
                });
            }
        };
    }

    'read: loop {
        if cancelled.load(std::sync::atomic::Ordering::Acquire) {
            cancel_upstream_request(host_port,token,request_id);
            upstream_error=Some(crate::runtime::StreamFailure{code:"round_request_cancelled".into(),
                message:"The round was released before output publication.".into(),retryable:false,retry_after_ms:None});
            break 'read;
        }
        // Poll no slower than the beat, so an upstream that goes quiet is
        // noticed within one interval rather than one interval after the next
        // chunk.
        let chunk = pump.next(heartbeat.min(std::time::Duration::from_millis(250)));
        let batch = match chunk.decode(&mut events) {
            Ok(Some(batch)) => batch,
            Ok(None) => {
                if let Some(code) = guard.on_idle(std::time::Instant::now()) { guard_stop = Some(code); break 'read; }
                probe_disconnect_if_due!('read);
                heartbeat_if_due!('read);
                continue 'read;
            }
            Err(error) => {
                upstream_error = Some(error);
                break 'read;
            }
        };
        for frame in batch.frames {
            let Some(parsed) = parse_openai_stream_payload(&frame.data) else {
                continue;
            };
            if terminal_policy.qualified {
                if let Some(budget) = parsed.request_budget {
                    if budget["mode"] == "native_context" {
                        crate::facade_log::record(&phase("budget.native_context"));
                    }
                    request_budget = Some(budget);
                }
            }
            let completing_tool_call = parsed.finish_reason.as_deref() == Some("tool_calls");
            if let Some(reported) = parsed.usage {
                usage = Some(reported);
            }
            if let Some(measured) = parsed.timings {
                crate::generation_progress::update(terminal_policy.run_id.as_deref(), Some(&measured));
                timings = Some(measured);
            }
            if let Some(reason) = parsed.finish_reason {
                finish_reason = Some(reason);
            }
            if let Some(failure) = parsed.error { upstream_error = Some(failure); break 'read; }
            if parsed.done {
                saw_done = true;
                break 'read;
            }
            let texts = [parsed.content.as_deref(), parsed.reasoning.as_deref()].into_iter().chain(parsed.tool_deltas.iter().map(|d| d.arguments_fragment.as_deref()));
            if let Some(code) = guard.on_frame(texts, std::time::Instant::now()) { guard_stop = Some(code); break 'read; }
            // The moment prefill ended, recorded once: every millisecond before
            // it belongs to the model reading the prompt, and every millisecond
            // after it to generation. Without this line the two are one number.
            if !first_token_seen
                && (parsed.content.is_some()
                    || parsed.reasoning.is_some()
                    || !parsed.tool_deltas.is_empty())
            {
                first_token_seen = true;
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    keepalives: Some(keepalives),
                    ..phase("stream.first_token")
                });
            }
            let mut write_result: std::io::Result<()> = Ok(());
            if !first_visible_seen && parsed.content.as_deref().is_some_and(|text| !text.is_empty()) {
                first_visible_seen = true;
                crate::facade_log::record(&phase("stream.first_visible_text"));
            }
            // M8.3a: the thinking goes out AS IT IS THOUGHT. Reasoning still
            // never enters `output_text` — it is its own item — but it is no
            // longer invisible until the turn ends.
            if let Some(reasoning) = parsed.reasoning.as_deref().filter(|text| !text.is_empty()) {
                write_result = ensure_reasoning_item(
                    &mut emitter,
                    &mut open,
                    &mut next_output_index,
                    &mut finished_items,
                )
                .and_then(|()| {
                    if let OpenItem::Reasoning { item_id, output_index, text: buffer } = &mut open {
                        buffer.push_str(reasoning);
                        let payload = json!({
                            "item_id": item_id.clone(),
                            "output_index": *output_index,
                            "summary_index": 0,
                            "delta": reasoning,
                        });
                        emitter.emit("response.reasoning_summary_text.delta", payload)
                    } else {
                        Ok(())
                    }
                });
            }
            if write_result.is_ok() {
                if let Some(text) = parsed.content.as_deref() {
                    write_result = ensure_message_item(
                        &mut emitter,
                        &mut open,
                        &mut next_output_index,
                        &mut finished_items,
                    )
                    .and_then(|()| {
                        if let OpenItem::Message { item_id, output_index, text: buffer } = &mut open
                        {
                            buffer.push_str(text);
                            let payload = json!({
                                "item_id": item_id.clone(),
                                "output_index": *output_index,
                                "content_index": 0,
                                "delta": text,
                            });
                            emitter.emit("response.output_text.delta", payload)
                        } else {
                            Ok(())
                        }
                    });
                }
            }
            if write_result.is_ok() {
                for tool_delta in &parsed.tool_deltas {
                    write_result = ensure_function_item(
                        &mut emitter,
                        &mut open,
                        &mut next_output_index,
                        &mut finished_items,
                        tool_delta.index,
                        tool_delta.id.as_deref(),
                        tool_delta.name.as_deref(),
                    )
                    .and_then(|()| {
                        let fragment = tool_delta.arguments_fragment.as_deref().unwrap_or("");
                        if fragment.is_empty() {
                            return Ok(());
                        }
                        let names = emitter.namespaces;
                        if let OpenItem::FunctionCall { item_id, output_index, arguments, name, .. } = &mut open {
                            arguments.push_str(fragment);
                            // A freeform call's fragments are JSON around its
                            // `input`, not the input itself: it is published
                            // whole when it closes (`close_open_item`).
                            if names.is_custom(name) {
                                return Ok(());
                            }
                            let payload = json!({
                                "item_id": item_id.clone(),
                                "output_index": *output_index,
                                "delta": fragment,
                            });
                            emitter.emit("response.function_call_arguments.delta", payload)
                        } else {
                            Ok(())
                        }
                    });
                    if write_result.is_err() {
                        break;
                    }
                }
            }
            if completing_tool_call {
                if let OpenItem::FunctionCall { name, arguments, .. } = &open {
                    if emitter.namespaces.structured_patch.contains(name) && custom_tool::uses_structured_patch(arguments) {
                        crate::facade_log::record(&crate::facade_log::FacadePhase {
                            tool_name: Some(name), ..phase("tool.arguments.structured_patch") });
                    }
                }
            }
            if write_result.is_err() {
                client_gone = true;
                break 'read;
            }
            // A frame that produced no client-visible event (a bare usage
            // frame, an empty delta) leaves the client exactly as silent as an
            // idle socket does. Same rule, same place. Since M8.3a a reasoning
            // delta is no longer one of those frames.
            probe_disconnect_if_due!('read);
                heartbeat_if_due!('read);
        }
        if batch.eof {
            break 'read;
        }
    }

    if client_gone {
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            closed_by: Some("client"),
            keepalives: Some(keepalives),
            ..phase("stream.closed")
        });
        cancel_upstream_request(host_port, token, request_id);
        return;
    }

    if guard_stop.is_some() { cancel_upstream_request(host_port, token, request_id); }
    if upstream_error.is_none() && !saw_done && guard_stop.is_none() {
        upstream_error = Some("upstream stream ended without [DONE]".to_string().into());
    }
    if let Some(failure) = upstream_error {
        let detail = failure.message;
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            error_code: Some("upstream_error"),
            error_detail: Some(&detail),
            closed_by: Some("upstream"),
            keepalives: Some(keepalives),
            ..phase("error")
        });
        let _ = emitter.emit(
            "response.failed",
            json!({ "response": { "id": response_id, "object": "response", "created_at": created_at,
                "model": tag, "status": "failed", "output": [],
                "error": { "message": detail, "type": "server_error", "code": if failure.code=="round_request_cancelled" {"round_request_cancelled"}else{"server_error"}, "source_code": failure.code,
                    "retryable": failure.retryable, "retryAfterMs": failure.retry_after_ms } } }),
        );
        let _ = emitter.terminate();
        return;
    }

    // Closes whatever was open, INCLUDING a reasoning item the model never
    // followed with an answer: a turn that is nothing but thinking still
    // publishes the thinking it did.
    // An item the model was still writing when the window filled is closed
    // here like any other: what was streamed stays streamed, and the turn's
    // failure is the terminal event below, never a retraction.
    if let Err(error)=request_lease.commit_round_authority(){
        terminal::reject_round_output(&mut emitter,&mut open,&mut finished_items,&response_id,created_at,tag,error.code);return;
    }
    let managed=emitter.managed_terminal;
    let mut closing = close_open_item(&mut emitter, &mut open, &mut finished_items);
    if closing.is_ok() && managed {
        // D11: only `length` is a cut; a natural stop releases its tools. A write
        // error here falls through to the journaled `stream.closed` below.
        let cut = terminal::is_cut(finish_reason.as_deref()) || guard_stop.is_some();
        if !cut { terminal::normalize_natural_arguments(&mut finished_items); }
        closing = terminal::release_tools(&mut emitter, &mut finished_items, cut);
    }
    if closing.is_ok() {
        runtime.record_engine_turn(usage.as_ref(), timings.as_ref());
        let mut terminal = stream_terminal_document(
            &response_id,
            created_at,
            tag,
            finished_items,
            finish_reason.as_deref(),
            usage.as_ref(),
            timings.as_ref(),
            context_window_tokens,
        );
        let cap = request_budget.as_ref().and_then(|b| b["maxOutputTokens"].as_u64()).or_else(|| openai_body["max_tokens"].as_u64());
        if let Some(filled) = terminal::settle_capacity_bound(&mut terminal.document, finish_reason.as_deref(), request_budget.as_ref(), usage.as_ref()) {
            terminal.event = "response.failed";
            terminal.filled = Some(filled);
        }
        if terminal_policy.qualified && terminal::settle_measured(&mut terminal.document, finish_reason.as_deref(), context_window_tokens, cap, usage.as_ref()) {
            terminal.event = "response.failed";
        }
        if let Some(code) = guard_stop { crate::local_response_guard::settle_stopped(&mut terminal.document, code); terminal.event = "response.failed"; }
        if let Some(budget) = request_budget { terminal.document["request_budget"] = budget; }
        if tool_output::settle(&mut terminal.document, openai_body) { terminal.event = "response.failed"; }
        let final_document = terminal.document;
        // The terminal line, and the one that answers "did the model ever ask
        // for a tool?": the name and the size of its arguments, never the
        // arguments.
        let tool = final_document["output"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|item| is_tool_call_item(item));
        let filled_message = terminal.filled.map(|filled| filled.message());
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            finish_reason: finish_reason.as_deref(),
            prompt_tokens: final_document["usage"]["input_tokens"].as_u64(),
            completion_tokens: final_document["usage"]["output_tokens"].as_u64(),
            prompt_ms: timings.as_ref().and_then(|t| t["prompt_ms"].as_f64()),
            prompt_evaluated_tokens: timings.as_ref().and_then(|t| t["prompt_n"].as_u64()),
            plan_id: final_document["request_budget"]["planId"].as_str().or(terminal_policy.plan_id.as_deref()),
            predicted_ms: timings.as_ref().and_then(|t| t["predicted_ms"].as_f64()),
            predicted_tokens: timings.as_ref().and_then(|t| t["predicted_n"].as_u64()),
            cached_input_tokens: final_document["usage"]["input_tokens_details"]["cached_tokens"].as_u64(),
            requested_cap_reached: final_document["incomplete_details"]["requested_cap_reached"].as_bool(),
            capacity_reached: final_document["incomplete_details"]["capacity_reached"].as_bool().or(terminal.filled.map(|_| true)),
            exact_prompt_tokens: final_document["request_budget"]["promptTokens"].as_u64(),
            max_output_tokens: final_document["request_budget"]["maxOutputTokens"].as_u64(),
            budget_margin: final_document["request_budget"]["margin"].as_u64(),
            keepalives: Some(keepalives),
            tool_name: tool.and_then(|call| call.get("name")).and_then(Value::as_str),
            tool_arguments_bytes: tool.and_then(tool_call_payload).map(str::len),
            closed_by: Some("facade"),
            // 14 Oct 2026: the `length` + failed close, visible as such.
            error_code: journal_error_code(&final_document),
            error_detail: filled_message.as_deref(),
            context_window_tokens: terminal.filled.map(|filled| filled.context_window_tokens),
            ..phase(terminal.event)
        });
        closing = emitter
            .emit(terminal.event, json!({ "response": final_document }))
            .and_then(|()| emitter.terminate());
    }
    if closing.is_err() {
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            closed_by: Some("client"),
            keepalives: Some(keepalives),
            ..phase("stream.closed")
        });
        cancel_upstream_request(host_port, token, request_id);
    }
}

use terminal::stream_terminal_document;

/// M8.3a: open the streamed reasoning item (and its summary part) if it is not
/// already the current item.
///
/// The summary starts EMPTY and is filled by `response.reasoning_summary_text.delta`;
/// `close_open_item` publishes the assembled `summary_text` in the `.done`
/// events and in the completed document, so a client that ignores the deltas
/// still sees exactly the item this facade published before M8.3a.
fn ensure_reasoning_item(
    emitter: &mut Emitter<'_>,
    open: &mut OpenItem,
    next_output_index: &mut u64,
    finished_items: &mut Vec<Value>,
) -> std::io::Result<()> {
    if matches!(open, OpenItem::Reasoning { .. }) {
        return Ok(());
    }
    close_open_item(emitter, open, finished_items)?;
    let item_id = mint_id("rs");
    let output_index = *next_output_index;
    *next_output_index += 1;
    emitter.emit(
        "response.output_item.added",
        json!({
            "output_index": output_index,
            "item": {
                "type": "reasoning",
                "id": item_id,
                "status": "in_progress",
                "summary": [],
            },
        }),
    )?;
    emitter.emit(
        "response.reasoning_summary_part.added",
        json!({
            "item_id": item_id,
            "output_index": output_index,
            "summary_index": 0,
            "part": { "type": "summary_text", "text": "" },
        }),
    )?;
    *open = OpenItem::Reasoning { item_id, output_index, text: String::new() };
    Ok(())
}

/// Open the streamed message item (and its text part) if it is not already
/// the current item.
fn ensure_message_item(
    emitter: &mut Emitter<'_>,
    open: &mut OpenItem,
    next_output_index: &mut u64,
    finished_items: &mut Vec<Value>,
) -> std::io::Result<()> {
    if matches!(open, OpenItem::Message { .. }) {
        return Ok(());
    }
    close_open_item(emitter, open, finished_items)?;
    let item_id = mint_id("msg");
    let output_index = *next_output_index;
    *next_output_index += 1;
    emitter.emit(
        "response.output_item.added",
        json!({
            "output_index": output_index,
            "item": {
                "type": "message",
                "id": item_id,
                "role": "assistant",
                "status": "in_progress",
                "content": [],
            },
        }),
    )?;
    emitter.emit(
        "response.content_part.added",
        json!({
            "item_id": item_id,
            "output_index": output_index,
            "content_index": 0,
            "part": { "type": "output_text", "text": "", "annotations": [] },
        }),
    )?;
    *open = OpenItem::Message { item_id, output_index, text: String::new() };
    Ok(())
}

/// Open the streamed function_call item for `upstream_index` if it is not
/// already the current item — or the `custom_tool_call` item, when the name is
/// one of this request's freeform tools.
fn ensure_function_item(
    emitter: &mut Emitter<'_>,
    open: &mut OpenItem,
    next_output_index: &mut u64,
    finished_items: &mut Vec<Value>,
    upstream_index: u64,
    id: Option<&str>,
    name: Option<&str>,
) -> std::io::Result<()> {
    if let OpenItem::FunctionCall { upstream_index: current, .. } = open {
        if *current == upstream_index {
            return Ok(());
        }
    }
    close_open_item(emitter, open, finished_items)?;
    let name = name.unwrap_or("").to_string();
    // A call to a freeform tool opens as the `custom_tool_call` it will close
    // as; its input is published whole at `output_item.done`.
    let custom = emitter.namespaces.is_custom(&name);
    let item_id = mint_id(if custom { "ctc" } else { "fc" });
    let output_index = *next_output_index;
    *next_output_index += 1;
    // The upstream tool id IS the call_id, verbatim; minted only when the
    // engine omitted one (the item must stay addressable).
    let call_id = id.map(str::to_string).unwrap_or_else(|| mint_id("call"));
    let item = if custom {
        json!({
            "type": "custom_tool_call",
            "id": item_id,
            "call_id": call_id,
            "name": name,
            "input": "",
            "status": "in_progress",
        })
    } else {
        json!({
            "type": "function_call",
            "id": item_id,
            "call_id": call_id,
            "name": name,
            "arguments": "",
            "status": "in_progress",
        })
    };
    emitter.emit("response.output_item.added", json!({ "output_index": output_index, "item": item }))?;
    *open = OpenItem::FunctionCall {
        item_id,
        output_index,
        call_id,
        name,
        arguments: String::new(),
        upstream_index,
    };
    Ok(())
}

/// Close the current output item with its `.done` events and remember its
/// completed form for `response.completed`.
fn close_open_item(
    emitter: &mut Emitter<'_>,
    open: &mut OpenItem,
    finished_items: &mut Vec<Value>,
) -> std::io::Result<()> {
    match std::mem::replace(open, OpenItem::None) {
        OpenItem::None => Ok(()),
        OpenItem::Reasoning { item_id, output_index, text } => {
            emitter.emit(
                "response.reasoning_summary_text.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "summary_index": 0,
                    "text": text,
                }),
            )?;
            emitter.emit(
                "response.reasoning_summary_part.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "summary_index": 0,
                    "part": { "type": "summary_text", "text": text },
                }),
            )?;
            // The SAME item the pre-M8.3a facade published at
            // `response.completed`, with `status` added because it is now an
            // item that was opened and closed rather than assembled at the end.
            let item = json!({
                "type": "reasoning",
                "id": item_id,
                "status": "completed",
                "summary": [{ "type": "summary_text", "text": text }],
            });
            emitter.emit(
                "response.output_item.done",
                json!({ "output_index": output_index, "item": item }),
            )?;
            finished_items.push(item);
            Ok(())
        }
        OpenItem::Message { item_id, output_index, text } => {
            emitter.emit(
                "response.output_text.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "content_index": 0,
                    "text": text,
                }),
            )?;
            emitter.emit(
                "response.content_part.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "content_index": 0,
                    "part": { "type": "output_text", "text": text, "annotations": [] },
                }),
            )?;
            let item = json!({
                "type": "message",
                "id": item_id,
                "role": "assistant",
                "status": "completed",
                "content": [{ "type": "output_text", "text": text, "annotations": [] }],
            });
            emitter.emit(
                "response.output_item.done",
                json!({ "output_index": output_index, "item": item }),
            )?;
            finished_items.push(item);
            Ok(())
        }
        OpenItem::FunctionCall { item_id, output_index, call_id, name, arguments, .. } if emitter.namespaces.is_custom(&name) => {
            let input = custom_tool_input_for(&name, &arguments, emitter.namespaces);
            if emitter.managed_terminal {
                // Held like a function call until the terminal is known
                // (`terminal::release_tools`).
                finished_items.push(json!({"type":"custom_tool_call","id":item_id,"call_id":call_id,"name":name,"input":input,"status":"in_progress"}));
                return Ok(());
            }
            terminal::emit_custom_input(emitter, &json!(item_id), output_index as usize, &json!(input))?;
            let item = json!({
                "type": "custom_tool_call",
                "id": item_id,
                "call_id": call_id,
                "name": name,
                "input": input,
                "status": "completed",
            });
            emitter.emit(
                "response.output_item.done",
                json!({ "output_index": output_index, "item": item }),
            )?;
            finished_items.push(item);
            Ok(())
        }
        OpenItem::FunctionCall { item_id, output_index, call_id, name, arguments, .. } => {
            if emitter.managed_terminal {
                finished_items.push(json!({"type":"function_call","id":item_id,"call_id":call_id,"name":name,"arguments":arguments,"status":"in_progress"}));
                return Ok(());
            }
            emitter.emit(
                "response.function_call_arguments.done",
                json!({
                    "item_id": item_id,
                    "output_index": output_index,
                    "arguments": arguments,
                }),
            )?;
            let item = json!({
                "type": "function_call",
                "id": item_id,
                "call_id": call_id,
                "name": name,
                "arguments": arguments,
                "status": "completed",
            });
            emitter.emit(
                "response.output_item.done",
                json!({ "output_index": output_index, "item": item }),
            )?;
            finished_items.push(item);
            Ok(())
        }
    }
}

// -------------------------------------------------------------------- tests

#[cfg(test)]
#[path = "facade_responses_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "facade_responses_guards_tests.rs"]
mod guards;
