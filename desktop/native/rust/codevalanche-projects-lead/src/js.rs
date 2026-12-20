//! The few ECMAScript value rules the ported validators depend on.
use serde_json::Value;

pub const PROJECT_CONTROL_DATA_NOT_JSON: &str = "project_control_data_not_json";

/// `JSON.stringify(number)`: shortest round trip, `-0` as `0`.
pub fn number(n: f64) -> String {
    if n == 0.0 {
        "0".into()
    } else {
        ryu_js::Buffer::new().format_finite(n).to_owned()
    }
}
/// `JSON.stringify(string)`. serde_json escapes exactly the characters
/// ECMAScript's well-formed `JSON.stringify` does for a valid UTF-8 string.
pub fn string(s: &str) -> String {
    Value::String(s.to_owned()).to_string()
}
/// `String(value)` for a JSON value (`undefined` is the caller's `None`).
pub fn to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|v| if v.is_null() { String::new() } else { to_string(v) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// `String(value)` where the value may be absent (`undefined`).
pub fn to_string_opt(v: Option<&Value>) -> String {
    v.map(to_string).unwrap_or_else(|| "undefined".into())
}
/// ECMAScript `String.prototype.trim` whitespace.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}
/// `typeof value === "string" && value.trim().length > 0`.
pub fn nonempty(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| !trim(s).is_empty())
}
/// ECMAScript truthiness of a JSON value (`undefined` is `None`).
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}
/// `Number.isSafeInteger(value)`.
pub fn safe_integer(v: Option<&Value>) -> bool {
    v.and_then(Value::as_f64)
        .is_some_and(|x| x.is_finite() && x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_991.0)
}
/// The result of an ECMAScript expression over JSON values, enough for
/// strict-equality checks: a number, a string, or something never equal.
#[derive(Debug, Clone, PartialEq)]
pub enum Prim {
    Num(f64),
    Str(String),
    Bool(bool),
    Null,
    /// `undefined`, `NaN`, objects and arrays (compared by identity in JS).
    Never,
}
impl Prim {
    pub fn of(v: Option<&Value>) -> Prim {
        match v {
            None => Prim::Never,
            Some(Value::Null) => Prim::Null,
            Some(Value::Bool(b)) => Prim::Bool(*b),
            Some(Value::Number(n)) => n.as_f64().map(Prim::Num).unwrap_or(Prim::Never),
            Some(Value::String(s)) => Prim::Str(s.clone()),
            Some(_) => Prim::Never,
        }
    }
    /// `a === b`; `Never` (NaN, undefined, a fresh object) equals nothing.
    pub fn strict_eq(&self, other: &Prim) -> bool {
        !matches!(self, Prim::Never) && self == other
    }
}
/// `value + 1` with ECMAScript's `+`.
pub fn plus_one(v: Option<&Value>) -> Prim {
    match v {
        None => Prim::Never,
        Some(Value::Null) => Prim::Num(1.0),
        Some(Value::Bool(b)) => Prim::Num(if *b { 2.0 } else { 1.0 }),
        Some(Value::Number(n)) => n.as_f64().map(|x| Prim::Num(x + 1.0)).unwrap_or(Prim::Never),
        Some(other) => Prim::Str(format!("{}1", to_string(other))),
    }
}
/// `Object.keys(a).sort()` order: UTF-16 code units.
pub fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
/// `JSON.stringify(value)` for a value parsed from JSON or built by this
/// crate: integer-like keys first (ascending), then insertion order.
/// Numbers outside the finite ECMAScript range are refused.
pub fn stringify(v: &Value) -> Result<String, &'static str> {
    let mut out = String::new();
    encode(v, &mut out)?;
    Ok(out)
}
fn array_index(key: &str) -> Option<u32> {
    let n = key.parse::<u32>().ok()?;
    (n < u32::MAX && n.to_string() == key).then_some(n)
}
fn encode(v: &Value, out: &mut String) -> Result<(), &'static str> {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&number(n.as_f64().ok_or(PROJECT_CONTROL_DATA_NOT_JSON)?)),
        Value::String(s) => out.push_str(&string(s)),
        Value::Array(a) => {
            out.push('[');
            for (i, v) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                encode(v, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut indexed: Vec<(u32, &String, &Value)> = map
                .iter()
                .filter_map(|(k, v)| array_index(k).map(|n| (n, k, v)))
                .collect();
            indexed.sort_by_key(|(n, _, _)| *n);
            let named = map.iter().filter(|(k, _)| array_index(k).is_none());
            out.push('{');
            let mut first = true;
            for (k, v) in indexed.into_iter().map(|(_, k, v)| (k, v)).chain(named) {
                if !first {
                    out.push(',');
                }
                first = false;
                out.push_str(&string(k));
                out.push(':');
                encode(v, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}
