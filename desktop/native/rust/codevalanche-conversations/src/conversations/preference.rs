//! The conversation's saved model choice (`modelPreference`), as the TS ledger
//! keeps it: `lib/ai/codevalancheModelPreference.ts` (schema, serialize, legacy
//! mirror), `lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts` and
//! `lib/ai/codevalancheAgentDefaultChoiceCodec.ts`. The same port the Settings
//! domain carries (`desktop/domains/settings/src/preference.rs`), over this
//! crate's JSON values. It describes saved intent only; nothing here grants a
//! run.
//!
//! RETIRED HERE: the native conversation routes kept only `modelId`. A New
//! task's model, an "Automatic" pick or a Gemini auto pick was dropped, and
//! every native write stripped the preference 1.1.0 saved on each row, so the
//! conversation reopened (after a restart, on a branch, on the phone) on
//! another model. The ledger and the routes call the hooks at the end.
use super::Summary;
use crate::{
    http::Response, imports::http::Body, messages::trim_js_str, routes::RouteId, Error, Result,
};
use serde_json::{json, Map, Value};

/// `CODEVALANCHE_PROVIDER_DRIVER_IDS` and `CODEVALANCHE_HARNESS_IDS`, read
/// from the one registry (`codevalanche-harness-registry`).
fn is_driver_id(id: &str) -> bool {
    codevalanche_harness_registry::is_provider_driver_id(id)
}
fn is_harness_id(id: &str) -> bool {
    codevalanche_harness_registry::ids().iter().any(|h| h == id)
}
const HARNESS_DEFAULT_MODEL_ID: &str = "codevalanche-harness-default";

