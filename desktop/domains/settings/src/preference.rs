//! Native mirror of the TS model-preference authority used by Settings:
//! `lib/ai/codevalancheModelPreference.ts` (schema, serialize, legacy mirror,
//! stored merge), `lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts`
//! (run model choice), `lib/ai/codevalancheAgentDefaultChoiceCodec.ts`
//! (agent_default decoder), `lib/ai/codevalancheHarnessDefaultModel.ts` and
//! `lib/desktop/settings/connectionModelSettings.ts`. These values describe
//! saved intent only; nothing here grants a run.
use crate::json::{JsonMap as Map, JsonValue as Value, Text};
use std::collections::HashSet;

/// `CODEVALANCHE_PROVIDER_DRIVER_IDS` and `CODEVALANCHE_HARNESS_IDS`, read
/// from the one registry (`codevalanche-harness-registry`).
pub(crate) fn is_driver_id(id: &str) -> bool {
    codevalanche_harness_registry::is_provider_driver_id(id)
}
pub(crate) fn is_harness_id(id: &str) -> bool {
    codevalanche_harness_registry::ids().iter().any(|h| h == id)
}
pub(crate) const HARNESS_DEFAULT_MODEL_ID: &str = "codevalanche-harness-default";

/// `isCodevalancheHarnessDefaultModelId`: the bare id or any `<driver>:` spelling.
pub(crate) fn is_harness_default_model_id(value: &Value) -> bool {
    let Some(text) = value.as_text() else {
        return false;
    };
    let trimmed = text.trim_units();
    if trimmed.is_empty() {
        return false;
    }
    let s = trimmed.utf8();
    let bare = s.split_once(':').map(|(_, bare)| bare).unwrap_or(s);
    bare.to_lowercase() == HARNESS_DEFAULT_MODEL_ID
}

fn units(v: &Value) -> Option<usize> {
    v.as_text().map(Text::unit_len)
}
fn string_between(v: &Value, min: usize, max: usize) -> bool {
    units(v).is_some_and(|n| n >= min && n <= max)
}
fn record(v: &Value) -> Option<&Map> {
    v.as_object()
}
fn only_keys(m: &Map, allowed: &[&str]) -> bool {
    m.iter().all(|(k, _)| allowed.contains(&k.utf8()))
}

/// `decodeCodevalancheAgentDefaultChoice`.
pub(crate) fn decode_agent_default(value: &Value) -> Option<Value> {
    let m = record(value)?;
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
        v.and_then(Value::as_text)
            .is_some_and(|t| !t.is_empty() && t.unit_len() <= 128 && *t == t.trim_units())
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
        || m.get("harnessConnectionId").is_some_and(|v| Some(v) != connection)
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
                    .filter(|(k, _)| k.utf8() != "__proto__")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ),
        );
    }
    Some(Value::Object(out))
}

