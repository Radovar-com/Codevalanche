//! The complete models GET domain. Networking and credentials stay at the
//! governed outbound boundary; a closed discovery plan returns only HTTP facts.
use crate::studio_app_ui_state::js_json::{self, JsString, JsValue as J, JsValueGuard};
use serde_json::{json, Value};

#[derive(Clone, Debug)]
struct Row {
    id: JsString,
    label: JsString,
    provider: String,
    tier: String,
    default: bool,
}

pub fn handle(input: &Value) -> Value {
    let mut diagnostics = Vec::new();
    let mut result = execute(input, &mut diagnostics);
    if !diagnostics.is_empty() {
        result["diagnostics"] = json!(diagnostics);
    }
    result
}

fn execute(input: &Value, diagnostics: &mut Vec<Value>) -> Value {
    let policy = &input["policy"];
    let default = match default_selection(input) {
        Ok(default) => default,
        Err(frame) => return frame,
    };
    let default = credential_safe(default, input);
    let fallback: Vec<Row> = policy["catalogue"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            Some(Row {
                id: utf16(row["id"].as_str()?),
                label: utf16(row["label"].as_str()?),
                provider: row["provider"].as_str()?.into(),
                tier: row["tier"].as_str()?.into(),
                default: utf16(row["id"].as_str()?) == default,
            })
        })
        .filter(|row| admitted(&row.provider, input))
        .collect();
    if input["credentials"]["gemini"]["rawTruthy"] != true {
        diagnostics.push(json!({ "level": "warn", "message": "No Gemini credential found; returning credential-filtered fallback models." }));
        return response(
            "fallback",
            Some("missing_api_key"),
            &default,
            &fallback,
            None,
        );
    }
    let Some(discovery) = input.get("discovery") else {
        diagnostics
            .push(json!({ "level": "info", "message": "Querying Gemini for available models." }));
        return json!({ "kind": "discovery", "operation": "gemini-model-discovery" });
    };
    if discovery["kind"] != "http" || discovery["ok"] != true {
        failure_diagnostic(
            diagnostics,
            if discovery["kind"] == "http" {
                json!({ "kind": "http_status", "status": discovery["status"] })
            } else {
                json!({ "kind": "transport" })
            },
        );
        return response(
            "fallback",
            Some("live_discovery_failed"),
            &default,
            &fallback,
            None,
        );
    }
    let Some(text) = discovery["bodyText"].as_str() else {
        failure_diagnostic(diagnostics, json!({ "kind": "json_parse" }));
        return response(
            "fallback",
            Some("live_discovery_failed"),
            &default,
            &fallback,
            None,
        );
    };
    let Ok(parsed) = js_json::parse(text) else {
        failure_diagnostic(diagnostics, json!({ "kind": "json_parse" }));
        return response(
            "fallback",
            Some("live_discovery_failed"),
            &default,
            &fallback,
            None,
        );
    };
    let parsed = JsValueGuard::new(parsed);
    // Property access on JSON null throws in the original discovery try block;
    // other primitives simply have no `models` property.
    if matches!(*parsed, J::Null) {
        failure_diagnostic(diagnostics, json!({ "kind": "null_models" }));
        return response(
            "fallback",
            Some("live_discovery_failed"),
            &default,
            &fallback,
            None,
        );
    }
    let list = match parsed.get("models") {
        Some(J::Array(values)) => values.as_slice(),
        _ => &[],
    };
    let mut raw = Vec::new();
    let mut curated = Vec::new();
    if list.is_empty() {
        diagnostics.push(json!({ "level": "warn", "message": "Live discovery returned no models; serving curated fallback." }));
    }
    for model in list {
        if matches!(model, J::Null) {
            failure_diagnostic(diagnostics, json!({ "kind": "null_name" }));
            return response(
                "fallback",
                Some("live_discovery_failed"),
                &default,
                &fallback,
                None,
            );
        }
        let id = match model.get("name") {
            Some(J::String(name)) => replace_first(name, &utf16("models/"), &[]),
            _ => vec![],
        };
        if !id.is_empty() {
            raw.push(id.clone());
        }
        let qualified = [utf16("gemini:"), id.clone()].concat();
        let normalized = normalize(&qualified);
        if !contains_string(&policy["allowedIds"], &normalized) {
            continue;
        }
        if !matches!(model.get("supportedGenerationMethods"), Some(J::Array(methods)) if methods.iter().any(|method| matches!(method, J::String(value) if value == &utf16("generateContent"))))
        {
            continue;
        }
        if excluded(&id) {
            continue;
        }
        let normalized = normalize(&id);
        if !contains_string(&policy["geminiIds"], &normalized) {
            continue;
        }
        let label = match model.get("displayName") {
            Some(J::String(label)) if !trim(label).is_empty() => label.clone(),
            _ => title(&id),
        };
        let tier = if has(&id, "preview") {
            "preview"
        } else if has(&id, "ultra") || has(&id, "thinking") {
            "advanced"
        } else if has(&id, "flash") {
            "fast"
        } else if has(&id, "pro") {
            "quality"
        } else {
            "stable"
        };
        curated.push(Row {
            default: normalized == default,
            id: normalized,
            label,
            provider: "gemini".into(),
            tier: tier.into(),
        });
    }
    if !list.is_empty() {
        diagnostics.push(json!({ "level": "info", "message": "Found raw Gemini models.", "rawModelCount": list.len() }));
    }
    sort(&mut curated);
    curated.truncate(5);
    if curated.is_empty() {
        if !list.is_empty() {
            diagnostics.push(json!({ "level": "warn", "message": "Live discovery returned only excluded models; serving curated fallback." }));
        }
        return response(
            "fallback",
            Some("empty_live_discovery"),
            &default,
            &fallback,
            Some(raw),
        );
    }
    let mut combined = Vec::new();
    for row in curated
        .iter()
        .chain(fallback.iter().filter(|row| {
            row.provider == "openai" && contains_string(&policy["openaiIds"], &row.id)
        }))
        .chain(fallback.iter().filter(|row| {
            row.id == utf16("auto") || contains_string(&policy["allowedIds"], &row.id)
        }))
    {
        if !combined.iter().any(|previous: &Row| previous.id == row.id) {
            combined.push(row.clone());
        }
    }
    sort(&mut combined);
    combined.retain(|row| {
        (row.id == utf16("auto") || contains_string(&policy["allowedIds"], &row.id))
            && admitted(&row.provider, input)
    });
    response("mixed", None, &default, &combined, Some(raw))
}

