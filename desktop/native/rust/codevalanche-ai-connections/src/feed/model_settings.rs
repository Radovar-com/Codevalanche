//! `lib/desktop/settings/connectionModelSettings.ts` as the inventory reads it:
//! per-connection presentation (order, hidden ids, a saved selection) and the
//! models a person declared. `normalizeCodevalancheConnectionModelSettings`
//! parses strictly and throws on anything else, which ends the whole feed with
//! `invalid_snapshot`; here that is `Err(())`.
use super::jw::{obj, s};
use super::tables::{is_driver_id, is_harness_id};
use crate::configured::{ojson::J, schema};
use crate::trim_ecma;
use serde_json::{Map, Value};
use std::collections::HashSet;

pub struct Declared {
    pub raw_model_id: String,
    pub label: Option<String>,
}
pub struct Row {
    pub connection_id: String,
    /// `None` when the key is absent; `Some(J::Null)` for an explicit null.
    pub selection: Option<J>,
    pub order: Option<Vec<String>>,
    pub hidden: Option<Vec<String>>,
    pub declared: Option<Vec<Declared>>,
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}
fn between(value: &Value, min: usize, max: usize) -> Option<&str> {
    value.as_str().filter(|t| (min..=max).contains(&units(t)))
}
fn only(map: &Map<String, Value>, allowed: &[&str]) -> bool {
    map.keys().all(|k| allowed.contains(&&**k))
}
fn model_id(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let n = units(text);
    (n >= 1 && n <= 1024 && text == trim_ecma(text) && !text.contains(['\0', '\r', '\n'])).then_some(text)
}
fn model_ids(value: &Value) -> Option<Vec<String>> {
    let items = value.as_array()?;
    let mut seen = HashSet::new();
    if items.len() > 256 {
        return None;
    }
    items.iter().map(|v| model_id(v).filter(|t| seen.insert(*t)).map(str::to_owned)).collect()
}

/// `decodeCodevalancheAgentDefaultChoice`.
fn decode_agent_default(value: &Value) -> Option<J> {
    let map = value.as_object()?;
    if map.get("kind").and_then(Value::as_str) != Some("agent_default")
        || !only(map, &["kind", "connectionId", "driverId", "harnessId", "harnessConnectionId", "nativeDefaultRef", "configurationRevision", "options"])
    {
        return None;
    }
    fn reference(v: Option<&Value>) -> Option<&str> {
        v.and_then(Value::as_str).filter(|t| !t.is_empty() && units(t) <= 128 && *t == trim_ecma(t))
    }
    let connection = reference(map.get("connectionId"))?;
    let driver = map.get("driverId").and_then(Value::as_str).filter(|d| is_driver_id(d))?;
    let harness = map.get("harnessId").and_then(Value::as_str).filter(|h| is_harness_id(h))?;
    if map.get("nativeDefaultRef").is_some() && reference(map.get("nativeDefaultRef")).is_none() {
        return None;
    }
    if let Some(v) = map.get("configurationRevision") {
        let n = v.as_f64()?;
        if !(n.fract() == 0.0 && n > 0.0 && n <= 9007199254740991.0) {
            return None;
        }
    }
    if let Some(v) = map.get("harnessConnectionId") {
        if v.as_str() != Some(connection) {
            return None;
        }
    }
    let mut out = vec![("kind", s("agent_default")), ("connectionId", s(connection)), ("driverId", s(driver)), ("harnessId", s(harness))];
    if let Some(options) = map.get("options") {
        let options = options.as_object()?;
        out.push(("options", J::Obj(options.iter().filter(|(k, _)| &***k != "__proto__").map(|(k, v)| (k.to_string(), super::jw::from_value(v))).collect())));
    }
    Some(obj(out))
}

/// `CodevalancheModelChoiceSchema` (exact, strict).
fn parse_exact(value: &Value) -> Option<J> {
    let map = value.as_object()?;
    if !only(map, &["connectionId", "driverId", "modelId", "harnessId", "harnessConnectionId", "options"]) {
        return None;
    }
    let connection = between(map.get("connectionId")?, 1, 128)?;
    let driver = map.get("driverId")?.as_str().filter(|d| is_driver_id(d))?;
    let model = between(map.get("modelId")?, 1, 256)?;
    let mut out = vec![("connectionId", s(connection)), ("driverId", s(driver)), ("modelId", s(model))];
    if let Some(v) = map.get("harnessId") {
        out.push(("harnessId", s(v.as_str().filter(|h| is_harness_id(h))?)));
    }
    if let Some(v) = map.get("harnessConnectionId") {
        out.push(("harnessConnectionId", s(between(v, 1, 128)?)));
    }
    if let Some(v) = map.get("options") {
        if !v.is_object() {
            return None;
        }
        out.push(("options", super::jw::from_value(v)));
    }
    Some(obj(out))
}