/// `CodevalancheModelChoiceSchema` (exact, strict).
fn parse_exact_choice(value: &Value) -> Option<Value> {
    let m = record(value)?;
    if !only_keys(
        m,
        &[
            "connectionId",
            "driverId",
            "modelId",
            "harnessId",
            "harnessConnectionId",
            "options",
        ],
    ) {
        return None;
    }
    let connection = m.get("connectionId")?;
    let driver = m.get("driverId")?;
    let model = m.get("modelId")?;
    if !string_between(connection, 1, 128)
        || !driver.as_str().is_some_and(|d| is_driver_id(d))
        || !string_between(model, 1, 256)
        || m.get("harnessId")
            .is_some_and(|v| !v.as_str().is_some_and(|h| is_harness_id(h)))
        || m.get("harnessConnectionId")
            .is_some_and(|v| !string_between(v, 1, 128))
        || m.get("options").is_some_and(|v| !v.is_object())
    {
        return None;
    }
    let mut out = Map::new();
    for k in [
        "connectionId",
        "driverId",
        "modelId",
        "harnessId",
        "harnessConnectionId",
        "options",
    ] {
        if let Some(v) = m.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    Some(Value::Object(out))
}

/// `CodevalancheRunModelChoiceSchema`: agent_default first, then exact.
fn parse_run_choice(value: &Value) -> Option<Value> {
    decode_agent_default(value).or_else(|| parse_exact_choice(value))
}

/// `CodevalancheModelPreferenceSchema.parse` (not nullable).
fn parse_preference_object(value: &Value) -> Option<Value> {
    let m = record(value)?;
    if !only_keys(m, &["modelChoice", "reasoningEffort"]) {
        return None;
    }
    let choice = parse_run_choice(m.get("modelChoice")?)?;
    let effort = match m.get("reasoningEffort")? {
        Value::Null => Value::Null,
        v => {
            let trimmed = v.as_text()?.trim_units();
            if trimmed.is_empty() || trimmed.unit_len() > 64 {
                return None;
            }
            Value::String(trimmed)
        }
    };
    let mut out = Map::new();
    out.insert("modelChoice".into(), choice);
    out.insert("reasoningEffort".into(), effort);
    Some(Value::Object(out))
}

/// `CodevalancheModelPreferenceSchema.nullable().safeParse(value)`; `None` is a failure.
pub(crate) fn parse_nullable_preference(value: &Value) -> Option<Value> {
    if value.is_null() {
        Some(Value::Null)
    } else {
        parse_preference_object(value)
    }
}

fn is_auto_sentinel(model: &str) -> bool {
    matches!(
        model.trim().to_lowercase().as_str(),
        "auto" | "codevalanche-auto"
    )
}

/// `serializeCodevalancheModelPreference` (no attestation): the parsed value or
/// the write error code.
pub(crate) fn serialize_preference(value: &Value) -> Result<Value, &'static str> {
    let parsed = parse_preference_object(value).ok_or("invalid_model_choice")?;
    let choice = &parsed["modelChoice"];
    if choice["kind"] == "agent_default" {
        let pair = (text(&choice["driverId"]), text(&choice["harnessId"]));
        let door = matches!(
            pair,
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
        if is_auto_sentinel(model)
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

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

/// `readCodevalancheModelPreferenceLegacyModelId`: a string or null.
pub(crate) fn legacy_model_id(preference: Option<&Value>) -> Value {
    let Some(choice) = preference.and_then(|p| p.get("modelChoice")) else {
        return Value::Null;
    };
    if !choice.is_object() || choice["kind"] == "agent_default" {
        return Value::Null;
    }
    let Some(model) = choice["modelId"].as_text() else {
        return Value::Null;
    };
    if model.trim_units().is_empty() || is_harness_default_model_id(&choice["modelId"]) {
        return Value::Null;
    }
    let mut units: Vec<u16> = text(&choice["driverId"]).encode_utf16().collect();
    units.push(58);
    units.extend_from_slice(model.units());
    Value::String(Text::from_units(units))
}

/// `assertCodevalancheLegacyModelWrite`.
pub(crate) fn assert_legacy_model_write(
    next: Option<&Value>,
    current: Option<&Value>,
) -> Result<(), &'static str> {
    match next {
        Some(next) if is_harness_default_model_id(next) && Some(next) != current => {
            Err("native_default_attestation_required")
        }
        _ => Ok(()),
    }
}

/// `assertCodevalancheModelPreferenceWrite`.
pub(crate) fn assert_preference_write(next: Option<&Value>) -> Result<(), &'static str> {
    match next {
        Some(next) if !next.is_null() => serialize_preference(next).map(|_| ()),
        _ => Ok(()),
    }
}

fn nullish(v: Option<&Value>) -> bool {
    v.is_none_or(Value::is_null)
}
pub(crate) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => *n != 0.0 && !n.is_nan(),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}
fn serialize_optional(v: Option<&Value>) -> Result<Option<Value>, &'static str> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(Value::Null)),
        Some(v) => serialize_preference(v).map(Some),
    }
}