fn failure_diagnostic(diagnostics: &mut Vec<Value>, error: Value) {
    diagnostics.push(json!({ "level": "error", "message": "Failed to list models from Gemini.", "error": error }));
}

fn admitted(provider: &str, input: &Value) -> bool {
    !matches!(provider, "gemini" | "openai" | "deepseek")
        || input["credentials"][provider]["nonWhitespace"] == true
}

fn default_selection(input: &Value) -> Result<JsString, Value> {
    if lower(&trim(&read_units(&input["routingModeUnits"]))) != utf16("manual") {
        return Ok(utf16("auto"));
    }
    for item in input["configuredDefaults"].as_array().into_iter().flatten() {
        let configured = trim(&read_units(&item["units"]));
        if configured.is_empty() {
            continue;
        }
        let normalized = normalize(&configured);
        if normalized == utf16("auto") {
            return Ok(utf16(
                input["policy"]["defaultModelId"].as_str().unwrap_or(""),
            ));
        }
        let driver = normalized
            .iter()
            .position(|unit| *unit == b':' as u16)
            .filter(|index| *index > 0)
            .map(|index| normalized[..index].to_vec());
        let valid = driver.as_ref().is_some_and(|prefix| {
            contains_string(&input["policy"]["driverIds"], prefix)
                || input["policy"]["aliases"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|entry| {
                        entry["kind"] == "model-prefix"
                            && entry["alias"]
                                .as_str()
                                .is_some_and(|alias| utf16(alias) == lower(prefix))
                    })
        });
        if valid {
            return Ok(normalized);
        }
        return Err(
            json!({ "kind": "configured_default_error", "configuredValueUnits": configured,
            "normalizedModelIdUnits": normalized, "sourceEnvKey": item["key"] }),
        );
    }
    Ok(utf16(
        input["policy"]["defaultModelId"].as_str().unwrap_or(""),
    ))
}

