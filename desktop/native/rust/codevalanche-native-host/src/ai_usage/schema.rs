//! Data-driven equivalent of the ledger's strict Zod schemas.
use super::js_values;
use crate::studio_app_ui_state::js_json::{self, JsValue as J};
use regex::Regex;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::OnceLock;
thread_local! {static KEY_ORDER: RefCell<BTreeMap<Vec<String>,Vec<String>>> = RefCell::new(BTreeMap::new());}

fn descriptor() -> &'static Value {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    SCHEMA.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../../lib/ai-usage/astra126-ledger-schema.generated.json"
        ))
        .expect("generated schema")
    })
}
fn alternatives<'a>(schema: &'a Value, kind: &str, out: &mut Vec<&'a Value>) {
    match schema["type"].as_str().unwrap_or("") {
        "pipe" => alternatives(&schema["output"], kind, out),
        "optional" | "nullable" => alternatives(&schema["inner"], kind, out),
        "union" => {
            for item in schema["options"].as_array().unwrap() {
                alternatives(item, kind, out)
            }
        }
        name if name == kind => out.push(schema),
        _ => (),
    }
}
fn convert_known(value: &J, schemas: &[&Value], path: &[String]) -> Value {
    match value {
        J::Object(fields) => {
            KEY_ORDER.with(|orders| {
                orders.borrow_mut().insert(
                    path.to_vec(),
                    fields
                        .iter()
                        .map(|(key, _)| js_values::encode(key))
                        .collect(),
                );
            });
            let mut objects = vec![];
            for schema in schemas {
                alternatives(schema, "object", &mut objects)
            }
            let mut output = serde_json::Map::new();
            for (key, child) in fields {
                let key = js_values::encode(key);
                let mut choices = vec![];
                for object in &objects {
                    for field in object["fields"].as_array().unwrap() {
                        if field[0].as_str() == Some(&key) {
                            choices.push(&field[1]);
                        }
                    }
                }
                let converted = if choices.is_empty() {
                    match child {
                        J::Object(_) => json!({}),
                        J::Array(_) => json!([]),
                        _ => js_values::from_js(child),
                    }
                } else {
                    {
                        let mut child_path = path.to_vec();
                        child_path.push(key.clone());
                        convert_known(child, &choices, &child_path)
                    }
                };
                output.insert(key, converted);
            }
            Value::Object(output)
        }
        J::Array(items) => {
            let mut arrays = vec![];
            for schema in schemas {
                alternatives(schema, "array", &mut arrays)
            }
            let elements: Vec<_> = arrays.iter().map(|schema| &schema["element"]).collect();
            if elements.is_empty() {
                json!([])
            } else {
                Value::Array(
                    items
                        .iter()
                        .enumerate()
                        .map(|(index, item)| {
                            let mut child_path = path.to_vec();
                            child_path.push(index.to_string());
                            convert_known(item, &elements, &child_path)
                        })
                        .collect(),
                )
            }
        }
        _ => js_values::from_js(value),
    }
}
pub fn convert(value: &J) -> Value {
    KEY_ORDER.with(|orders| orders.borrow_mut().clear());
    convert_known(value, &[descriptor()], &[])
}

