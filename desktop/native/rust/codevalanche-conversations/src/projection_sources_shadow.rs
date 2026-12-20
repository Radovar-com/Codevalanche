//! A validation view, never a wire representation. Raw strings are restored by
//! structural position after the captured schema has applied defaults/stripping.
use crate::{imports::raw::Json, projection::raw_value, Result};
use codevalanche_conversation_import::JsString;
use serde_json::Value;
use std::collections::BTreeSet;

fn keys(raw: &indexmap::IndexMap<JsString, Json>) -> Vec<(String, &JsString)> {
    let mut used = raw
        .keys()
        .filter_map(|key| String::from_utf16(key.units()).ok())
        .collect::<BTreeSet<_>>();
    let mut next = 0;
    raw.keys()
        .map(|key| {
            let name = String::from_utf16(key.units()).unwrap_or_else(|_| loop {
                let name = format!("\0legacy-key-{}", next);
                next += 1;
                if used.insert(name.clone()) {
                    break name;
                }
            });
            (name, key)
        })
        .collect()
}
pub(crate) fn view(raw: &Json) -> Value {
    match raw {
        Json::Null => Value::Null,
        Json::Bool(v) => Value::Bool(*v),
        Json::Number(_) => serde_json::from_str(&raw.stringify(false)).expect("JSON scalar"),
        Json::String(v) => Value::String(String::from_utf16_lossy(v.units())),
        Json::Array(v) => Value::Array(v.iter().map(view).collect()),
        Json::Object(v) => Value::Object(
            keys(v)
                .into_iter()
                .map(|(name, key)| (name, view(&v[key])))
                .collect(),
        ),
    }
}
fn restore(normal: &Value, raw: Option<&Json>, key: &str) -> Json {
    match normal {
        Value::String(text) => match raw {
            Some(Json::String(original)) if String::from_utf16_lossy(original.units()) == *text => {
                Json::String(original.clone())
            }
            _ => Json::String(text.as_str().into()),
        },
        Value::Object(object) => {
            let originals = raw.and_then(Json::object).map(keys).unwrap_or_default();
            Json::Object(
                object
                    .iter()
                    .map(|(name, value)| {
                        let original = originals
                            .iter()
                            .find(|(shadow, _)| shadow == name)
                            .map(|(_, key)| *key);
                        let child = original.and_then(|key| raw.map(|raw| raw.get_js(key)));
                        (
                            original.cloned().unwrap_or_else(|| name.as_str().into()),
                            restore(value, child, name),
                        )
                    })
                    .collect(),
            )
        }
        Value::Array(array) => {
            let originals = raw.map(Json::array).unwrap_or_default();
            let mut cursor = 0;
            Json::Array(
                array
                    .iter()
                    .enumerate()
                    .map(|(index, value)| {
                        // The captured legacy loop preprocessor removes obsolete
                        // string tool names. Align the surviving steps by their actual
                        // validated tool name so a removed row cannot donate its text.
                        let original = if key == "steps" && originals.len() != array.len() {
                            let found = (cursor..originals.len()).find(|&i| {
                                originals[i].get("toolName").text().as_deref()
                                    == value.get("toolName").and_then(Value::as_str)
                            });
                            found.map(|i| {
                                cursor = i + 1;
                                &originals[i]
                            })
                        } else {
                            originals.get(index)
                        };
                        restore(value, original, "")
                    })
                    .collect(),
            )
        }
        _ => raw_value(normal),
    }
}
pub(crate) fn normalize(kind: &str, raw: &Json) -> Result<Json> {
    let normalized = codevalanche_projects::studio::history::normalize(kind, &view(raw))?;
    Ok(restore(&normalized, Some(raw), ""))
}
