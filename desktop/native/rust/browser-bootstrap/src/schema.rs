//! Static wire schemas exported from the conserved Zod contracts. Evaluation,
//! defaults and unknown-key removal happen here in Rust over disk records.
//! The schema descriptions are static contract data; they execute without a
//! JavaScript runtime.
use crate::{Result, s};
use serde_json::{Map, Value};
use std::sync::OnceLock;
static SCHEMAS: OnceLock<Value> = OnceLock::new();
pub(crate) fn parse(name: &str, v: &Value) -> Result<Value> {
    let schemas = SCHEMAS.get_or_init(|| {
        serde_json::from_str(include_str!("schemas.json")).expect("bundled schema")
    });
    apply(&schemas[name], Some(v))?.ok_or("schema output absent".into())
}
fn apply(schema: &Value, value: Option<&Value>) -> Result<Option<Value>> {
    let Some(value) = value.or_else(|| schema.get("default")) else {
        return Ok(None);
    };
    if let Some(types) = schema["type"].as_array() {
        for kind in types {
            let mut alternative = schema.clone();
            alternative["type"] = kind.clone();
            if let Ok(parsed) = apply(&alternative, Some(value)) {
                return Ok(parsed);
            }
        }
        return Err("Invalid nullable value".into());
    }
    if let Some(options) = schema["anyOf"].as_array() {
        for option in options {
            if let Ok(result) = apply(option, Some(value)) {
                return Ok(result);
            }
        }
        return Err("No schema union matched".into());
    }
    if let Some(constant) = schema.get("const")
        && value != constant
    {
        return Err("Invalid literal".into());
    }
    if let Some(options) = schema["enum"].as_array()
        && !options.contains(value)
    {
        return Err("Invalid enum".into());
    }
    let out = match s(&schema["type"]) {
        "object" => {
            let object = value.as_object().ok_or("Expected object")?;
            let props = schema["properties"].as_object();
            let mut out = Map::new();
            if let Some(props) = props {
                for (key, sub) in props {
                    match apply(sub, object.get(key)) {
                        Ok(Some(v)) => {
                            out.insert(key.clone(), v);
                        }
                        Ok(None) => {
                            if schema["required"]
                                .as_array()
                                .is_some_and(|r| r.iter().any(|v| s(v) == key))
                            {
                                return Err(format!("Missing required {key}"));
                            }
                        }
                        Err(e) => {
                            if [
                                "statusLabel",
                                "steerSegments",
                                "steerSegmentLead",
                                "promptOrigin",
                                "queueRowId",
                                "status",
                            ]
                            .contains(&key.as_str())
                                && !schema["required"]
                                    .as_array()
                                    .is_some_and(|r| r.iter().any(|v| s(v) == key))
                            {
                                continue;
                            }
                            return Err(format!("{key}: {e}"));
                        }
                    }
                }
            }
            if schema
                .get("additionalProperties")
                .is_some_and(Value::is_object)
            {
                for (key, v) in object {
                    if !out.contains_key(key) {
                        out.insert(
                            key.clone(),
                            apply(&schema["additionalProperties"], Some(v))?.unwrap_or(Value::Null),
                        );
                    }
                }
            } else if schema["additionalProperties"] == false
                && object
                    .keys()
                    .any(|k| !props.is_some_and(|p| p.contains_key(k)))
            {
                return Err("Unknown strict object field".into());
            }
            Value::Object(out)
        }
        "array" => {
            let input = value.as_array().ok_or("Expected array")?;
            bound(input.len() as f64, schema, "minItems", "maxItems")?;
            let mut output = vec![];
            for item in input {
                output.push(apply(&schema["items"], Some(item))?.unwrap_or(Value::Null))
            }
            Value::Array(output)
        }
        "string" => {
            let text = value.as_str().ok_or("Expected string")?;
            bound(
                text.encode_utf16().count() as f64,
                schema,
                "minLength",
                "maxLength",
            )?;
            if let Some(pattern) = schema["pattern"].as_str()
                && !regex::Regex::new(pattern)
                    .map_err(|e| e.to_string())?
                    .is_match(text)
            {
                return Err("Pattern mismatch".into());
            }
            value.clone()
        }
        "number" | "integer" => {
            let n = value.as_f64().ok_or("Expected number")?;
            if s(&schema["type"]) == "integer" && n.fract() != 0.0 {
                return Err("Expected integer".into());
            }
            bound(n, schema, "minimum", "maximum")?;
            value.clone()
        }
        "boolean" => {
            if !value.is_boolean() {
                return Err("Expected boolean".into());
            }
            value.clone()
        }
        "null" => {
            if !value.is_null() {
                return Err("Expected null".into());
            }
            Value::Null
        }
        _ => value.clone(),
    };
    Ok(Some(out))
}
fn bound(n: f64, schema: &Value, min: &str, max: &str) -> Result<()> {
    if schema[min].as_f64().is_some_and(|v| n < v) || schema[max].as_f64().is_some_and(|v| n > v) {
        Err("Value outside schema bounds".into())
    } else {
        Ok(())
    }
}
