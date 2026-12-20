//! JSON that keeps the key order of the text it was read from and prints the
//! way JavaScript's `JSON.stringify` does. The audit chain hashes
//! `JSON.stringify(entry)` in the file's own key order, so verifying files the
//! Node bridge wrote needs both. Used by `audit`, `push` (token file order) and
//! `relay` (AAD/payload bytes).

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Number, Value};
use std::fmt;

#[derive(Clone, Debug, PartialEq)]
pub enum OrderedValue {
    Null,
    Bool(bool),
    Number(Number),
    String(String),
    Array(Vec<OrderedValue>),
    /// Keys in first-seen order; a repeated key keeps its first position and
    /// takes the last value, as `JSON.parse` does.
    Object(Vec<(String, OrderedValue)>),
}

impl OrderedValue {
    pub fn parse(text: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(text)
    }
    pub fn get(&self, key: &str) -> Option<&OrderedValue> {
        match self {
            OrderedValue::Object(fields) => fields.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            OrderedValue::String(s) => Some(s),
            _ => None,
        }
    }
    pub fn is_object(&self) -> bool {
        matches!(self, OrderedValue::Object(_))
    }
    pub fn to_value(&self) -> Value {
        match self {
            OrderedValue::Null => Value::Null,
            OrderedValue::Bool(b) => Value::Bool(*b),
            OrderedValue::Number(n) => Value::Number(n.clone()),
            OrderedValue::String(s) => Value::String(s.clone()),
            OrderedValue::Array(items) => Value::Array(items.iter().map(Self::to_value).collect()),
            OrderedValue::Object(fields) => {
                Value::Object(fields.iter().map(|(k, v)| (k.clone(), v.to_value())).collect())
            }
        }
    }
    /// `JSON.stringify(this)`.
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        write_ordered(self, &mut out);
        out
    }
}

impl<'de> Deserialize<'de> for OrderedValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = OrderedValue;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<OrderedValue, E> {
                Ok(OrderedValue::Null)
            }
            fn visit_none<E>(self) -> Result<OrderedValue, E> {
                Ok(OrderedValue::Null)
            }
            fn visit_bool<E>(self, v: bool) -> Result<OrderedValue, E> {
                Ok(OrderedValue::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<OrderedValue, E> {
                Ok(OrderedValue::Number(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<OrderedValue, E> {
                Ok(OrderedValue::Number(v.into()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<OrderedValue, E> {
                Number::from_f64(v).map(OrderedValue::Number).ok_or_else(|| E::custom("non-finite"))
            }
            fn visit_str<E>(self, v: &str) -> Result<OrderedValue, E> {
                Ok(OrderedValue::String(v.to_string()))
            }
            fn visit_string<E>(self, v: String) -> Result<OrderedValue, E> {
                Ok(OrderedValue::String(v))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<OrderedValue, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(OrderedValue::Array(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<OrderedValue, A::Error> {
                let mut fields: Vec<(String, OrderedValue)> = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, OrderedValue>()? {
                    if let Some(slot) = fields.iter_mut().find(|(k, _)| *k == key) {
                        slot.1 = value;
                    } else {
                        fields.push((key, value));
                    }
                }
                Ok(OrderedValue::Object(fields))
            }
        }
        deserializer.deserialize_any(V)
    }
}

fn write_string(s: &str, out: &mut String) {
    // serde_json escapes exactly the set JSON.stringify escapes for well-formed
    // strings: quote, backslash, \b \f \n \r \t and other C0 as \u00xx.
    out.push_str(&serde_json::to_string(s).expect("string serializes"));
}

fn write_number(n: &Number, out: &mut String) {
    if n.is_i64() || n.is_u64() {
        out.push_str(&n.to_string());
    } else if let Some(f) = n.as_f64() {
        if f.fract() == 0.0 && f.abs() < 1e21 {
            out.push_str(&format!("{}", f as i128));
        } else {
            let mut buffer = ryu_js::Buffer::new();
            out.push_str(buffer.format(f));
        }
    } else {
        out.push_str(&n.to_string());
    }
}

fn write_ordered(v: &OrderedValue, out: &mut String) {
    match v {
        OrderedValue::Null => out.push_str("null"),
        OrderedValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        OrderedValue::Number(n) => write_number(n, out),
        OrderedValue::String(s) => write_string(s, out),
        OrderedValue::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_ordered(item, out);
            }
            out.push(']');
        }
        OrderedValue::Object(fields) => {
            out.push('{');
            for (i, (k, item)) in fields.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(k, out);
                out.push(':');
                write_ordered(item, out);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify` of a serde_json value (its own map order).
pub fn js_stringify_value(v: &Value) -> String {
    let mut out = String::new();
    write_value(v, &mut out);
    out
}

fn write_value(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_number(n, out),
        Value::String(s) => write_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (k, item)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(k, out);
                out.push(':');
                write_value(item, out);
            }
            out.push('}');
        }
    }
}