fn units(v: &Value) -> Option<usize> {
    v.as_str().map(|s| s.encode_utf16().count())
}
fn string_between(v: &Value, min: usize, max: usize) -> bool {
    units(v).is_some_and(|n| n >= min && n <= max)
}
fn only_keys(m: &Map<String, Value>, allowed: &[&str]) -> bool {
    m.keys().all(|k| allowed.contains(&k.as_str()))
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

/// `isCodevalancheHarnessDefaultModelId`: the bare id or any `<driver>:` spelling.
fn is_harness_default_model_id(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let trimmed = trim_js_str(text);
    if trimmed.is_empty() {
        return false;
    }
    let bare = trimmed.split_once(':').map_or(trimmed, |(_, bare)| bare);
    bare.to_lowercase() == HARNESS_DEFAULT_MODEL_ID
}

/// `decodeCodevalancheAgentDefaultChoice`.
fn decode_agent_default(value: &Value) -> Option<Value> {
    let m = value.as_object()?;
    if m.get("kind").and_then(Value::as_str) != Some("agent_default") {
        return None;
    }
    if !only_keys(
        m,
        &[
            "kind",
            "connectionId",
            "driverId",
            "harnessId",
            "harnessConnectionId",
            "nativeDefaultRef",
            "configurationRevision",
            "options",
        ],
    ) {
        return None;
    }
    let reference = |v: Option<&Value>| {
        v.and_then(Value::as_str).is_some_and(|t| {
            !t.is_empty() && t.encode_utf16().count() <= 128 && t == trim_js_str(t)
        })
    };
    let connection = m.get("connectionId");
    let driver = m.get("driverId").and_then(Value::as_str);
    let harness = m.get("harnessId").and_then(Value::as_str);
    if !reference(connection)
        || !driver.is_some_and(|d| is_driver_id(d))
        || !harness.is_some_and(|h| is_harness_id(h))
        || (m.get("nativeDefaultRef").is_some() && !reference(m.get("nativeDefaultRef")))
        || m.get("configurationRevision").is_some_and(|v| {
            !v.as_f64()
                .is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9007199254740991.0 && n > 0.0)
        })
        || m.get("harnessConnectionId")
            .is_some_and(|v| Some(v) != connection)
        || m.get("options").is_some_and(|v| !v.is_object())
    {
        return None;
    }
    let mut out = Map::new();
    out.insert("kind".into(), Value::String("agent_default".into()));
    out.insert("connectionId".into(), connection?.clone());
    out.insert("driverId".into(), m.get("driverId")?.clone());
    out.insert("harnessId".into(), m.get("harnessId")?.clone());
    if let Some(options) = m.get("options").and_then(Value::as_object) {
        out.insert(
            "options".into(),
            Value::Object(
                options
                    .iter()
                    .filter(|(k, _)| k.as_str() != "__proto__")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
        );
    }
    Some(Value::Object(out))
}

/// `CodevalancheModelChoiceSchema` (exact, strict).
fn parse_exact_choice(value: &Value) -> Option<Value> {
    let m = value.as_object()?;
    let keys = [
        "connectionId",
        "driverId",
        "modelId",
        "harnessId",
        "harnessConnectionId",
        "options",
    ];
    if !only_keys(m, &keys) {
        return None;
    }
    if !string_between(m.get("connectionId")?, 1, 128)
        || !m
            .get("driverId")?
            .as_str()
            .is_some_and(|d| is_driver_id(d))
        || !string_between(m.get("modelId")?, 1, 256)
        || m.get("harnessId")
            .is_some_and(|v| !v.as_str().is_some_and(|h| is_harness_id(h)))
        || m.get("harnessConnectionId")
            .is_some_and(|v| !string_between(v, 1, 128))
        || m.get("options").is_some_and(|v| !v.is_object())
    {
        return None;
    }
    let mut out = Map::new();
    for k in keys {
        if let Some(v) = m.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    Some(Value::Object(out))
}

/// `CodevalancheModelPreferenceSchema.parse` (not nullable).
fn parse_object(value: &Value) -> Option<Value> {
    let m = value.as_object()?;
    if !only_keys(m, &["modelChoice", "reasoningEffort"]) {
        return None;
    }
    let choice = m.get("modelChoice")?;
    let choice = decode_agent_default(choice).or_else(|| parse_exact_choice(choice))?;
    let effort = match m.get("reasoningEffort")? {
        Value::Null => Value::Null,
        v => {
            let trimmed = trim_js_str(v.as_str()?);
            if trimmed.is_empty() || trimmed.encode_utf16().count() > 64 {
                return None;
            }
            Value::String(trimmed.into())
        }
    };
    let mut out = Map::new();
    out.insert("modelChoice".into(), choice);
    out.insert("reasoningEffort".into(), effort);
    Some(Value::Object(out))
}

/// `CodevalancheModelPreferenceSchema.nullable().safeParse(value)`; `None` is a failure.
pub(crate) fn parse_nullable(value: &Value) -> Option<Value> {
    if value.is_null() {
        Some(Value::Null)
    } else {
        parse_object(value)
    }
}

/// `serializeCodevalancheModelPreference` for a write (null stays null): the
/// stored value or the TS write error code.
pub(crate) fn serialize(value: &Value) -> std::result::Result<Value, &'static str> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let parsed = parse_object(value).ok_or("invalid_model_choice")?;
    let choice = &parsed["modelChoice"];
    if choice["kind"] == "agent_default" {
        let door = matches!(
            (text(&choice["driverId"]), text(&choice["harnessId"])),
            ("anthropic-cli", "claude-code")
                | ("codex", "codex")
                | ("gemini", "gemini-cli")
                | ("acp", "acp")
                | ("opencode", "opencode")
                | ("pi", "pi")
                | ("muse", "muse")
        );
        return if door {
            Ok(parsed)
        } else {
            Err("native_default_route_unqualified")
        };
    }
    let model = text(&choice["modelId"]);
    if !is_harness_default_model_id(&choice["modelId"]) {
        let auto = matches!(
            trim_js_str(model).to_lowercase().as_str(),
            "auto" | "codevalanche-auto"
        );
        // Gemini CLI's own "auto" is a real model row; any other auto sentinel is not.
        if auto
            && !(model == "auto"
                && choice["driverId"] == "gemini"
                && choice["harnessId"] == "gemini-cli")
        {
            return Err("invalid_model_choice");
        }
        return Ok(parsed);
    }
    if model != HARNESS_DEFAULT_MODEL_ID {
        return Err("invalid_model_choice");
    }
    Err("native_default_attestation_required")
}

/// `readCodevalancheModelPreferenceLegacyModelId`: the `driver:model` mirror
/// 1.0.1 reads, or null for a choice with no exact model (agent_default).
pub(crate) fn legacy_model_id(preference: &Value) -> Value {
    let choice = &preference["modelChoice"];
    if !choice.is_object() || choice["kind"] == "agent_default" {
        return Value::Null;
    }
    let Some(model) = choice["modelId"].as_str() else {
        return Value::Null;
    };
    if trim_js_str(model).is_empty() || is_harness_default_model_id(&choice["modelId"]) {
        return Value::Null;
    }
    Value::String(format!("{}:{model}", text(&choice["driverId"])))
}

/// `patchWorkspaceConversationModelPreference` before the ledger lock: a
/// request that names both a preference and a `modelId` is refused; otherwise
/// the preference to store (`None` = not in the request).
fn request(body: &Body) -> std::result::Result<Option<Value>, &'static str> {
    let Some(field) = body.field("modelPreference") else {
        return Ok(None);
    };
    let preference: Value =
        serde_json::from_str(field.raw.get()).map_err(|_| "invalid_model_choice")?;
    // The create route drops a `modelId` its schema would not keep (`.catch`).
    let model_id = body
        .field("modelId")
        .and_then(|v| v.string())
        .is_some_and(|s| !s.is_empty() && s.len() <= 160);
    if !preference.is_null() && model_id {
        return Err("conflicting_model_preferences");
    }
    serialize(&preference).map(Some)
}