fn credential_safe(default: JsString, input: &Value) -> JsString {
    let Some(index) = default.iter().position(|unit| *unit == b':' as u16) else {
        return default;
    };
    let prefix = lower(&trim(&default[..index]));
    for provider in ["gemini", "openai", "deepseek"] {
        if prefix == utf16(provider) && !admitted(provider, input) {
            return utf16("auto");
        }
    }
    default
}

fn normalize(value: &[u16]) -> JsString {
    let trimmed = trim(value);
    let lowered = lower(&trimmed);
    if lowered == utf16("auto") {
        return lowered;
    }
    if let Some(index) = trimmed.iter().position(|unit| *unit == b':' as u16) {
        return [
            lower(&trim(&trimmed[..index])),
            utf16(":"),
            trim(&trimmed[index + 1..]),
        ]
        .concat();
    }
    let provider = if starts(&lowered, "glm-") {
        Some("zai")
    } else if ["gpt-", "chatgpt-", "o1", "o3", "o4"]
        .iter()
        .any(|prefix| starts(&lowered, prefix))
    {
        Some("openai")
    } else if starts(&lowered, "claude-") {
        Some("anthropic")
    } else if starts(&lowered, "gemini-") {
        Some("gemini")
    } else {
        None
    };
    match provider {
        Some(provider) => [utf16(provider), utf16(":"), lowered].concat(),
        None => lowered,
    }
}

fn excluded(id: &[u16]) -> bool {
    let suffix = id.rsplit(|unit| *unit == b'-' as u16).next().unwrap_or(&[]);
    (suffix.len() >= 3
        && suffix
            .iter()
            .all(|unit| (b'0' as u16..=b'9' as u16).contains(unit)))
        || [
            "gemini-1.0",
            "-vision",
            "-experimental",
            "-exp",
            "-image",
            "-live",
            "customtools",
        ]
        .iter()
        .any(|token| has(id, token))
}

fn title(id: &[u16]) -> JsString {
    id.split(|unit| *unit == b'-' as u16)
        .filter(|part| !part.is_empty())
        .map(|part| {
            let first = part[0];
            let mut result = if let Some(character) = char::from_u32(first as u32) {
                character
                    .to_uppercase()
                    .collect::<String>()
                    .encode_utf16()
                    .collect::<Vec<_>>()
            } else {
                vec![first]
            };
            result.extend_from_slice(&part[1..]);
            result
        })
        .collect::<Vec<_>>()
        .join(&[b' ' as u16][..])
}

