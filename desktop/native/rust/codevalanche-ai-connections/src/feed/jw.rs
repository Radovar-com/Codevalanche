//! Order-keeping JSON for the configured-connection inventory.
//!
//! The inventory's `generation` hashes `JSON.stringify` of entries built by
//! object literals, so the order JavaScript gave their keys is part of the
//! answer. The shared `Value` keeps keys sorted; these entries are built, read
//! and hashed as [`J`] and only turned into a `Value` at the very end.
use crate::configured::ojson::{self, J};
use serde_json::Value;

pub fn s(value: &str) -> J {
    J::Str(value.to_owned())
}
pub fn n(value: impl Into<f64>) -> J {
    J::Num(value.into())
}
pub fn obj(items: Vec<(&str, J)>) -> J {
    J::Obj(items.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}
pub fn opt_s(value: Option<&str>) -> J {
    value.map_or(J::Null, s)
}

/// `entry[key] = value`: an existing key keeps its position, a new one is appended.
pub fn set(target: &mut J, key: &str, value: J) {
    if let J::Obj(entries) = target {
        match entries.iter_mut().find(|(k, _)| k == key) {
            Some((_, slot)) => *slot = value,
            None => entries.push((key.to_owned(), value)),
        }
    }
}
pub fn get_mut<'a>(target: &'a mut J, key: &str) -> Option<&'a mut J> {
    match target {
        J::Obj(entries) => entries.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v),
        _ => None,
    }
}
pub fn text<'a>(value: &'a J, key: &str) -> Option<&'a str> {
    value.get(key).and_then(J::as_str)
}
pub fn array<'a>(value: &'a J, key: &str) -> &'a [J] {
    match value.get(key) {
        Some(J::Arr(items)) => items,
        _ => &[],
    }
}

fn number(out: &mut String, value: f64) {
    if value.is_finite() && value.fract() == 0.0 && value.abs() < 1e21 {
        out.push_str(&format!("{}", value as i128));
    } else if value.is_finite() {
        out.push_str(&format!("{value}"));
    } else {
        out.push_str("null");
    }
}

/// `JSON.stringify(value, (key, v) => key === drop ? undefined : v)`.
pub fn stringify(value: &J, drop: Option<&str>) -> String {
    let mut out = String::new();
    write(&mut out, value, drop);
    out
}
fn write(out: &mut String, value: &J, drop: Option<&str>) {
    match value {
        J::Null => out.push_str("null"),
        J::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        J::Num(v) => number(out, *v),
        J::Str(text) => ojson::write_string(out, text),
        J::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write(out, item, drop);
            }
            out.push(']');
        }
        J::Obj(entries) => {
            out.push('{');
            let mut first = true;
            for (key, item) in entries.iter().filter(|(k, _)| Some(k.as_str()) != drop) {
                if !first {
                    out.push(',');
                }
                first = false;
                ojson::write_string(out, key);
                out.push(':');
                write(out, item, drop);
            }
            out.push('}');
        }
    }
}

pub fn from_value(value: &Value) -> J {
    match value {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Number(v) => J::Num(v.as_f64().unwrap_or(0.0)),
        Value::String(text) => J::Str(text.to_string()),
        Value::Array(items) => J::Arr(items.iter().map(from_value).collect()),
        Value::Object(map) => J::Obj(map.iter().map(|(k, v)| (k.to_string(), from_value(v))).collect()),
    }
}
pub fn to_value(value: &J) -> Value {
    crate::json_compat::from_str(&stringify(value, None)).unwrap_or(Value::Null)
}