/// Route schema and write policy, after the other request fields passed:
/// `CodevalancheModelPreferenceSchema.nullable().optional()` on create and
/// PATCH, then the TS routes' 400 `{ error: code }` for a refused choice.
pub(crate) fn refusal(
    route: RouteId,
    body: &Body,
    issues: &mut Vec<Value>,
) -> Result<Option<Response>> {
    if !matches!(route, RouteId::Conversations | RouteId::ConversationById) {
        return Ok(None);
    }
    let Some(field) = body.field("modelPreference") else {
        return Ok(None);
    };
    let shaped = serde_json::from_str::<Value>(field.raw.get())
        .ok()
        .and_then(|v| parse_nullable(&v))
        .is_some();
    if !shaped {
        issues.push(
            json!({"code":"invalid_union","path":["modelPreference"],"message":"Invalid input"}),
        );
        return Ok(None);
    }
    if !issues.is_empty() {
        return Ok(None);
    }
    match request(body) {
        Ok(_) => Ok(None),
        Err(code) => Response::json(400, &json!({"ok":false,"error":code})).map(Some),
    }
}
fn stored(body: &Body) -> Result<Option<Value>> {
    request(body).map_err(|code| Error::new(400, code, code))
}

/// Create input: a New task's picked model arrives as `modelPreference`
/// alone, and the conversation is born with it and its `modelId` mirror (H98).
pub(crate) fn create_fields(body: &Body, fields: &mut Vec<String>) -> Result<()> {
    if let Some(preference) = stored(body)? {
        fields.retain(|field| !field.starts_with("\"modelId\":"));
        fields.push(format!("\"modelId\":{}", legacy_model_id(&preference)));
        fields.push(format!("\"modelPreference\":{preference}"));
    }
    Ok(())
}

