//! Native interpretation of the complete captured historical reader schemas.
//! Schema data is generated at development time; product execution never loads Node.
use crate::{ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
use std::sync::OnceLock;
#[path = "studio_history_schema.rs"]
mod compiled;

pub const ISSUE_INVALID_TYPE: &str = "invalid_type";
pub const ISSUE_TOO_SMALL: &str = "too_small";
pub const ISSUE_TOO_BIG: &str = "too_big";

fn schemas() -> &'static Value {
    static S: OnceLock<Value> = OnceLock::new();
    S.get_or_init(|| serde_json::from_str(compiled::SCHEMAS).expect("captured reader schema"))
}
fn tool_available(value: &Value) -> bool {
    schemas()["tools"]["properties"]["entries"]["items"]["properties"]["toolName"]["enum"]
        .as_array()
        .is_some_and(|a| a.contains(value))
}
fn legacy(mut raw: Value, kind: &str) -> Value {
    if !raw.is_object() {
        return raw;
    }
    if kind == "tools" {
        if let Some(entries) = raw.get_mut("entries").and_then(Value::as_array_mut) {
            entries.retain(|e| e.is_object() && tool_available(&e["toolName"]));
        }
    }
    if kind == "loops" {
        if let Some(runs) = raw.get_mut("runs").and_then(Value::as_array_mut) {
            for run in runs {
                if !run.is_object() {
                    continue;
                }
                if run["plan"]["intent"].is_object()
                    && run["plan"]["intent"]["mode"] == "repair_quality"
                {
                    run["plan"]["intent"]["mode"] = json!("quality_follow_up");
                }
                if let Some(steps) = run.get_mut("steps").and_then(Value::as_array_mut) {
                    steps.retain(|s| {
                        !s.is_object()
                            || !s["toolName"].is_string()
                            || tool_available(&s["toolName"])
                    });
                }
                if let Some(readiness) = run.get_mut("readiness").and_then(Value::as_object_mut) {
                    for key in ["readyForDeveloperReview", "readyForZipHandoff"] {
                        if !readiness.get(key).is_some_and(Value::is_boolean) {
                            readiness.insert(key.into(), json!(false));
                        }
                    }
                }
            }
        }
    }
    raw
}
pub fn normalize(kind: &str, raw: &Value) -> ProjectsResult<Value> {
    let schema = schemas()
        .get(kind)
        .ok_or_else(|| ProjectsError::new(500, "", "Unknown Studio history schema."))?;
    let raw = legacy(raw.clone(), kind);
    parse_schema(schema, &raw)
}
/// Shared by domain readers with captured complete schemas. Domain-specific
/// input preprocessing remains at the respective reader boundary.
pub fn parse_schema(schema: &Value, raw: &Value) -> ProjectsResult<Value> {
    let mut issues = Vec::new();
    let value = validate(schema, Some(raw), &[], &mut issues);
    if issues.is_empty() {
        Ok(value.unwrap_or(Value::Null))
    } else {
        Err(
            ProjectsError::new(500, "", serde_json::to_string_pretty(&issues)?)
                .with_details(json!({"issues":issues})),
        )
    }
}
fn child(path: &[Value], key: Value) -> Vec<Value> {
    let mut p = path.to_vec();
    p.push(key);
    p
}
fn invalid_type(expected: &str, value: Option<&Value>, path: &[Value]) -> Value {
    let received = crate::files::validation::type_name(value);
    json!({"expected":expected,"code":ISSUE_INVALID_TYPE,"path":path,"message":format!("Invalid input: expected {expected}, received {received}")})
}
fn options_issue(options: &[Value], path: &[Value]) -> Value {
    let message = if options.len() == 1 {
        format!(
            "Invalid input: expected {}",
            serde_json::to_string(&options[0]).unwrap()
        )
    } else {
        format!(
            "Invalid option: expected one of {}",
            options
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("|")
        )
    };
    json!({"code":"invalid_value","values":options,"path":path,"message":message})
}
fn bound_issue(
    origin: &str,
    minimum: bool,
    bound: &Value,
    inclusive: bool,
    path: &[Value],
) -> Value {
    let comparison = match (minimum, inclusive) {
        (true, true) => ">=",
        (true, false) => ">",
        (false, true) => "<=",
        (false, false) => "<",
    };
    let unit = if origin == "string" {
        " characters"
    } else if origin == "array" {
        " items"
    } else {
        ""
    };
    let message = if origin == "string" || origin == "array" {
        format!(
            "Too {}: expected {origin} to have {comparison}{bound}{unit}",
            if minimum { "small" } else { "big" }
        )
    } else {
        format!(
            "Too {}: expected {origin} to be {comparison}{bound}",
            if minimum { "small" } else { "big" }
        )
    };
    let mut issue = json!({"origin":origin,"code":if minimum{ISSUE_TOO_SMALL}else{ISSUE_TOO_BIG}});
    issue[if minimum { "minimum" } else { "maximum" }] = bound.clone();
    issue["inclusive"] = json!(inclusive);
    issue["path"] = json!(path);
    issue["message"] = json!(message);
    issue
}
fn regex_matches(pattern: &str, value: &str) -> bool {
    let pattern = pattern
        .replace(r"\d", "[0-9]")
        .replace(r"\w", "[A-Za-z0-9_]");
    static COMPILED: OnceLock<std::sync::Mutex<std::collections::BTreeMap<String, regex::Regex>>> =
        OnceLock::new();
    let mut cache = COMPILED
        .get_or_init(|| std::sync::Mutex::new(std::collections::BTreeMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache
        .entry(pattern.clone())
        .or_insert_with(|| regex::Regex::new(&pattern).expect("captured supported Zod regex"))
        .is_match(value)
}
fn validate(
    schema: &Value,
    input: Option<&Value>,
    path: &[Value],
    issues: &mut Vec<Value>,
) -> Option<Value> {
    let default = schema.get("default");
    let input = if input.is_none() { default } else { input };
    // Zod emits unconstrained nullable primitives as type:["string","null"],
    // while constrained nullable values use anyOf. Lower both forms through
    // the same scalar validator; an unknown type must never accept everything.
    if let Some(types) = schema["type"].as_array() {
        let matches = |kind: &str| match kind {
            "null" => input == Some(&Value::Null),
            "string" => input.is_some_and(Value::is_string),
            "number" | "integer" => input.is_some_and(Value::is_number),
            "boolean" => input.is_some_and(Value::is_boolean),
            "array" => input.is_some_and(Value::is_array),
            "object" => input.is_some_and(Value::is_object),
            _ => false,
        };
        let selected = types
            .iter()
            .filter_map(Value::as_str)
            .find(|kind| matches(kind))
            .or_else(|| {
                types
                    .iter()
                    .filter_map(Value::as_str)
                    .find(|kind| *kind != "null")
            })
            .unwrap_or("null");
        let mut scalar = schema.clone();
        scalar["type"] = json!(selected);
        scalar.as_object_mut().unwrap().remove("x-nullable");
        return validate(&scalar, input, path, issues);
    }
    if schema["x-nullable"] == true {
        if input == Some(&Value::Null) {
            return Some(Value::Null);
        }
        let inner = schema["anyOf"]
            .as_array()
            .and_then(|a| a.iter().find(|s| s["type"] != "null"))?;
        return validate(inner, input, path, issues);
    }
    if let Some(options) = schema.get("enum").and_then(Value::as_array) {
        if !input.is_some_and(|v| options.contains(v)) {
            issues.push(options_issue(options, path));
            return None;
        }
    }
    if let Some(literal) = schema.get("const") {
        if input != Some(literal) {
            issues.push(options_issue(std::slice::from_ref(literal), path));
            return None;
        }
    }
    if let Some(branches) = schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
    {
        if let Some(discriminator) = schema["x-discriminator"].as_str() {
            if !input.is_some_and(Value::is_object) {
                issues.push(invalid_type("object", input, path));
                return None;
            }
            let value = &input.unwrap()[discriminator];
            if let Some(branch) = branches.iter().find(|s| {
                s["properties"][discriminator].get("const") == Some(value)
                    || s["properties"][discriminator]["enum"]
                        .as_array()
                        .is_some_and(|a| a.contains(value))
            }) {
                return validate(branch, input, path, issues);
            }
            let options = branches
                .iter()
                .flat_map(|s| {
                    s["properties"][discriminator]
                        .get("const")
                        .map(|v| vec![v.clone()])
                        .unwrap_or_else(|| {
                            s["properties"][discriminator]["enum"]
                                .as_array()
                                .cloned()
                                .unwrap_or_default()
                        })
                })
                .collect::<Vec<_>>();
            issues.push(json!({"code":"invalid_union","errors":[],"note":"No matching discriminator","discriminator":discriminator,"options":options,"path":child(path,json!(discriminator)),"message":format!("Invalid discriminator value. Expected {}",options.iter().map(|v|format!("'{}'",v.as_str().unwrap_or(""))).collect::<Vec<_>>().join(" | "))}));
            return None;
        }
        let mut errors = Vec::new();
        for branch in branches {
            let mut branch_errors = Vec::new();
            let value = validate(branch, input, &[], &mut branch_errors);
            if branch_errors.is_empty() {
                return value;
            }
            errors.push(branch_errors);
        }
        let dirty = errors
            .iter()
            .filter(|e| {
                e.iter().any(|i| {
                    ![ISSUE_INVALID_TYPE, "invalid_value", "invalid_union"]
                        .contains(&i["code"].as_str().unwrap_or(""))
                })
            })
            .collect::<Vec<_>>();
        if dirty.len() == 1 {
            for issue in dirty[0] {
                let mut issue = issue.clone();
                let mut p = path.to_vec();
                p.extend(issue["path"].as_array().cloned().unwrap_or_default());
                issue["path"] = json!(p);
                issues.push(issue);
            }
            return None;
        }
        issues.push(
            json!({"code":"invalid_union","errors":errors,"path":path,"message":"Invalid input"}),
        );
        return None;
    }
    let kind = schema["type"].as_str().unwrap_or("");
    let matches = match kind {
        "object" => input.is_some_and(Value::is_object),
        "array" => input.is_some_and(Value::is_array),
        "string" => input.is_some_and(Value::is_string),
        "boolean" => input.is_some_and(Value::is_boolean),
        "number" | "integer" => input.is_some_and(Value::is_number),
        "null" => input == Some(&Value::Null),
        _ => true,
    };
    if !matches {
        issues.push(invalid_type(
            if kind == "integer" { "number" } else { kind },
            input,
            path,
        ));
        return None;
    }
    let value = input.cloned().unwrap_or(Value::Null);
    match kind {
        "object" => {
            let object = value.as_object().unwrap();
            let mut output = Map::new();
            let properties = schema["properties"].as_object();
            let required = schema["required"].as_array().cloned().unwrap_or_default();
            if let Some(properties) = properties {
                for (key, property) in properties {
                    let input = object.get(key);
                    if input.is_some()
                        || property.get("default").is_some()
                        || required.contains(&json!(key))
                    {
                        if let Some(v) = validate(property, input, &child(path, json!(key)), issues)
                        {
                            output.insert(key.clone(), v);
                        }
                    }
                }
            }
            let extra = object
                .keys()
                .filter(|k| properties.is_none_or(|p| !p.contains_key(*k)))
                .cloned()
                .collect::<Vec<_>>();
            if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
                if !extra.is_empty() {
                    issues.push(json!({"code":"unrecognized_keys","keys":extra,"path":path,"message":format!("Unrecognized key{}: {}",if extra.len()==1{""}else{"s"},extra.iter().map(|k|serde_json::to_string(k).unwrap()).collect::<Vec<_>>().join(", "))}));
                }
            } else if let Some(additional) = schema.get("additionalProperties") {
                for key in extra {
                    let v = &object[&key];
                    if additional.is_object() {
                        if let Some(v) =
                            validate(additional, Some(v), &child(path, json!(key)), issues)
                        {
                            output.insert(key, v);
                        }
                    } else {
                        output.insert(key, v.clone());
                    }
                }
            }
            Some(Value::Object(output))
        }
        "array" => {
            let array = value.as_array().unwrap();
            let mut output = Vec::new();
            for (index, value) in array.iter().enumerate() {
                output.push(
                    validate(
                        &schema["items"],
                        Some(value),
                        &child(path, json!(index)),
                        issues,
                    )
                    .unwrap_or(Value::Null),
                );
            }
            for (key, min) in [("minItems", true), ("maxItems", false)] {
                if let Some(bound) = schema.get(key) {
                    if bound.as_u64().is_some_and(|b| {
                        if min {
                            array.len() < (b as usize)
                        } else {
                            array.len() > (b as usize)
                        }
                    }) {
                        issues.push(bound_issue("array", min, bound, true, path));
                    }
                }
            }
            Some(json!(output))
        }
        "string" => {
            let text = value.as_str().unwrap();
            // The retained installed Zod's min/max string checks count Unicode
            // code points (as JSON Schema does), not JavaScript UTF-16 units.
            let length = text.chars().count();
            for (key, min) in [("minLength", true), ("maxLength", false)] {
                if let Some(bound) = schema.get(key) {
                    if bound.as_u64().is_some_and(|b| {
                        if min {
                            length < (b as usize)
                        } else {
                            length > (b as usize)
                        }
                    }) {
                        issues.push(bound_issue("string", min, bound, true, path));
                    }
                }
            }
            let format = schema["format"].as_str().unwrap_or("");
            if let Some(pattern) = schema["pattern"].as_str() {
                if !regex_matches(pattern, text) {
                    let format = if format == "date-time" {
                        "datetime"
                    } else {
                        "regex"
                    };
                    issues.push(json!({"origin":"string","code":"invalid_format","format":format,"pattern":format!("/{pattern}/"),"path":path,"message":if format=="datetime"{"Invalid ISO datetime".to_owned()}else{format!("Invalid string: must match pattern /{pattern}/")}}));
                }
            }
            if format == "uri" && url::Url::parse(text).is_err() {
                issues.push(json!({"code":"invalid_format","format":"url","path":path,"message":"Invalid URL"}));
            }
            let refinement = schema["x-native-refinement"].as_str().unwrap_or("");
            let valid = match refinement {
                "canonical-iso" => {
                    chrono::DateTime::parse_from_rfc3339(text)
                        .ok()
                        .is_some_and(|t| {
                            t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true) == text
                        })
                }
                "loopback-origin" => url::Url::parse(text).ok().is_some_and(|url| {
                    url.scheme() == "http"
                        && url.origin().ascii_serialization() == text
                        && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
                }),
                _ => true,
            };
            if !valid {
                issues.push(json!({"code":"custom","path":path,"message":"Invalid input"}));
            }
            Some(value)
        }
        "integer" | "number" => {
            let n = value.as_f64().unwrap();
            if kind == "integer" && n.fract() != 0.0 {
                issues.push(json!({"expected":"int","format":"safeint","code":ISSUE_INVALID_TYPE,"path":path,"message":"Invalid input: expected int, received number"}));
                return None;
            }
            let unsafe_integer = kind == "integer" && n.abs() > 9007199254740991.0;
            if unsafe_integer {
                let minimum = n < 0.0;
                let bound = if minimum {
                    -9007199254740991_i64
                } else {
                    9007199254740991_i64
                };
                let mut issue = json!({"code":if minimum{ISSUE_TOO_SMALL}else{ISSUE_TOO_BIG}});
                issue[if minimum { "minimum" } else { "maximum" }] = json!(bound);
                issue["note"] = json!("Integers must be within the safe integer range.");
                issue["origin"] = json!("int");
                issue["inclusive"] = json!(true);
                issue["path"] = json!(path);
                issue["message"] = json!(format!(
                    "Too {}: expected int to be {}{bound}",
                    if minimum { "small" } else { "big" },
                    if minimum { ">=" } else { "<=" }
                ));
                issues.push(issue);
            }
            for (key, min, inclusive) in [
                ("minimum", true, true),
                ("maximum", false, true),
                ("exclusiveMinimum", true, false),
                ("exclusiveMaximum", false, false),
            ] {
                if let Some(bound) = schema.get(key) {
                    let b = bound.as_f64().unwrap();
                    if kind == "integer" && b.abs() == 9007199254740991.0 {
                        continue;
                    }
                    if if min {
                        if inclusive {
                            n < b
                        } else {
                            n <= b
                        }
                    } else if inclusive {
                        n > b
                    } else {
                        n >= b
                    } {
                        issues.push(bound_issue("number", min, bound, inclusive, path));
                    }
                }
            }
            if kind == "integer" && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
                Some(json!(n as i64))
            } else {
                Some(value)
            }
        }
        _ => Some(value),
    }
}