/// `mergeCodevalancheStoredModelPreference`. `None` is `undefined`; `Some(Null)` is `null`.
pub(crate) fn merge_stored_preference(
    current_model_id: Option<&Value>,
    current_preference: Option<&Value>,
    model_id: Option<&Value>,
    preference: Option<&Value>,
) -> Result<(Option<Value>, Option<Value>), &'static str> {
    let input_preference = preference;
    let preference = serialize_optional(preference)?;
    let current_preference = serialize_optional(current_preference)?;
    let echoes_unmirrored = nullish(model_id)
        && !nullish(current_model_id)
        && current_model_id == Some(&legacy_model_id(current_preference.as_ref()));
    let scalar_changed = model_id.is_some() && model_id != current_model_id && !echoes_unmirrored;
    let canonical_changed = preference.is_some() && preference != current_preference;
    let mirrored = canonical_changed
        && truthy(preference.as_ref())
        && model_id == Some(&legacy_model_id(preference.as_ref()));
    if scalar_changed
        && canonical_changed
        && truthy(model_id)
        && truthy(input_preference)
        && !mirrored
    {
        return Err("conflicting_model_preferences");
    }
    if canonical_changed && (mirrored || !(scalar_changed && truthy(model_id))) {
        return Ok((Some(legacy_model_id(preference.as_ref())), preference));
    }
    if scalar_changed {
        return Ok((
            model_id.cloned(),
            current_preference.as_ref().map(|_| Value::Null),
        ));
    }
    let kept = if preference.is_some() {
        preference
    } else {
        current_preference
    };
    let first = if echoes_unmirrored {
        None
    } else {
        model_id.filter(|v| !v.is_null())
    };
    let model = first
        .or(current_model_id.filter(|v| !v.is_null()))
        .cloned()
        .unwrap_or_else(|| legacy_model_id(kept.as_ref()));
    Ok((Some(model), kept))
}

fn connection_instance_id(v: &Value) -> bool {
    // /^cvconn_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
    let Some(s) = v.as_str() else { return false };
    let Some(rest) = s.strip_prefix("cvconn_") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    let hex = |p: &str| p.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    parts.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&parts)
            .all(|(n, p)| p.len() == *n && hex(p))
        && parts[2].starts_with('4')
        && parts[3].starts_with(['8', '9', 'a', 'b'])
}

fn model_id(v: &Value) -> bool {
    v.as_text().is_some_and(|t| {
        let n = t.unit_len();
        n >= 1 && n <= 1024 && *t == t.trim_units() && !t.units().iter().any(|u| matches!(u, 0 | 10 | 13))
    })
}
fn model_ids(v: &Value) -> bool {
    v.as_array().is_some_and(|a| {
        let mut seen = HashSet::new();
        a.len() <= 256 && a.iter().all(|v| model_id(v) && seen.insert(text(v).to_string()))
    })
}
fn declared_model(v: &Value) -> Option<Value> {
    let m = record(v)?;
    if !only_keys(m, &["rawModelId", "label"]) {
        return None;
    }
    let raw = m.get("rawModelId")?;
    if !model_id(raw) || units(raw)? > 256 {
        return None;
    }
    let mut out = Map::new();
    out.insert("rawModelId".into(), raw.clone());
    if let Some(label) = m.get("label") {
        let trimmed = label.as_text()?.trim_units();
        if trimmed.is_empty() || trimmed.unit_len() > 256 {
            return None;
        }
        out.insert("label".into(), Value::String(trimmed));
    }
    Some(Value::Object(out))
}
fn connection_row(v: &Value) -> Option<Value> {
    let m = record(v)?;
    if !only_keys(
        m,
        &[
            "connectionId",
            "selection",
            "modelOrder",
            "hiddenModelIds",
            "userDeclaredModels",
        ],
    ) {
        return None;
    }
    let connection = m.get("connectionId")?;
    if !connection_instance_id(connection) {
        return None;
    }
    let mut out = Map::new();
    out.insert("connectionId".into(), connection.clone());
    if let Some(selection) = m.get("selection") {
        out.insert("selection".into(), parse_nullable_preference(selection)?);
    }
    for k in ["modelOrder", "hiddenModelIds"] {
        if let Some(v) = m.get(k) {
            if !model_ids(v) {
                return None;
            }
            out.insert(k.into(), v.clone());
        }
    }
    if let Some(v) = m.get("userDeclaredModels") {
        let models = v.as_array()?;
        if models.len() > 256 {
            return None;
        }
        let parsed = models.iter().map(declared_model).collect::<Option<Vec<_>>>()?;
        let mut seen = HashSet::new();
        if !parsed.iter().all(|m| seen.insert(text(&m["rawModelId"]).to_string())) {
            return None;
        }
        out.insert("userDeclaredModels".into(), Value::Array(parsed));
    }
    Some(Value::Object(out))
}