/// `CodevalancheModelPreferenceSchema` followed by `serializeCodevalancheRunModelChoice`.
fn serialize_preference(value: &Value) -> Result<J, ()> {
    let map = value.as_object().filter(|m| only(m, &["modelChoice", "reasoningEffort"])).ok_or(())?;
    let raw = map.get("modelChoice").ok_or(())?;
    let choice = decode_agent_default(raw).or_else(|| parse_exact(raw)).ok_or(())?;
    let effort = match map.get("reasoningEffort").ok_or(())? {
        Value::Null => J::Null,
        v => {
            let trimmed = trim_ecma(v.as_str().ok_or(())?);
            if trimmed.is_empty() || units(trimmed) > 64 {
                return Err(());
            }
            s(trimmed)
        }
    };
    let driver = choice.get("driverId").and_then(J::as_str).unwrap_or("");
    if choice.get("kind").is_some() {
        let harness = choice.get("harnessId").and_then(J::as_str).unwrap_or("");
        let door = matches!((driver, harness), ("anthropic-cli", "claude-code") | ("codex", "codex") | ("gemini", "gemini-cli") | ("acp", "acp") | ("opencode", "opencode") | ("pi", "pi") | ("muse", "muse"));
        if !door {
            return Err(());
        }
    } else {
        let model = choice.get("modelId").and_then(J::as_str).unwrap_or("");
        if super::tables::is_harness_default_model_id(model) {
            return Err(());
        }
        let auto = matches!(trim_ecma(model).to_lowercase().as_str(), "auto" | "codevalanche-auto");
        let gemini_auto = model == "auto" && driver == "gemini" && choice.get("harnessId").and_then(J::as_str) == Some("gemini-cli");
        if auto && !gemini_auto {
            return Err(());
        }
    }
    Ok(obj(vec![("modelChoice", choice), ("reasoningEffort", effort)]))
}

fn declared_model(value: &Value) -> Option<Declared> {
    let map = value.as_object().filter(|m| only(m, &["rawModelId", "label"]))?;
    let raw = model_id(map.get("rawModelId")?).filter(|t| units(t) <= 256)?;
    let label = match map.get("label") {
        None => None,
        Some(v) => {
            let trimmed = trim_ecma(v.as_str()?);
            if trimmed.is_empty() || units(trimmed) > 256 {
                return None;
            }
            Some(trimmed.to_owned())
        }
    };
    Some(Declared { raw_model_id: raw.to_owned(), label })
}

fn row(value: &Value, provider: Option<&str>) -> Result<Row, ()> {
    let map = value.as_object().filter(|m| only(m, &["connectionId", "selection", "modelOrder", "hiddenModelIds", "userDeclaredModels"])).ok_or(())?;
    let connection_id = map.get("connectionId").and_then(Value::as_str).filter(|id| schema::instance_id_str(id)).ok_or(())?.to_owned();
    let selection = match map.get("selection") {
        None => None,
        Some(Value::Null) => Some(J::Null),
        Some(v) => {
            let parsed = serialize_preference(v)?;
            let choice = parsed.get("modelChoice");
            let id = choice.and_then(|c| c.get("connectionId")).and_then(J::as_str);
            let driver = choice.and_then(|c| c.get("driverId")).and_then(J::as_str);
            if id != Some(connection_id.as_str()) || provider.is_some_and(|p| !p.is_empty() && driver != Some(p)) {
                return Err(());
            }
            Some(parsed)
        }
    };
    let list = |key: &str| map.get(key).map(|v| model_ids(v).ok_or(())).transpose();
    let declared = match map.get("userDeclaredModels") {
        None => None,
        Some(v) => {
            let items = v.as_array().filter(|a| a.len() <= 256).ok_or(())?;
            let parsed: Vec<Declared> = items.iter().map(declared_model).collect::<Option<_>>().ok_or(())?;
            let mut seen = HashSet::new();
            if !parsed.iter().all(|m| seen.insert(m.raw_model_id.clone())) {
                return Err(());
            }
            Some(parsed)
        }
    };
    Ok(Row { connection_id, selection, order: list("modelOrder")?, hidden: list("hiddenModelIds")?, declared })
}

/// `normalizeCodevalancheConnectionModelSettings(value, providerId)`.
pub fn normalize(value: Option<&Value>, provider: Option<&str>) -> Result<Vec<Row>, ()> {
    let Some(value) = value.filter(|v| !v.is_null()) else { return Ok(Vec::new()) };
    let items = value.as_array().filter(|a| a.len() <= 256).ok_or(())?;
    let rows: Vec<Row> = items.iter().map(|v| row(v, provider)).collect::<Result<_, _>>()?;
    let mut seen = HashSet::new();
    if !rows.iter().all(|r| seen.insert(r.connection_id.clone())) {
        return Err(());
    }
    Ok(rows)
}