fn string(s: &str) -> J {
    J::String(js_values::units(s))
}
fn from_value(v: &Value) -> J {
    js_values::to_js(v)
}
fn object(entries: Vec<(&str, J)>) -> J {
    J::Object(
        entries
            .into_iter()
            .map(|(k, v)| (js_json::utf16(k), v))
            .collect(),
    )
}
fn issue(fields: Vec<(&str, Value)>, path: &[Value], message: &str) -> J {
    let mut entries: Vec<(&str, J)> = fields
        .into_iter()
        .map(|(k, v)| (k, from_value(&v)))
        .collect();
    entries.push(("path", from_value(&json!(path))));
    entries.push(("message", string(message)));
    object(entries)
}
fn custom(path: &[Value], message: &str) -> J {
    object(vec![
        ("code", string("custom")),
        ("message", string(message)),
        ("path", from_value(&json!(path))),
    ])
}
fn type_name(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::String(s))
            if js_values::infinity(&Value::String(s.clone())) == Some(f64::INFINITY) =>
        {
            "Infinity"
        }
        Some(Value::String(s))
            if js_values::infinity(&Value::String(s.clone())) == Some(f64::NEG_INFINITY) =>
        {
            "-Infinity"
        }
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
        Some(Value::Number(_)) => "number",
    }
}
fn invalid(expected: &str, v: Option<&Value>, path: &[Value]) -> J {
    issue(
        vec![
            ("expected", json!(expected)),
            ("code", json!("invalid_type")),
        ],
        path,
        &format!(
            "Invalid input: expected {expected}, received {}",
            type_name(v)
        ),
    )
}
fn named(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or("").to_owned()
}
fn renamed(s: &str) -> String {
    match s {
        "creator_agent_loop_plan" => "codevalanche_agent_loop_plan",
        "creator_agent_loop_evaluate" => "codevalanche_agent_loop_evaluate",
        "creator_agent_loop_write" => "codevalanche_agent_loop_write",
        "creator_external_agent" => "codevalanche_external_agent",
        "creator_desktop_text_chat" => "codevalanche_desktop_text_chat",
        "creator_assistant" => "codevalanche_assistant",
        "codevalanche-local" => "creator-local",
        _ => s,
    }
    .to_owned()
    .replace(
        "creator-provider-session-",
        "codevalanche-provider-session-",
    )
    .replace(
        "creator-provider-execution-",
        "codevalanche-provider-execution-",
    )
    .replace(
        "creator-effective-treatment/",
        "codevalanche-effective-treatment/",
    )
    .replace(
        "creator-run-usage-seal-intent/",
        "codevalanche-run-usage-seal-intent/",
    )
    .replace(
        "creator-ai-usage-request-scope/",
        "codevalanche-ai-usage-request-scope/",
    )
}

