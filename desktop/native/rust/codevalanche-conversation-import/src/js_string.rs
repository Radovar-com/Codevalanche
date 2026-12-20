//! JavaScript strings contain UTF-16 code units, including isolated surrogates.
//! Keep those units until the JSON boundary; UTF-8 conversion is only for the
//! Node-compatible crypto input or diagnostics, never identity comparison.
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use std::fmt;

#[derive(Clone, Default, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub struct JsString(Vec<u16>);

impl JsString {
    pub fn from_units(units: Vec<u16>) -> Self {
        Self(units)
    }
    pub fn units(&self) -> &[u16] {
        &self.0
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    /// `[...value].length`: code points, a lone surrogate counting once. This
    /// is how zod 4 measures `.min`/`.max`, where `len` is `.length`.
    pub fn code_points(&self) -> usize {
        char::decode_utf16(self.0.iter().copied()).count()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn to_utf8_lossy(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }
    /// Lowercase well-formed Unicode runs while preserving isolated UTF-16
    /// units. An isolated surrogate is uncased and breaks casing context in JS.
    pub fn to_lowercase(&self) -> Self {
        let mut lowered = Vec::new();
        let mut run = String::new();
        for character in char::decode_utf16(self.0.iter().copied()) {
            match character {
                Ok(character) => run.push(character),
                Err(surrogate) => {
                    lowered.extend(run.to_lowercase().encode_utf16());
                    run.clear();
                    lowered.push(surrogate.unpaired_surrogate());
                }
            }
        }
        lowered.extend(run.to_lowercase().encode_utf16());
        Self(lowered)
    }
    pub fn slice(&self, start: usize, end: usize) -> Self {
        Self(self.0[start.min(self.len())..end.min(self.len()).max(start.min(self.len()))].to_vec())
    }
    pub fn trim(&self) -> Self {
        self.trim_start().trim_end()
    }
    pub fn trim_start(&self) -> Self {
        Self(
            self.0
                .iter()
                .skip_while(|&&c| whitespace(c))
                .copied()
                .collect(),
        )
    }
    pub fn trim_end(&self) -> Self {
        let end = self
            .0
            .iter()
            .rposition(|&c| !whitespace(c))
            .map_or(0, |i| i + 1);
        Self(self.0[..end].to_vec())
    }
    pub fn starts_with(&self, prefix: &str) -> bool {
        self.0
            .starts_with(&prefix.encode_utf16().collect::<Vec<_>>())
    }
    pub fn contains_ascii(&self, value: u8) -> bool {
        self.0.contains(&(value as u16))
    }
    pub fn push_str(&mut self, value: &str) {
        self.0.extend(value.encode_utf16());
    }
    pub fn push(&mut self, value: &Self) {
        self.0.extend_from_slice(&value.0);
    }

    pub fn to_json(&self) -> String {
        let mut output = String::from("\"");
        for character in char::decode_utf16(self.0.iter().copied()) {
            match character {
                Err(surrogate) => {
                    output.push_str(&format!("\\u{:04x}", surrogate.unpaired_surrogate()))
                }
                Ok('"') => output.push_str("\\\""),
                Ok('\\') => output.push_str("\\\\"),
                Ok('\u{0008}') => output.push_str("\\b"),
                Ok('\u{000c}') => output.push_str("\\f"),
                Ok('\n') => output.push_str("\\n"),
                Ok('\r') => output.push_str("\\r"),
                Ok('\t') => output.push_str("\\t"),
                Ok(c) if c < '\u{0020}' => output.push_str(&format!("\\u{:04x}", c as u32)),
                Ok(c) => output.push(c),
            }
        }
        output.push('"');
        output
    }

    // Input has already passed JSON lexical validation (or RawValue validation).
    pub(crate) fn from_json(input: &str) -> Self {
        let bytes = input.as_bytes();
        let mut units = Vec::new();
        let mut i = 1;
        while i + 1 < bytes.len() {
            let start = i;
            while i + 1 < bytes.len() && bytes[i] != b'\\' {
                i += 1;
            }
            units.extend(input[start..i].encode_utf16());
            if i + 1 >= bytes.len() {
                break;
            }
            i += 1;
            match bytes[i] {
                b'u' => {
                    units.push(
                        u16::from_str_radix(&input[i + 1..i + 5], 16)
                            .expect("validated Unicode escape"),
                    );
                    i += 5;
                }
                escape => {
                    units.push(match escape {
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        other => other as u16,
                    });
                    i += 1;
                }
            }
        }
        Self(units)
    }
}

pub(crate) fn whitespace(c: u16) -> bool {
    matches!(c, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

impl fmt::Debug for JsString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_json())
    }
}
impl fmt::Display for JsString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_utf8_lossy())
    }
}
impl From<&str> for JsString {
    fn from(value: &str) -> Self {
        Self(value.encode_utf16().collect())
    }
}
impl From<String> for JsString {
    fn from(value: String) -> Self {
        Self::from(value.as_str())
    }
}
impl From<&String> for JsString {
    fn from(value: &String) -> Self {
        Self::from(value.as_str())
    }
}
impl From<&JsString> for JsString {
    fn from(value: &JsString) -> Self {
        value.clone()
    }
}
impl From<Vec<u16>> for JsString {
    fn from(value: Vec<u16>) -> Self {
        Self(value)
    }
}
impl AsRef<[u16]> for JsString {
    fn as_ref(&self) -> &[u16] {
        self.units()
    }
}
impl PartialEq<str> for JsString {
    fn eq(&self, other: &str) -> bool {
        self.0.iter().copied().eq(other.encode_utf16())
    }
}
impl PartialEq<&str> for JsString {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}
impl PartialEq<String> for JsString {
    fn eq(&self, other: &String) -> bool {
        self == other.as_str()
    }
}

impl Serialize for JsString {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        RawValue::from_string(self.to_json())
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }
}
impl<'de> Deserialize<'de> for JsString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Box::<RawValue>::deserialize(deserializer)?;
        let value = raw.get();
        if !value.starts_with('"') {
            return Err(serde::de::Error::custom("expected a JSON string"));
        }
        Ok(Self::from_json(value))
    }
}

/// serde_json's normal map-key path accepts only Unicode scalar strings. This
/// adapter keeps ordered JS string keys lossless, including isolated surrogates.
pub mod ordered_map {
    use super::*;
    use indexmap::IndexMap;
    pub fn serialize<S: Serializer, T: Serialize>(
        map: &IndexMap<JsString, T>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        let mut json = String::from("{");
        for (index, (key, value)) in map.iter().enumerate() {
            if index != 0 {
                json.push(',');
            }
            json.push_str(&key.to_json());
            json.push(':');
            json.push_str(&serde_json::to_string(value).map_err(serde::ser::Error::custom)?);
        }
        json.push('}');
        RawValue::from_string(json)
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }
    pub fn deserialize<'de, D: Deserializer<'de>, T: serde::de::DeserializeOwned>(
        deserializer: D,
    ) -> Result<IndexMap<JsString, T>, D::Error> {
        let raw = Box::<RawValue>::deserialize(deserializer)?;
        let object = crate::json_value::parse(raw.get()).map_err(serde::de::Error::custom)?;
        let Some(object) = object.object() else {
            return Err(serde::de::Error::custom("expected an object"));
        };
        object
            .iter()
            .map(|(key, value)| {
                serde_json::from_str(&value.to_json())
                    .map(|value| (key.clone(), value))
                    .map_err(serde::de::Error::custom)
            })
            .collect()
    }
}
