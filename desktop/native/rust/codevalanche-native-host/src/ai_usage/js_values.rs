//! Lossless JavaScript strings inside serde's UTF-8-only values.
use crate::studio_app_ui_state::js_json::JsValue as J;
use serde_json::{Value, json};
pub const MARKER: char = '\u{f0000}';
pub fn encode(units: &[u16]) -> String {
    let mut out = String::new();
    for ch in char::decode_utf16(units.iter().copied()) {
        match ch {
            Ok(c) if c == MARKER => {
                out.push(MARKER);
                out.push('m');
            }
            Ok(c) => out.push(c),
            Err(e) => {
                out.push(MARKER);
                out.push('h');
                out.push_str(&format!("{:04x}", e.unpaired_surrogate()));
            }
        }
    }
    out
}
pub fn units(s: &str) -> Vec<u16> {
    let mut out = vec![];
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == MARKER {
            match chars.next() {
                Some('m') => out.extend(MARKER.encode_utf16(&mut [0; 2]).iter().copied()),
                Some('h') => {
                    let hex: String = chars.by_ref().take(4).collect();
                    if let Ok(n) = u16::from_str_radix(&hex, 16) {
                        out.push(n)
                    }
                }
                Some(c) => {
                    out.extend(MARKER.encode_utf16(&mut [0; 2]).iter().copied());
                    out.extend(c.encode_utf16(&mut [0; 2]).iter().copied());
                }
                None => out.extend(MARKER.encode_utf16(&mut [0; 2]).iter().copied()),
            }
        } else {
            out.extend(c.encode_utf16(&mut [0; 2]).iter().copied())
        }
    }
    out
}
pub fn from_js(value: &J) -> Value {
    match value {
        J::Null => Value::Null,
        J::Bool(v) => json!(v),
        J::Number(n) if n.is_infinite() => json!(format!(
            "{MARKER}{}",
            if n.is_sign_negative() { "nN" } else { "nP" }
        )),
        J::Number(n) if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 => json!(*n as i64),
        J::Number(n) => json!(n),
        J::String(s) => json!(encode(s)),
        J::Array(a) => json!(a.iter().map(from_js).collect::<Vec<_>>()),
        J::Object(o) => Value::Object(
            o.iter()
                .map(|(key, value)| {
                    let k = encode(key);
                    let value = if matches!(
                        k.as_str(),
                        "pricingSnapshot"
                            | "estimatedCostMicrosUsd"
                            | "dollarCostBasis"
                            | "providerNotionalCostClaim"
                            | "reservedCostMicrosUsd"
                    ) {
                        Value::Null
                    } else {
                        from_js(value)
                    };
                    (k, value)
                })
                .collect(),
        ),
    }
}
pub fn to_js(value: &Value) -> J {
    match value {
        Value::Null => J::Null,
        Value::Bool(v) => J::Bool(*v),
        Value::Number(v) => J::Number(v.as_f64().unwrap_or(0.0)),
        Value::String(s) => J::String(units(s)),
        Value::Array(a) => J::Array(a.iter().map(to_js).collect()),
        Value::Object(o) => J::Object(o.iter().map(|(k, v)| (units(k), to_js(v))).collect()),
    }
}
pub fn infinity(value: &Value) -> Option<f64> {
    match value.as_str() {
        Some(s) if s == format!("{MARKER}nP") => Some(f64::INFINITY),
        Some(s) if s == format!("{MARKER}nN") => Some(f64::NEG_INFINITY),
        _ => None,
    }
}