/// PATCH input (an open JSON object): the ledger writes the stored choice
/// and its `modelId` mirror together.
pub(crate) fn update_fields(body: &Body, raw: &mut String) -> Result<()> {
    if let Some(preference) = stored(body)? {
        if raw.len() > 1 {
            raw.push(',');
        }
        raw.push_str(&format!("\"modelPreference\":{preference}"));
    }
    Ok(())
}

/// Ledger read: optional, as in the TS summary schema, so a row that never had
/// a saved choice stays without the key.
pub(super) fn keep(old: &Map<String, Value>, map: &mut Map<String, Value>) {
    if let Some(value) = old.get("modelPreference") {
        // A malformed choice is kept exactly as stored, not refused: failing the
        // read would empty the whole workspace's conversation list on upgrade.
        let kept = parse_nullable(value).unwrap_or_else(|| value.clone());
        map.insert("modelPreference".into(), kept);
    }
}

/// A stored value is a usable saved choice only if it parses; a malformed one
/// kept by `keep` reads as "no saved choice".
pub(crate) fn saved_choice(value: &Value) -> bool {
    parse_nullable(value).is_some_and(|parsed| parsed.is_object())
}

/// Ledger create: a saved choice owns the `modelId` mirror, so a caller's
/// `modelId` (a branch copies the source's) does not replace it.
pub(super) fn owns_model_id(
    fields: &indexmap::IndexMap<String, Box<serde_json::value::RawValue>>,
    metadata: &mut super::MetadataPatch,
) {
    if fields
        .get("modelPreference")
        .is_some_and(|value| value.get() != "null")
    {
        metadata.shift_remove("modelId");
    }
}

/// Ledger create: the new row stores the choice and its legacy mirror.
pub(super) fn born(input: &Value, rest: &mut Map<String, Value>) {
    if let Some(preference) = input.get("modelPreference") {
        if !preference.is_null() {
            rest.insert("modelId".into(), legacy_model_id(preference));
        }
        rest.insert("modelPreference".into(), preference.clone());
    }
}

/// Ledger PATCH, `patchWorkspaceConversationModelPreference`: a saved choice
/// writes itself and its legacy `modelId` mirror (null for an agent default);
/// a bare `modelId` pick retires a preference the row already had.
pub(super) fn patch(row: &mut Summary, input: &Value) {
    if let Some(preference) = input.get("modelPreference") {
        row.raw_metadata.shift_remove("modelId");
        row.rest
            .insert("modelId".into(), legacy_model_id(preference));
        row.rest
            .insert("modelPreference".into(), preference.clone());
        if !row.rest_order.iter().any(|key| key == "modelPreference") {
            row.rest_order.push("modelPreference".into());
        }
    } else if input.get("modelId").is_some() && row.rest.contains_key("modelPreference") {
        row.rest.insert("modelPreference".into(), Value::Null);
    }
}

#[cfg(test)]
mod registry_ids {
    /// The lists this file declared by hand until 1.1.36; reading them from
    /// the registry must accept exactly the same ids.
    const DRIVER_IDS_1_1_36: [&str; 19] = [
        "openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai", "zai-plan", "moonshot", "meta", "creator-local",
        "lmstudio", "openai-compatible-local", "openai-compatible-cloud", "acp", "opencode", "pi", "muse",
    ];
    const HARNESS_IDS_1_1_36: [&str; 10] = ["claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode", "grok", "acp", "opencode", "pi", "muse"];

    #[test]
    fn the_registry_accepts_the_same_driver_and_harness_ids() {
        for id in DRIVER_IDS_1_1_36.iter().chain(HARNESS_IDS_1_1_36.iter()).chain(["", "Codex", " codex", "claude", "kimi", "grok-build"].iter()) {
            assert_eq!(super::is_driver_id(id), DRIVER_IDS_1_1_36.contains(id), "driver {id:?}");
            assert_eq!(super::is_harness_id(id), HARNESS_IDS_1_1_36.contains(id), "harness {id:?}");
        }
    }
}
