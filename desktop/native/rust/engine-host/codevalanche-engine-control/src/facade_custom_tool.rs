use serde_json::{json, Value};

use super::{chat_tool_name, invalid, ResponsesRefusal, ToolNamespaces};

#[path = "facade_patch_codec.rs"]
mod patch_codec;
pub(super) fn supports_structured_patch(tool: &Value) -> bool { patch_codec::supports(tool) }
pub(super) fn uses_structured_patch(arguments: &str) -> bool {
    serde_json::from_str::<Value>(arguments).ok().is_some_and(|value| value["operations"].is_array())
}

pub(super) fn structured_patch_input(arguments: &str) -> String {
    if let Some(patch) = patch_codec::compile(arguments) { return patch; }
    // Preserve the prior one-string envelope for models that still use it.
    // A mixed/unknown object remains verbatim for the original validator.
    if let Ok(Value::Object(fields)) = serde_json::from_str(arguments) {
        if fields.len() == 1 {
            if let Some(Value::String(input)) = fields.get("input") { return input.clone(); }
        }
    }
    arguments.to_string()
}

pub(super) fn encode_history(body: &mut serde_json::Map<String, Value>, names: &std::collections::BTreeSet<String>) {
    for message in body.get_mut("messages").and_then(Value::as_array_mut).into_iter().flatten() {
        for call in message.get_mut("tool_calls").and_then(Value::as_array_mut).into_iter().flatten() {
            if !names.contains(call["function"]["name"].as_str().unwrap_or("")) { continue; }
            let encoded = call["function"]["arguments"].as_str().and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .filter(|args| args.as_object().is_some_and(|fields| fields.len() == 1))
                .and_then(|args| patch_codec::encode(args["input"].as_str()?));
            if let Some(arguments) = encoded { call["function"]["arguments"] = json!(arguments.to_string()); }
        }
    }
}

/// A Responses `custom` (freeform) tool — Codex's `apply_patch` when the model
/// catalog says `apply_patch_tool_type: "freeform"` — as a chat FUNCTION tool.
///
/// Unknown grammars travel as one raw `input` string with their grammar in
/// the description. The exact SDK patch grammar uses semantic operations;
/// its pure codec generates only the patch syntax. Both forms return through
/// the original custom tool handler (`custom_tool_calls`, `close_open_item`).
pub(super) fn translate(tool: &Value, namespace: Option<&str>) -> Result<Value, ResponsesRefusal> {
    let name = tool.get("name").and_then(Value::as_str).filter(|name| !name.is_empty())
        .ok_or_else(|| invalid("invalid_tools", "custom tool must have a name"))?;
    // Codex describes its original freeform transport here. After conversion
    // that sentence contradicts the JSON function schema; keep the purpose,
    // then describe the outer envelope separately from the raw input string.
    let mut description = tool.get("description").and_then(Value::as_str).unwrap_or("")
        .replace("This is a FREEFORM tool, so do not wrap the patch in JSON.", "")
        .trim_end().to_string();
    if !description.is_empty() { description.push_str("\n\n"); }
    if patch_codec::supports(tool) {
        description.push_str(patch_codec::DESCRIPTION);
        return Ok(json!({"type":"function","function":{"name":chat_tool_name(namespace,name),
            "description":description,"parameters":patch_codec::parameters()}}));
    }
    description.push_str(
        "Call this JSON function with exactly one argument: {\"input\":\"<complete raw tool input>\"}. \
         Escape newlines and quotes inside the JSON string. Instructions about freeform text apply to \
         the contents of `input`; the outer function arguments are always a JSON object. \
         Invoke the tool; do not print its input as an assistant message.",
    );
    let format = tool.get("format");
    if let Some(definition) = format.and_then(|format| format.get("definition")).and_then(Value::as_str).filter(|text| !text.is_empty()) {
        let syntax = format.and_then(|format| format.get("syntax")).and_then(Value::as_str).unwrap_or("grammar");
        // Explain this rule only when the supplied grammar actually declares
        // it. This is a tool-format hint, independent of model and hardware.
        if name == "apply_patch" && syntax == "lark" && definition.contains("add_line: \"+\"") {
            description.push_str(
                "\n\nPatch format: use *** Begin Patch and *** End Patch. After *** Add File: path, \
                 EVERY content line must start with +, including blank lines. Example input text:\n\
                 *** Begin Patch\n*** Add File: example.txt\n+hello\n+\n*** End Patch\n",
            );
        }
        description.push_str(&format!("\n\nThe `input` string must match this {syntax} grammar exactly:\n\n{definition}"));
    }
    Ok(json!({"type":"function","function":{
        "name":chat_tool_name(namespace,name),
        "description":description,
        "parameters":{"type":"object","properties":{"input":{"type":"string"}},"required":["input"],"additionalProperties":false},
    }}))
}

/// The raw text of a freeform call, out of the chat arguments the model wrote:
/// the `input` string when the arguments are a JSON object carrying one, and
/// otherwise the arguments VERBATIM — a model that wrote the patch bare still
/// reaches Codex, whose own parser then answers it.
fn custom_tool_input(arguments: &str) -> String {
    match serde_json::from_str::<Value>(arguments) {
        Ok(Value::Object(object)) => match object.get("input") {
            Some(Value::String(input)) => input.clone(),
            _ => arguments.to_string(),
        },
        _ => arguments.to_string(),
    }
}

pub(super) fn custom_tool_input_for(name: &str, arguments: &str, names: &ToolNamespaces) -> String {
    if names.structured_patch.contains(name) {
        return structured_patch_input(arguments);
    }
    custom_tool_input(arguments)
}

/// Buffered output: every `function_call` the model addressed to a freeform
/// tool becomes the `custom_tool_call` Codex dispatches. Runs on the chat
/// names, BEFORE `restore_tool_namespaces`.
pub(super) fn custom_tool_calls(document: &mut Value, names: &ToolNamespaces) {
    for item in document.get_mut("output").and_then(Value::as_array_mut).into_iter().flatten() {
        if item["type"] != "function_call" || !item["name"].as_str().is_some_and(|name| names.is_custom(name)) { continue; }
        *item = json!({
            "type": "custom_tool_call",
            "id": item["id"],
            "call_id": item["call_id"],
            "name": item["name"],
            "input": custom_tool_input_for(item["name"].as_str().unwrap_or(""), item["arguments"].as_str().unwrap_or(""), names),
            "status": item["status"],
        });
    }
}
