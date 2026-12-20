use crate::json::JsonValue as Value;
use crate::lossless_json as json;
use crate::normalize::{INVALID_JSON, canonical};

pub(crate) fn parse_document(raw: &str) -> Result<Value, String> {
    Value::parse(raw.strip_prefix('\u{feff}').unwrap_or(raw))
        .map_err(|_| INVALID_JSON.into())
}

fn object_value<'a>(object: &'a crate::json::JsonMap, key: &crate::Utf16Text) -> Option<&'a Value> {
    object.iter().find(|(name, _)| *name == key).map(|(_, value)| value)
}

fn provider_id(row: &Value) -> Option<&str> {
    let id = row["providerId"].as_str()?.trim();
    Some(canonical(id).unwrap_or(id))
}

fn patch_providers(document: &Value, before: &[Value], requested: &[Value], validated: &[Value]) -> Value {
    let mut rows = document.as_array().cloned().unwrap_or_default();
    let empty_row = json!({});
    for next in requested {
        let Some(id) = provider_id(next) else { continue };
        let old = before.iter().find(|row| provider_id(row) == Some(id));
        let approved = validated.iter().find(|row| provider_id(row) == Some(id));
        if Some(next) == old || approved == old {
            continue;
        }
        let Some(approved) = approved else { continue };
        // Settings gives a stored canonical row priority over a legacy alias.
        let index = rows
            .iter()
            .position(|row| row["providerId"].as_str() == Some(id))
            .or_else(|| rows.iter().position(|row| provider_id(row) == Some(id)));
        if let Some(index) = index {
            rows[index] = patch_document(&rows[index], old.unwrap_or(&empty_row), next, approved);
        } else {
            rows.push(approved.clone());
        }
    }
    Value::Array(rows)
}

/// Overlay only requested, validated changes on the original representation.
/// The projection omits private or future fields and supplies defaults, neither
/// of which is a reason to rewrite values that the caller did not change.
pub(super) fn patch_document(document: &Value, before: &Value, requested: &Value, validated: &Value) -> Value {
    let (Some(before), Some(requested), Some(validated)) = (
        before.as_object(), requested.as_object(), validated.as_object(),
    ) else {
        return validated.clone();
    };
    let mut output = document.as_object().cloned().unwrap_or_default();
    let keys = before.iter().map(|(key, _)| key).chain(
        requested.iter().map(|(key, _)| key).filter(|key| object_value(before, key).is_none()),
    );
    for key in keys {
        let previous = object_value(before, key);
        let input = object_value(requested, key);
        let approved = object_value(validated, key);
        if input == previous || approved == previous {
            continue;
        }
        let raw = object_value(&output, key).unwrap_or(&Value::Null);
        if key.utf8() == "providers"
            && let (Some(old), Some(next), Some(valid)) = (
                previous.and_then(Value::as_array),
                input.and_then(Value::as_array),
                approved.and_then(Value::as_array),
            )
        {
            let patch = patch_providers(raw, old, next, valid);
            output.insert(key.clone(), patch);
            continue;
        }
        match (approved, previous, input) {
            (Some(value), Some(old), Some(next)) if old.is_object() && next.is_object() => {
                let patch = patch_document(raw, old, next, value);
                output.insert(key.clone(), patch);
            }
            (Some(value), _, _) => {
                output.insert(key.clone(), value.clone());
            }
            (None, _, _) => {
                output.shift_remove(key.clone());
            }
        }
    }
    Value::Object(output)
}
