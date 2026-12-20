use super::*;
const UNSUPPORTED: &[&str] = &[
    "$schema",
    "allOf",
    "contains",
    "default",
    "dependentRequired",
    "dependentSchemas",
    "examples",
    "exclusiveMaximum",
    "exclusiveMinimum",
    "if",
    "maxLength",
    "minLength",
    "multipleOf",
    "not",
    "pattern",
    "patternProperties",
    "propertyNames",
    "readOnly",
    "then",
    "title",
    "unevaluatedProperties",
    "uniqueItems",
    "writeOnly",
];
fn kind(value: &Value) -> &'static str {
    match value {
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
        _ => "string",
    }
}
pub fn normalize_response_schema(value: &Value) -> Value {
    if let Some(values) = value.as_array() {
        return values
            .iter()
            .map(normalize_response_schema)
            .collect::<Vec<_>>()
            .into();
    }
    let Some(map) = value.as_object() else {
        return value.clone();
    };
    let mut out = serde_json::Map::new();
    for (k, v) in map {
        if UNSUPPORTED.contains(&k.as_str()) || k == "const" {
            continue;
        }
        if k == "type" {
            if let Some(t) = v.as_str() {
                if t == "null" {
                    out.insert("nullable".into(), true.into());
                } else {
                    out.insert("type".into(), v.clone());
                }
            } else if let Some(a) = v.as_array() {
                if a.iter().any(|v| v == "null") {
                    out.insert("nullable".into(), true.into());
                }
                if let Some(t) = a.iter().find(|v| v.is_string() && *v != "null") {
                    out.insert("type".into(), t.clone());
                }
            }
        } else if k == "properties" && v.is_object() {
            out.insert(
                k.clone(),
                Value::Object(
                    v.as_object()
                        .unwrap()
                        .iter()
                        .map(|(k, v)| (k.clone(), normalize_response_schema(v)))
                        .collect(),
                ),
            );
        } else {
            out.insert(k.clone(), normalize_response_schema(v));
        }
    }
    if let Some(v) = map.get("const") {
        out.insert("type".into(), kind(v).into());
        out.insert("enum".into(), json!([v]));
    }
    if !out.contains_key("type") {
        if out.get("anyOf").is_some_and(Value::is_array)
            || out.get("oneOf").is_some_and(Value::is_array)
        {
            return Value::Object(out);
        }
        let t = if out.get("properties").is_some_and(Value::is_object) {
            "object"
        } else if out.get("items").is_some_and(|v| !v.is_null() && v != false) {
            "array"
        } else if let Some(a) = out.get("enum").and_then(Value::as_array) {
            if a.iter().all(Value::is_number) {
                "number"
            } else if a.iter().all(Value::is_boolean) {
                "boolean"
            } else {
                "string"
            }
        } else {
            "object"
        };
        out.insert("type".into(), t.into());
    }
    Value::Object(out)
}