/// `normalizeCodevalancheConnectionModelSettings(value, providerId)`.
pub(crate) fn normalize_connection_model_settings(
    value: Option<&Value>,
    provider_id: Option<&str>,
) -> Result<Value, &'static str> {
    const INVALID: &str = "invalid_connection_model_settings";
    let empty = Value::Array(vec![]);
    let value = value.filter(|v| !v.is_null()).unwrap_or(&empty);
    let rows = value.as_array().ok_or(INVALID)?;
    if rows.len() > 256 {
        return Err(INVALID);
    }
    let parsed = rows
        .iter()
        .map(connection_row)
        .collect::<Option<Vec<_>>>()
        .ok_or(INVALID)?;
    let mut seen = HashSet::new();
    if !parsed
        .iter()
        .all(|r| seen.insert(text(&r["connectionId"]).to_string()))
    {
        return Err(INVALID);
    }
    let mut out = Vec::with_capacity(parsed.len());
    for mut row in parsed {
        if truthy(row.get("selection")) {
            let selection = serialize_preference(&row["selection"])?;
            let choice = &selection["modelChoice"];
            if choice["connectionId"] != row["connectionId"]
                || provider_id.is_some_and(|p| !p.is_empty() && choice["driverId"] != p)
            {
                return Err("connection_model_selection_target_mismatch");
            }
            row.as_object_mut()
                .unwrap()
                .insert("selection".into(), selection);
        }
        out.push(row);
    }
    Ok(Value::Array(out))
}

/// `assertCodevalancheDesktopSettingsModelPreferenceWrite`: fresh-write policy
/// applied to the original PUT body before tolerant upcast can change bytes.
pub(crate) fn assert_settings_preference_write(
    current: &Value,
    incoming: &Value,
) -> Result<(), &'static str> {
    assert_legacy_model_write(incoming.get("defaultModelId"), current.get("defaultModelId"))?;
    assert_preference_write(incoming.get("defaultModelPreference"))?;
    merge_stored_preference(
        current.get("defaultModelId"),
        current.get("defaultModelPreference"),
        incoming.get("defaultModelId"),
        incoming.get("defaultModelPreference"),
    )?;
    for row in incoming["providers"].as_array().into_iter().flatten() {
        let Some(raw_id) = row.get("providerId").and_then(Value::as_str) else {
            continue;
        };
        if !row.is_object() {
            continue;
        }
        let id = crate::normalize::canonical(raw_id).unwrap_or(raw_id);
        let previous = current["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|p| p["providerId"] == id);
        assert_legacy_model_write(
            row.get("pinnedModelId"),
            previous.and_then(|p| p.get("pinnedModelId")),
        )?;
        assert_preference_write(row.get("pinnedModelPreference"))?;
        merge_stored_preference(
            previous.and_then(|p| p.get("pinnedModelId")),
            previous.and_then(|p| p.get("pinnedModelPreference")),
            row.get("pinnedModelId"),
            row.get("pinnedModelPreference"),
        )?;
    }
    Ok(())
}

/// `isValidCodevalancheConnectionModelSettings` for each PUT provider row,
/// plus the object-row requirement of `executeCodevalancheDesktopSettingsPut`.
pub(crate) fn valid_put_provider_rows(body: &Value) -> bool {
    body["providers"].as_array().is_some_and(|rows| {
        rows.iter().all(|p| {
            p.is_object()
                && p.get("connectionModelSettings").is_none_or(|v| {
                    normalize_connection_model_settings(Some(v), p["providerId"].as_str()).is_ok()
                })
        })
    })
}

#[cfg(test)]
mod registry_ids {
    /// The lists this file declared by hand until 1.1.36.
    const DRIVER_IDS_1_1_36: [&str; 19] = [
        "openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai", "zai-plan", "moonshot", "meta", "creator-local",
        "lmstudio", "openai-compatible-local", "openai-compatible-cloud", "acp", "opencode", "pi", "muse",
    ];
    const HARNESS_IDS_1_1_36: [&str; 10] = ["claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode", "grok", "acp", "opencode", "pi", "muse"];

    #[test]
    fn the_registry_accepts_the_same_driver_and_harness_ids() {
        for id in DRIVER_IDS_1_1_36.iter().chain(HARNESS_IDS_1_1_36.iter()).chain(["", "Codex", " codex", "claude", "kimi"].iter()) {
            assert_eq!(super::is_driver_id(id), DRIVER_IDS_1_1_36.contains(id), "driver {id:?}");
            assert_eq!(super::is_harness_id(id), HARNESS_IDS_1_1_36.contains(id), "harness {id:?}");
        }
    }
}