fn sort(rows: &mut [Row]) {
    fn rank(tier: &str) -> u8 {
        match tier {
            "advanced" => 1,
            "quality" => 2,
            "fast" => 3,
            "preview" => 4,
            "stable" => 5,
            _ => 10,
        }
    }
    fn version(id: &[u16]) -> f64 {
        let marker = utf16("gemini-");
        let Some(index) = id.windows(marker.len()).position(|part| part == marker) else {
            return 0.0;
        };
        let suffix = &id[index + marker.len()..];
        let digits = suffix
            .iter()
            .take_while(|unit| (b'0' as u16..=b'9' as u16).contains(unit))
            .count();
        if digits == 0 {
            return 0.0;
        }
        let mut end = digits;
        if suffix.get(end) == Some(&(b'.' as u16)) {
            let decimals = suffix[end + 1..]
                .iter()
                .take_while(|unit| (b'0' as u16..=b'9' as u16).contains(unit))
                .count();
            if decimals > 0 {
                end += 1 + decimals;
            }
        }
        String::from_utf16_lossy(&suffix[..end])
            .parse()
            .unwrap_or(0.0)
    }
    rows.sort_by(|left, right| {
        right
            .default
            .cmp(&left.default)
            .then_with(|| {
                version(&right.id)
                    .partial_cmp(&version(&left.id))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| rank(&left.tier).cmp(&rank(&right.tier)))
    });
    // The original comparator returns -1 even when BOTH rows are default.
    // This reverses equal default entries before duplicate precedence is read.
    let defaults = rows.iter().take_while(|row| row.default).count();
    rows[..defaults].reverse();
}

fn response(
    source: &str,
    reason: Option<&str>,
    default: &[u16],
    rows: &[Row],
    raw: Option<Vec<JsString>>,
) -> Value {
    let mut entries = vec![
        (utf16("source"), J::String(utf16(source))),
        (utf16("degraded"), J::Bool(source != "live")),
        (
            utf16("fallbackReason"),
            reason
                .map(|reason| J::String(utf16(reason)))
                .unwrap_or(J::Null),
        ),
        (utf16("defaultModelId"), J::String(default.to_vec())),
        (
            utf16("models"),
            J::Array(
                rows.iter()
                    .map(|row| {
                        J::Object(vec![
                            (utf16("id"), J::String(row.id.clone())),
                            (utf16("label"), J::String(row.label.clone())),
                            (utf16("provider"), J::String(utf16(&row.provider))),
                            (utf16("tier"), J::String(utf16(&row.tier))),
                            (utf16("isDefault"), J::Bool(row.default)),
                        ])
                    })
                    .collect(),
            ),
        ),
    ];
    if let Some(raw) = raw {
        entries.push((utf16("rawCount"), J::Number(raw.len() as f64)));
        entries.push((
            utf16("rawModels"),
            J::Array(raw.into_iter().map(J::String).collect()),
        ));
    }
    json!({ "kind": "response", "status": 200, "bodyJson": js_json::stringify(&J::Object(entries), false) })
}

fn utf16(value: &str) -> JsString {
    value.encode_utf16().collect()
}
fn read_units(value: &Value) -> JsString {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|unit| unit.as_u64().and_then(|unit| u16::try_from(unit).ok()))
        .collect()
}
fn contains_string(values: &Value, expected: &[u16]) -> bool {
    values
        .as_array()
        .into_iter()
        .flatten()
        .any(|value| value.as_str().is_some_and(|value| utf16(value) == expected))
}
fn starts(value: &[u16], prefix: &str) -> bool {
    value.starts_with(&utf16(prefix))
}
fn has(value: &[u16], needle: &str) -> bool {
    let needle = utf16(needle);
    value.windows(needle.len()).any(|part| part == needle)
}
fn replace_first(value: &[u16], needle: &[u16], replacement: &[u16]) -> JsString {
    match value.windows(needle.len()).position(|part| part == needle) {
        Some(index) => [&value[..index], replacement, &value[index + needle.len()..]].concat(),
        None => value.to_vec(),
    }
}
fn trim(value: &[u16]) -> JsString {
    fn space(unit: u16) -> bool {
        matches!(unit, 0x9..=0xd | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
    }
    let start = value
        .iter()
        .position(|unit| !space(*unit))
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|unit| !space(*unit))
        .map(|index| index + 1)
        .unwrap_or(start);
    value[start..end].to_vec()
}
fn lower(value: &[u16]) -> JsString {
    let mut output = Vec::new();
    let mut valid = String::new();
    for character in char::decode_utf16(value.iter().copied()) {
        match character {
            Ok(character) => valid.push(character),
            Err(error) => {
                output.extend(valid.to_lowercase().encode_utf16());
                valid.clear();
                output.push(error.unpaired_surrogate());
            }
        }
    }
    output.extend(valid.to_lowercase().encode_utf16());
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ecmascript_trim_and_opaque_qualified_suffix() {
        assert_eq!(
            normalize(&utf16("\u{feff}OPENAI:Case:Sensitive\u{feff}")),
            utf16("openai:Case:Sensitive")
        );
        assert_eq!(
            normalize(&utf16("\u{85}openai:Case")),
            utf16("\u{85}openai:Case")
        );
        assert_eq!(normalize(&utf16("GPT-5.5")), utf16("openai:gpt-5.5"));
    }
    #[test]
    fn utf16_lowercase_keeps_unpaired_units_and_contextual_sigma() {
        assert_eq!(
            lower(&[b'A' as u16, 0xd800, b'B' as u16]),
            vec![b'a' as u16, 0xd800, b'b' as u16]
        );
        assert_eq!(lower(&utf16("ΟΣ")), utf16("ος"));
    }
    #[test]
    fn raw_name_replaces_only_the_first_occurrence_anywhere() {
        assert_eq!(
            replace_first(&utf16("gemini-models/3.5-flash"), &utf16("models/"), &[]),
            utf16("gemini-3.5-flash")
        );
    }
}