struct Checked {
    value: Option<Value>,
    issues: Vec<J>,
    aborted: bool,
}
impl Checked {
    fn ok(value: Option<Value>) -> Self {
        Self {
            value,
            issues: vec![],
            aborted: false,
        }
    }
    fn fail(issue: J) -> Self {
        Self {
            value: None,
            issues: vec![issue],
            aborted: true,
        }
    }
}
fn parse(schema: &Value, input: Option<&Value>, path: &[Value]) -> Checked {
    let kind = schema["type"].as_str().unwrap_or("");
    if kind == "optional" && input.is_none() {
        return Checked::ok(None);
    }
    if kind == "nullable" && input == Some(&Value::Null) {
        return Checked::ok(Some(Value::Null));
    }
    if kind == "optional" || kind == "nullable" {
        return parse(&schema["inner"], input, path);
    }
    if kind == "pipe" {
        let first = parse(&schema["input"], input, path);
        if !first.issues.is_empty() {
            return first;
        }
        return parse(&schema["output"], first.value.as_ref(), path);
    }
    if kind == "transform" {
        let mut value = input.cloned().unwrap_or(Value::Null);
        match schema["rule"].as_str().unwrap_or("") {
            "rename" => {
                if let Some(s) = value.as_str() {
                    value = json!(renamed(s))
                }
            }
            "modelId" => {
                if let Some(s) = value.as_str() {
                    value = json!(
                        s.strip_prefix("codevalanche-local:")
                            .map(|rest| format!("creator-local:{rest}"))
                            .unwrap_or_else(|| s.to_owned())
                    )
                }
            }
            "stripRetiredCost" => {
                if let Some(o) = value.as_object_mut() {
                    for key in [
                        "estimatedCostMicrosUsd",
                        "dollarCostBasis",
                        "pricingSnapshot",
                    ] {
                        o.remove(key);
                    }
                    if let Some(Value::Object(m)) = o.get_mut("metadata") {
                        m.remove("providerNotionalCostClaim");
                        m.remove("reservedCostMicrosUsd");
                    } else {
                        o.remove("metadata");
                    }
                }
            }
            _ => (),
        };
        return Checked::ok(Some(value));
    }
    if kind == "union" {
        let mut results = vec![];
        for option in schema["options"].as_array().unwrap() {
            let result = parse(option, input, path);
            if result.issues.is_empty() {
                return result;
            }
            results.push(result)
        }
        let dirty: Vec<usize> = results
            .iter()
            .enumerate()
            .filter(|(_, r)| !r.aborted)
            .map(|(i, _)| i)
            .collect();
        if dirty.len() == 1 {
            return results.remove(dirty[0]);
        }
        let errors = J::Array(results.into_iter().map(|r| J::Array(r.issues)).collect());
        return Checked::fail(object(vec![
            ("code", string("invalid_union")),
            ("errors", errors),
            ("path", from_value(&json!(path))),
            ("message", string("Invalid input")),
        ]));
    }
    let mut result = Checked::ok(input.cloned());
    match kind {
        "object" => {
            let Some(input) = input.and_then(Value::as_object) else {
                return Checked::fail(invalid("object", input, path));
            };
            let fields = schema["fields"].as_array().unwrap();
            let mut output = serde_json::Map::new();
            for field in fields {
                let key = field[0].as_str().unwrap();
                let mut next = path.to_vec();
                next.push(json!(key));
                let r = parse(&field[1], input.get(key), &next);
                if let Some(v) = r.value {
                    output.insert(key.to_owned(), v);
                }
                result.issues.extend(r.issues);
                result.aborted |= r.aborted;
            }
            let mut keys: Vec<_> = input
                .keys()
                .filter(|key| !fields.iter().any(|f| f[0].as_str() == Some(key)))
                .cloned()
                .collect();
            let object_path: Vec<String> = path
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| v.to_string())
                })
                .collect();
            KEY_ORDER.with(|orders| {
                if let Some(order) = orders.borrow().get(&object_path) {
                    keys.sort_by_key(|key| {
                        order.iter().position(|v| v == key).unwrap_or(usize::MAX)
                    });
                }
            });
            if schema["strict"] == true && !keys.is_empty() {
                let quoted = keys
                    .iter()
                    .map(|k| format!("\"{k}\""))
                    .collect::<Vec<_>>()
                    .join(", ");
                result.issues.push(issue(
                    vec![("code", json!("unrecognized_keys")), ("keys", json!(keys))],
                    path,
                    &format!(
                        "Unrecognized key{}: {quoted}",
                        if keys.len() == 1 { "" } else { "s" }
                    ),
                ));
            }
            result.value = Some(Value::Object(output));
        }
        "array" => {
            let Some(items) = input.and_then(Value::as_array) else {
                return Checked::fail(invalid("array", input, path));
            };
            let mut size = Checked::ok(input.cloned());
            for check in schema["checks"].as_array().unwrap_or(&vec![]) {
                if matches!(check["check"].as_str(), Some("min_length" | "max_length")) {
                    apply_check(check, &mut size, path);
                }
            }
            if !size.issues.is_empty() {
                size.aborted = true;
                return size;
            }
            let mut output = vec![];
            for (i, value) in items.iter().enumerate() {
                let mut next = path.to_vec();
                next.push(json!(i));
                let r = parse(&schema["element"], Some(value), &next);
                output.push(r.value.unwrap_or(Value::Null));
                result.issues.extend(r.issues);
                result.aborted |= r.aborted;
            }
            result.value = Some(json!(output));
        }
        "string" => {
            if !input.is_some_and(|v| v.is_string() && js_values::infinity(v).is_none()) {
                return Checked::fail(invalid("string", input, path));
            }
        }
        "number" => {
            if !input.is_some_and(|v| v.is_number()) {
                return Checked::fail(invalid("number", input, path));
            }
        }
        "boolean" => {
            if !input.is_some_and(Value::is_boolean) {
                return Checked::fail(invalid("boolean", input, path));
            }
        }
        "enum" | "literal" => {
            let values = schema["values"].as_array().unwrap();
            if !input.is_some_and(|v| values.contains(v)) {
                let message = if values.len() == 1 {
                    format!("Invalid input: expected {}", values[0])
                } else {
                    format!(
                        "Invalid option: expected one of {}",
                        values
                            .iter()
                            .map(Value::to_string)
                            .collect::<Vec<_>>()
                            .join("|")
                    )
                };
                return Checked::fail(issue(
                    vec![("code", json!("invalid_value")), ("values", json!(values))],
                    path,
                    &message,
                ));
            }
        }
        _ => (),
    }
    if !result.aborted {
        for check in schema["checks"].as_array().unwrap_or(&vec![]) {
            apply_check(check, &mut result, path);
            if result.aborted {
                break;
            }
        }
    }
    result
}
fn apply_check(check: &Value, result: &mut Checked, path: &[Value]) {
    let mut value = result.value.clone().unwrap_or(Value::Null);
    let kind = check["check"].as_str().unwrap_or("");
    match kind {
        "trim" => {
            if let Some(s) = value.as_str() {
                result.value = Some(json!(
                    s.trim_matches(|c: char| matches!(c as u32, 0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff))
                ))
            }
        }
        "lower" => {
            if let Some(s) = value.as_str() {
                result.value = Some(json!(s.to_lowercase()))
            }
        }
        "number_format" => {
            if let Some(number) = value.as_f64() {
                if number.fract() != 0.0 {
                    result.issues.push(issue(
                        vec![
                            ("expected", json!("int")),
                            ("format", json!("safeint")),
                            ("code", json!("invalid_type")),
                        ],
                        path,
                        "Invalid input: expected int, received number",
                    ));
                    result.aborted = true;
                } else if number.abs() > 9_007_199_254_740_991.0 {
                    let min = number < 0.0;
                    result.issues.push(issue(
                        vec![
                            ("code", json!(if min { "too_small" } else { "too_big" })),
                            (
                                if min { "minimum" } else { "maximum" },
                                json!(if min {
                                    -9_007_199_254_740_991.0
                                } else {
                                    9_007_199_254_740_991.0
                                }),
                            ),
                            (
                                "note",
                                json!("Integers must be within the safe integer range."),
                            ),
                            ("origin", json!("int")),
                            ("inclusive", json!(true)),
                        ],
                        path,
                        if min {
                            "Too small: expected int to be >=-9007199254740991"
                        } else {
                            "Too big: expected int to be <=9007199254740991"
                        },
                    ));
                }
            }
        }
        "min_length" | "max_length" => {
            let len = if let Some(s) = value.as_str() {
                js_values::units(s).len()
            } else {
                value.as_array().map_or(0, Vec::len)
            };
            let min = kind == "min_length";
            let bound = check[if min { "minimum" } else { "maximum" }]
                .as_u64()
                .unwrap_or(0);
            if if min {
                len < (bound as usize)
            } else {
                len > (bound as usize)
            } {
                let origin = if value.is_array() { "array" } else { "string" };
                let unit = if origin == "array" {
                    "items"
                } else {
                    "characters"
                };
                result.issues.push(issue(
                    vec![
                        ("origin", json!(origin)),
                        ("code", json!(if min { "too_small" } else { "too_big" })),
                        (if min { "minimum" } else { "maximum" }, json!(bound)),
                        ("inclusive", json!(true)),
                    ],
                    path,
                    &format!(
                        "Too {}: expected {origin} to have {}{bound} {unit}",
                        if min { "small" } else { "big" },
                        if min { ">=" } else { "<=" }
                    ),
                ));
            }
        }
        "greater_than" | "less_than" => {
            if let Some(number) = value.as_f64() {
                let min = kind == "greater_than";
                let bound = check["value"].as_f64().unwrap_or(0.0);
                let inclusive = check["inclusive"] == true;
                if if min {
                    number < bound || (!inclusive && number == bound)
                } else {
                    number > bound || (!inclusive && number == bound)
                } {
                    let cmp = match (min, inclusive) {
                        (true, true) => ">=",
                        (true, false) => ">",
                        (false, true) => "<=",
                        (false, false) => "<",
                    };
                    result.issues.push(issue(
                        vec![
                            ("origin", json!("number")),
                            ("code", json!(if min { "too_small" } else { "too_big" })),
                            (if min { "minimum" } else { "maximum" }, json!(bound)),
                            ("inclusive", json!(inclusive)),
                        ],
                        path,
                        &format!(
                            "Too {}: expected number to be {cmp}{bound}",
                            if min { "small" } else { "big" }
                        ),
                    ));
                }
            }
        }
        "string_format" => {
            if let Some(s) = value.as_str() {
                let pattern = check["pattern"].as_str().unwrap_or("");
                let valid = Regex::new(&format!("(?-u:{pattern})")).is_ok_and(|r| r.is_match(s));
                if !valid {
                    let format = check["format"].as_str().unwrap_or("");
                    let mut fields = vec![
                        ("origin", json!("string")),
                        ("code", json!("invalid_format")),
                        ("format", json!(format)),
                    ];
                    let message = if format == "regex" {
                        fields.push(("pattern", json!(format!("/{pattern}/"))));
                        format!("Invalid string: must match pattern /{pattern}/")
                    } else {
                        fields.push(("pattern", json!(format!("/{pattern}/"))));
                        "Invalid ISO datetime".to_owned()
                    };
                    result.issues.push(issue(fields, path, &message));
                }
            }
        }
        "custom" => apply_custom(&named(check, "rule"), &mut value, &mut result.issues, path),
        _ => (),
    }
}
fn apply_custom(rule: &str, v: &mut Value, issues: &mut Vec<J>, path: &[Value]) {
    let mut add = |message: &str, extra: &[&str]| {
        let mut p = path.to_vec();
        p.extend(extra.iter().map(|s| json!(s)));
        issues.push(custom(&p, message));
    };
    match rule {
        "skillId" => {
            if v.as_str().is_some_and(|s| s.contains("..")) {
                issues.push(issue(
                    vec![("code", json!("custom"))],
                    path,
                    "Invalid input",
                ))
            }
        }
        "AiUsageEventSchema" | "AiUsageEventWriteSchema" => {
            if v["schemaVersion"] == 1 {
                if !v["context"]["orchestrationLineage"].is_null() {
                    add(
                        "Legacy AI usage events cannot contain orchestration lineage.",
                        &["context", "orchestrationLineage"],
                    )
                }
                if !v["metadata"]["spendReservationId"].is_null() {
                    add(
                        "Legacy AI usage events cannot contain spend reservation accounting metadata.",
                        &["metadata", "spendReservationId"],
                    )
                }
                if !v["metadata"]["providerExecution"].is_null() {
                    add(
                        "Legacy AI usage events cannot contain provider execution telemetry.",
                        &["metadata", "providerExecution"],
                    )
                }
            }
            if v["usageStatus"] == "cache_hit" && v["billableStatus"] != "non_billable_cache" {
                add(
                    "cache_hit usage must be marked non_billable_cache.",
                    &["billableStatus"],
                )
            }
        }
        "AiUsageEventMetadataSchema" => {
            let count = [
                "spendReservationId",
                "physicalAttemptOrdinal",
                "reservedTokenCount",
                "spendAccountingBasis",
            ]
            .iter()
            .filter(|k| v.get(**k).is_some())
            .count();
            if count != 0 && count != 4 {
                add(
                    "Spend reservation metadata must be complete for one physical attempt.",
                    &[],
                )
            }
        }
        "AiUsageCorrectionEventSchema" => {
            if v["schemaVersion"] == 1
                && !v["correctionPatch"]["context"]["orchestrationLineage"].is_null()
            {
                add(
                    "Legacy AI usage corrections cannot contain orchestration lineage.",
                    &["correctionPatch", "context", "orchestrationLineage"],
                )
            }
        }
        "AiProviderSessionStorageTelemetrySchema" => {
            let metrics = [
                "fileCount",
                "totalBytes",
                "maxFileBytes",
                "promptStorageAmplificationMilli",
                "inspectionDurationMs",
            ];
            if v["status"] == "available" {
                if !v["reason"].is_null()
                    || v["fileCount"] != 1
                    || v["totalBytes"].as_f64().unwrap_or(0.0) < 1.0
                    || v["maxFileBytes"] != v["totalBytes"]
                    || v["promptStorageAmplificationMilli"].as_f64().unwrap_or(0.0) < 1.0
                    || v["inspectionDurationMs"].is_null()
                {
                    add("provider_session_storage_available_shape", &[])
                }
            } else {
                if metrics.iter().any(|key| !v[*key].is_null()) {
                    add("provider_session_storage_nonavailable_metrics", &[])
                }
                if (v["status"] == "unavailable") != (!v["reason"].is_null()) {
                    add("provider_session_storage_reason", &[])
                }
            }
        }
        "AiProviderSessionTelemetrySchema" => {
            if v["sessionMode"] != "stateless" && v["sessionAttempted"] != true {
                add("provider_session_attempt_shape", &[])
            }
            if v["storage"]["status"] != "not_applicable"
                && (v["sessionMode"] == "stateless" || v["sessionAttempted"] != true)
            {
                add("provider_session_storage_scope", &[])
            }
        }
        _ => (),
    }
}
fn pretty(v: &J, depth: usize) -> String {
    match v {
        J::Array(items) if !items.is_empty() => format!(
            "[\n{}\n{}]",
            items
                .iter()
                .map(|v| format!("{}{}", "  ".repeat(depth + 1), pretty(v, depth + 1)))
                .collect::<Vec<_>>()
                .join(",\n"),
            "  ".repeat(depth)
        ),
        J::Object(fields) if !fields.is_empty() => format!(
            "{{\n{}\n{}}}",
            fields
                .iter()
                .map(|(k, v)| format!(
                    "{}{}: {}",
                    "  ".repeat(depth + 1),
                    js_json::stringify(&J::String(k.clone()), false),
                    pretty(v, depth + 1)
                ))
                .collect::<Vec<_>>()
                .join(",\n"),
            "  ".repeat(depth)
        ),
        _ => js_json::stringify(v, false),
    }
}
pub fn validate(original: &J) -> Result<Value, String> {
    let v = convert(original);
    let schema = descriptor();
    let result = parse(schema, Some(&v), &[]);
    if result.issues.is_empty() {
        Ok(result.value.unwrap_or(Value::Null))
    } else {
        Err(pretty(&J::Array(result.issues), 0))
    }
}

fn ordered_value(schema: &Value, value: &Value) -> J {
    match schema["type"].as_str().unwrap_or("") {
        "optional" | "nullable" => {
            if value.is_null() {
                J::Null
            } else {
                ordered_value(&schema["inner"], value)
            }
        }
        "pipe" => ordered_value(&schema["output"], value),
        "object" => J::Object(
            schema["fields"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|field| {
                    let key = field[0].as_str().unwrap();
                    value
                        .get(key)
                        .map(|v| (js_json::utf16(key), ordered_value(&field[1], v)))
                })
                .collect(),
        ),
        "array" => J::Array(
            value
                .as_array()
                .into_iter()
                .flatten()
                .map(|v| ordered_value(&schema["element"], v))
                .collect(),
        ),
        _ => js_values::to_js(value),
    }
}
pub fn ordered_event(value: &Value) -> J {
    ordered_value(&descriptor()["options"][0], value)
}
