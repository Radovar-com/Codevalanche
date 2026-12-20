//! Bounded JSON-string compatibility only. serde_json remains the structural
//! parser; the active journal verifier always hashes the untouched source line.
use crate::{projection::js_string, AgentError, AgentResult};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
pub(crate) type ShadowStrings = HashMap<String, Vec<u16>>;
#[derive(Default)]
pub(crate) struct StringTable {
    strings: ShadowStrings,
    reverse: HashMap<Vec<u16>, String>,
    ordinary: HashSet<String>,
    snapshot_cache: Option<Arc<ShadowStrings>>,
}
impl StringTable {
    pub(crate) fn snapshot(&mut self) -> Arc<ShadowStrings> {
        if let Some(snapshot) = &self.snapshot_cache {
            return snapshot.clone();
        }
        let snapshot = Arc::new(self.strings.clone());
        self.snapshot_cache = Some(snapshot.clone());
        snapshot
    }
    fn intern(&mut self, units: Vec<u16>) -> String {
        if let Some(handle) = self.reverse.get(&units) {
            return handle.clone();
        }
        use rand::RngCore;
        loop {
            let mut nonce = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut nonce);
            let handle = format!(
                "\u{001f}fn3-opaque-{}",
                nonce.iter().map(|b| format!("{b:02x}")).collect::<String>()
            );
            if self.strings.contains_key(&handle)
                || self.ordinary.iter().any(|s| s.contains(&handle))
            {
                continue;
            }
            self.strings.insert(handle.clone(), units.clone());
            self.snapshot_cache = None;
            self.reverse.insert(units, handle.clone());
            return handle;
        }
    }
    pub(crate) fn decode(&mut self, raw: &str) -> AgentResult<Value> {
        // Ordinary scalar-Unicode rows keep serde_json's existing fast path.
        // Only a possible reserved-prefix collision or a failed string parse
        // needs the lexical compatibility pass.
        if !raw.contains("fn3-opaque-") {
            if let Ok(value) = serde_json::from_str(raw) {
                return Ok(value);
            }
        }
        let mut out = String::with_capacity(raw.len());
        let mut position = 0;
        while position < raw.len() {
            if raw.as_bytes()[position] != b'"' {
                let ch = raw[position..].chars().next().unwrap();
                out.push(ch);
                position += ch.len_utf8();
                continue;
            }
            let start = position;
            let (end, units) = string_token(raw, start)?;
            position = end;
            let decoded = String::from_utf16(&units);
            let replace = match &decoded {
                Ok(s) => {
                    if s.contains("\u{001f}fn3-opaque-") {
                        self.ordinary.insert(s.clone());
                    }
                    contains_handle(s, &self.strings)
                }
                Err(_) => true,
            };
            if replace {
                let handle = self.intern(units);
                out.push_str(&codevalanche_projects::fs::json_stringify(
                    &Value::String(handle),
                    false,
                ));
            } else {
                out.push_str(&raw[start..end]);
            }
        }
        serde_json::from_str(&out)
            .map_err(|e| AgentError::new(409, "legacy_event_json_invalid", e.to_string()))
    }
}
#[derive(Clone, Debug)]
pub struct WireEvent {
    pub(crate) value: Value,
    pub(crate) shadows: Arc<ShadowStrings>,
}
#[cfg(test)]
thread_local! {
    static OBSERVED_TRY_VALUES: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn count_try_values<T>(read: impl FnOnce() -> T) -> (T, usize) {
    OBSERVED_TRY_VALUES.with(|count| {
        assert!(count.replace(Some(0)).is_none());
        let result = read();
        (result, count.replace(None).unwrap())
    })
}

impl WireEvent {
    pub(crate) fn new(value: Value, shadows: Arc<ShadowStrings>) -> Self {
        Self { value, shadows }
    }
    pub fn try_value(&self) -> AgentResult<Value> {
        self.check_json_value()?;
        Ok(self.value.clone())
    }
    pub(crate) fn check_json_value(&self) -> AgentResult<()> {
        #[cfg(test)]
        OBSERVED_TRY_VALUES.with(|count| {
            if let Some(n) = count.get() {
                count.set(Some(n + 1));
            }
        });
        if !self.shadows.is_empty() && contains_shadows(&self.value, &self.shadows) {
            return Err(AgentError::new(
                409,
                "event_requires_utf16_wire",
                "Legacy event contains exact UTF-16 strings; use its wire encoder.",
            ));
        }
        Ok(())
    }
    pub fn json_stringify(&self) -> String {
        encode(&self.value, &self.shadows)
    }
}
pub(crate) fn contains_handle(s: &str, map: &ShadowStrings) -> bool {
    map.keys().any(|handle| s.contains(handle))
}
pub(crate) fn contains_shadows(v: &Value, map: &ShadowStrings) -> bool {
    match v {
        Value::String(s) => contains_handle(s, map),
        Value::Array(a) => a.iter().any(|v| contains_shadows(v, map)),
        Value::Object(o) => o
            .iter()
            .any(|(k, v)| contains_handle(k, map) || contains_shadows(v, map)),
        _ => false,
    }
}
pub(crate) fn resolve_units(text: &str, map: &ShadowStrings) -> Vec<u16> {
    let mut out = Vec::new();
    let mut rest = text;
    loop {
        let found = map
            .iter()
            .filter_map(|(handle, units)| rest.find(handle).map(|i| (i, handle, units)))
            .min_by_key(|(i, _, _)| *i);
        if let Some((at, handle, units)) = found {
            out.extend(rest[..at].encode_utf16());
            out.extend_from_slice(units);
            rest = &rest[at + handle.len()..];
        } else {
            out.extend(rest.encode_utf16());
            return out;
        }
    }
}
pub(crate) fn js_units(value: &Value, map: &ShadowStrings) -> Vec<u16> {
    resolve_units(&js_string(value), map)
}
pub(crate) fn trim_units(units: &[u16]) -> Vec<u16> {
    fn whitespace(unit: u16) -> bool {
        matches!(unit,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
    }
    let start = units
        .iter()
        .position(|u| !whitespace(*u))
        .unwrap_or(units.len());
    let end = units
        .iter()
        .rposition(|u| !whitespace(*u))
        .map(|i| i + 1)
        .unwrap_or(start);
    units[start..end].to_vec()
}
pub(crate) fn encode(value: &Value, map: &ShadowStrings) -> String {
    let source = codevalanche_projects::fs::json_stringify(value, false);
    if map.is_empty() {
        return source;
    }
    let mut out = String::with_capacity(source.len());
    let mut p = 0;
    while p < source.len() {
        if source.as_bytes()[p] != b'"' {
            let ch = source[p..].chars().next().unwrap();
            out.push(ch);
            p += ch.len_utf8();
            continue;
        }
        let start = p;
        let (end, units) =
            string_token(&source, start).expect("canonical serializer emits valid JSON strings");
        p = end;
        let decoded = String::from_utf16(&units).expect("internal Value strings are scalar UTF-8");
        if contains_handle(&decoded, map) {
            out.push_str(&quote_utf16(&resolve_units(&decoded, map)));
        } else {
            out.push_str(&source[start..end]);
        }
    }
    out
}
pub(crate) fn quote_utf16(units: &[u16]) -> String {
    fn flush(out: &mut String, normal: &mut String) {
        if normal.is_empty() {
            return;
        }
        let encoded =
            codevalanche_projects::fs::json_stringify(&Value::String(normal.clone()), false);
        out.push_str(&encoded[1..encoded.len() - 1]);
        normal.clear();
    }
    let mut out = String::from("\"");
    let mut normal = String::new();
    for ch in char::decode_utf16(units.iter().copied()) {
        match ch {
            Ok(ch) => normal.push(ch),
            Err(s) => {
                flush(&mut out, &mut normal);
                out.push_str(&format!("\\u{:04x}", s.unpaired_surrogate()));
            }
        }
    }
    flush(&mut out, &mut normal);
    out.push('"');
    out
}
fn invalid() -> AgentError {
    AgentError::new(
        409,
        "legacy_event_json_invalid",
        "Invalid JSON string in legacy event.",
    )
}
fn string_token(source: &str, start: usize) -> AgentResult<(usize, Vec<u16>)> {
    let bytes = source.as_bytes();
    let mut p = start + 1;
    let mut units = Vec::new();
    while p < bytes.len() {
        match bytes[p] {
            b'"' => return Ok((p + 1, units)),
            b'\\' => {
                p += 1;
                let escape = *bytes.get(p).ok_or_else(invalid)?;
                let unit = match escape {
                    b'"' => b'"' as u16,
                    b'\\' => b'\\' as u16,
                    b'/' => b'/' as u16,
                    b'b' => 8,
                    b'f' => 12,
                    b'n' => 10,
                    b'r' => 13,
                    b't' => 9,
                    b'u' => {
                        let hex = source.get(p + 1..p + 5).ok_or_else(invalid)?;
                        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return Err(invalid());
                        }
                        p += 4;
                        u16::from_str_radix(hex, 16).map_err(|_| invalid())?
                    }
                    _ => return Err(invalid()),
                };
                units.push(unit);
                p += 1;
            }
            0..=31 => return Err(invalid()),
            _ => {
                let ch = source[p..].chars().next().ok_or_else(invalid)?;
                units.extend(ch.encode_utf16(&mut [0u16; 2]).iter().copied());
                p += ch.len_utf8();
            }
        }
    }
    Err(invalid())
}

#[cfg(test)]
mod core_string_collisions {
    use super::*;
    use serde_json::json;
    #[test]
    fn source_strings_and_keys_cannot_spoof_interned_legacy_units() {
        let mut table = StringTable::default();
        let first = table
            .decode(r#"{"secret":"\udc00","\ud800-key":true}"#)
            .unwrap();
        let handle = first["secret"].as_str().unwrap().to_owned();
        assert!(handle.starts_with('\u{001f}'));
        let source = codevalanche_projects::fs::json_stringify(
            &json!({"grant":handle,"text":format!("prefix{handle}suffix"),"__fn3_exact_utf16_0_0__":"literal"}),
            false,
        );
        let second = table.decode(&source).unwrap();
        assert_ne!(second["grant"], first["secret"]);
        assert_eq!(
            WireEvent::new(second, table.snapshot()).json_stringify(),
            source
        );
        let mut object = serde_json::Map::new();
        object.insert(handle.clone(), json!("ordinary-key"));
        let source = codevalanche_projects::fs::json_stringify(&Value::Object(object), false);
        let second = table.decode(&source).unwrap();
        assert!(!second.as_object().unwrap().contains_key(&handle));
        assert_eq!(
            WireEvent::new(second, table.snapshot()).json_stringify(),
            source
        );
        let mut independent = StringTable::default();
        let other = independent.decode(r#"{"secret":"\udc00"}"#).unwrap();
        assert_ne!(other["secret"], first["secret"]);
    }
}
