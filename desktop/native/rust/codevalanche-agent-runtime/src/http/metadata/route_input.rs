//! `parseRouteInput` (lib/codevalanche/session/routeInputSchema.ts) for the
//! flat string schemas the metadata routes declare: the same zod v4 issues
//! (`invalid_type`, `too_small`, `too_big`, `unrecognized_keys`), in schema
//! order, bounded like `boundRouteInputIssues`.
use crate::projection::js_trim;
use serde_json::{json, Value};

/// One `z.string()` field: `.trim()` when `trim`, then `.min(min)` and
/// `.max(max)` in UTF-16 units; `optional` accepts undefined and `nullish`
/// also null.
#[derive(Clone, Copy)]
pub(super) struct StringField {
    pub key: &'static str,
    pub trim: bool,
    pub min: Option<usize>,
    pub max: Option<usize>,
    pub optional: bool,
    pub nullish: bool,
}
impl StringField {
    pub fn required(key: &'static str) -> Self {
        Self {
            key,
            trim: false,
            min: None,
            max: None,
            optional: false,
            nullish: false,
        }
    }
    /// `z.string().trim().min(1).max(max)`.
    pub fn trimmed(key: &'static str, max: usize) -> Self {
        Self {
            trim: true,
            min: Some(1),
            max: Some(max),
            ..Self::required(key)
        }
    }
    pub fn optional(self) -> Self {
        Self {
            optional: true,
            ..self
        }
    }
    pub fn nullish(self) -> Self {
        Self {
            optional: true,
            nullish: true,
            ..self
        }
    }
    pub fn max(self, max: usize) -> Self {
        Self {
            max: Some(max),
            ..self
        }
    }
}
fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}
/// A JavaScript array-index key, which `for...in` visits first, ascending.
fn array_index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(index)
}
/// The parsed (trimmed) values in field order, or the bounded issues.
/// `strict` is `z.object(...).strict()`; otherwise unknown keys are ignored.
pub(super) fn parse_strings(
    value: &Value,
    fields: &[StringField],
    strict: bool,
) -> Result<Vec<Option<String>>, Vec<Value>> {
    let mut parsed = Vec::with_capacity(fields.len());
    let mut issues = Vec::new();
    for field in fields {
        let raw = value.get(field.key);
        let Some(text) = raw.and_then(Value::as_str) else {
            let absent = raw.is_none() && field.optional;
            if absent || (field.nullish && raw.is_some_and(Value::is_null)) {
                parsed.push(None);
            } else {
                issues.push(json!({"code":"invalid_type","path":[field.key],"message":format!("Invalid input: expected string, received {}",received(raw))}));
                parsed.push(None);
            }
            continue;
        };
        let text = if field.trim { js_trim(text) } else { text };
        // zod 4 measures `.min`/`.max` in code points, not UTF-16 units.
        let length = codevalanche_ai_connections::zod_len(text);
        if let Some(min) = field.min.filter(|min| length < *min) {
            issues.push(json!({"code":"too_small","path":[field.key],"message":format!("Too small: expected string to have >={min} characters")}));
        } else if let Some(max) = field.max.filter(|max| length > *max) {
            issues.push(json!({"code":"too_big","path":[field.key],"message":format!("Too big: expected string to have <={max} characters")}));
        }
        parsed.push(Some(text.to_owned()));
    }
    if strict {
        if let Some(object) = value.as_object() {
            let mut unknown: Vec<&String> = object
                .keys()
                .filter(|key| !fields.iter().any(|field| field.key == key.as_str()))
                .collect();
            // `for...in` order: array indices ascending, then insertion order.
            unknown.sort_by_key(|key| array_index(key).map_or((1, 0), |i| (0, i)));
            if !unknown.is_empty() {
                let names: Vec<_> = unknown.iter().map(|key| format!("\"{key}\"")).collect();
                let noun = if names.len() == 1 { "key" } else { "keys" };
                issues.push(json!({"code":"unrecognized_keys","path":[],"message":format!("Unrecognized {noun}: {}",names.join(", "))}));
            }
        }
    }
    if issues.is_empty() {
        return Ok(parsed);
    }
    issues.truncate(20);
    for issue in &mut issues {
        let message = issue["message"].as_str().unwrap_or("");
        let units: Vec<u16> = message.encode_utf16().collect();
        if units.len() > 200 {
            issue["message"] = json!(format!("{}…", String::from_utf16_lossy(&units[..200])));
        }
        if let Some(path) = issue["path"].as_array_mut() {
            for segment in path.iter_mut() {
                let text = segment.as_str().unwrap_or("");
                let units: Vec<u16> = text.encode_utf16().collect();
                if units.len() > 100 {
                    *segment = json!(format!("{}…", String::from_utf16_lossy(&units[..100])));
                }
            }
        }
    }
    Err(issues)
}
/// The refusal body `parseRouteInput` answers: `{ ok:false, error, issues }`.
pub(super) fn refusal(error: &str, issues: Vec<Value>) -> Value {
    json!({"ok":false,"error":error,"issues":issues})
}

#[cfg(test)]
mod zod_lengths {
    /// scripts/fn3/zod-length-oracle.mts `fn3.route-input.max`: `z.string().max(3)`.
    #[test]
    fn string_limits_count_code_points_as_zod_does() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../../../../tests/fixtures/fn3-agent-runtime/zod-length-node.json")).unwrap();
        let case = fixture["cases"].as_array().unwrap().iter().find(|c| c["id"] == "fn3.route-input.max").unwrap();
        for v in case["values"].as_array().unwrap() {
            let text = fixture["units"][v["unit"].as_str().unwrap()].as_str().unwrap().repeat(v["count"].as_u64().unwrap() as usize);
            let field = super::StringField::required("text").max(3);
            let taken = super::parse_strings(&serde_json::json!({ "text": text }), &[field], false).is_ok();
            assert_eq!(taken, v["ok"] == true, "{v}");
        }
    }
    use serde_json::Value;
}
