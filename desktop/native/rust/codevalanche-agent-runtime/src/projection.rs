//! JSON field-presence and bounded-output semantics shared by the retained kernel.
use serde_json::{json, Value};
pub(crate) fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
pub(crate) fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
pub(crate) fn object(v: &Value) -> Value {
    if v.is_object() {
        v.clone()
    } else {
        json!({})
    }
}
pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        _ => true,
    }
}
pub(crate) fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        _ => codevalanche_projects::fs::json_stringify(v, false),
    }
}
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
pub(crate) fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
pub(crate) fn copy(to: &mut Value, from: &Value, keys: &[&str]) {
    for key in keys {
        if let Some(v) = from.get(key) {
            to[*key] = v.clone();
        } else {
            to.as_object_mut().unwrap().shift_remove(*key);
        }
    }
}
pub(crate) fn replace_last(list: &mut Value, key: &str, value: Value) {
    let list = list.as_array_mut().unwrap();
    list.retain(|x| x.get(key) != value.get(key));
    list.push(value);
}
pub(crate) fn upsert_tool(list: &mut Value, mut next: Value, assigned: &[&str]) {
    let list = list.as_array_mut().unwrap();
    if let Some(old) = list
        .iter_mut()
        .find(|x| x.get("toolCallId") == next.get("toolCallId"))
    {
        // `next.input ?? old.input` retains the existing owned input in place.
        // A streamed chunk must never deep-copy that historical payload.
        if next["input"].is_null() {
            next.as_object_mut().unwrap().shift_remove("input");
        }
        for key in assigned {
            if *key != "input" && next.get(key).is_none() {
                old.as_object_mut().unwrap().shift_remove(*key);
            }
        }
        for (k, v) in std::mem::take(next.as_object_mut().unwrap()) {
            old[&k] = v;
        }
    } else {
        list.push(next);
    }
}
pub(crate) fn reduce_budget(state: &Value, p: &Value) -> Value {
    let exhausted = p["severity"] == "blocked"
        || p["limit"].as_f64().is_some_and(|limit| {
            p["current"]
                .as_f64()
                .is_some_and(|current| current >= limit)
        });
    let mut entry = object(p);
    entry["exhausted"] = json!(exhausted);
    let mut entries = state["entries"].clone();
    replace_last(&mut entries, "budgetId", entry);
    let reasons: Vec<Value> = array(&entries)
        .iter()
        .filter(|e| e["exhausted"] == true)
        .map(|e| {
            if truthy(&e["message"]) {
                e["message"].clone()
            } else {
                json!(format!(
                    "{} budget {} exhausted",
                    e.get("metric").map(js_string).unwrap_or("undefined".into()),
                    e.get("budgetId")
                        .map(js_string)
                        .unwrap_or("undefined".into())
                ))
            }
        })
        .collect();
    json!({"entries":entries,"exhausted":!reasons.is_empty(),"blockingReasons":reasons})
}
