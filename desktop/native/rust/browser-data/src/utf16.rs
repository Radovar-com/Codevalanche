use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;

/// JavaScript strings are UTF-16 sequences and may contain an unpaired code
/// unit after title.slice(0, 240). Preserve those units through JSON rather
/// than silently changing them to the Unicode replacement character.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Utf16String(Vec<u16>);
impl From<&str> for Utf16String {
    fn from(value: &str) -> Self {
        Self::from_unicode(value)
    }
}
impl From<String> for Utf16String {
    fn from(value: String) -> Self {
        Self::from_unicode(&value)
    }
}
impl PartialEq<String> for Utf16String {
    fn eq(&self, other: &String) -> bool {
        self.as_units().iter().copied().eq(other.encode_utf16())
    }
}
impl Utf16String {
    pub fn from_units(units: Vec<u16>) -> Self {
        Self(units)
    }
    pub fn from_unicode(text: &str) -> Self {
        Self(text.encode_utf16().collect())
    }
    pub fn to_unicode(&self) -> Option<String> {
        String::from_utf16(&self.0).ok()
    }
    /// WHATWG URL parsing converts its input to Unicode scalar values.
    pub fn to_url_input(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }
    /// Node's filesystem binding encodes JavaScript paths as UTF-8, replacing
    /// lone units at that physical IO boundary. Keep this separate from the
    /// logical UTF-16 path retained in consent answers and download records.
    pub fn to_node_fs_input(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }
    pub fn as_units(&self) -> &[u16] {
        &self.0
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn contains_null(&self) -> bool {
        self.0.contains(&0)
    }
    pub fn trimmed(&self) -> Self {
        let white = |u: &u16| matches!(*u,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
        let start = self
            .0
            .iter()
            .position(|u| !white(u))
            .unwrap_or(self.0.len());
        let end = self
            .0
            .iter()
            .rposition(|u| !white(u))
            .map(|i| i + 1)
            .unwrap_or(start);
        Self(self.0[start..end].to_vec())
    }
    pub fn clipped(&self, max: usize) -> Self {
        Self(self.0[..self.0.len().min(max)].to_vec())
    }
    pub fn from_json(raw: &str) -> Option<Self> {
        // RawValue performs JSON syntax validation without requiring Unicode scalar
        // values for strings; the small decoder below deliberately keeps code units.
        let raw = serde_json::from_str::<Box<RawValue>>(raw).ok()?;
        let text = raw.get();
        let bytes = text.as_bytes();
        if bytes.first() != Some(&b'"') {
            return None;
        }
        let mut units = vec![];
        let mut i = 1;
        while i < bytes.len() - 1 {
            if bytes[i] == b'\\' {
                i += 1;
                let u = match bytes[i] {
                    b'"' => 34,
                    b'\\' => 92,
                    b'/' => 47,
                    b'b' => 8,
                    b'f' => 12,
                    b'n' => 10,
                    b'r' => 13,
                    b't' => 9,
                    b'u' => {
                        let v = u16::from_str_radix(&text[i + 1..i + 5], 16).ok()?;
                        i += 4;
                        v
                    }
                    _ => return None,
                };
                units.push(u);
                i += 1;
            } else {
                let c = text[i..].chars().next()?;
                let mut buf = [0; 2];
                units.extend_from_slice(c.encode_utf16(&mut buf));
                i += c.len_utf8();
            }
        }
        Some(Self(units))
    }
    pub fn json_text(&self) -> String {
        let mut out = String::from("\"");
        let mut i = 0;
        while i < self.0.len() {
            let u = self.0[i];
            match u {
                34 => out.push_str("\\\""),
                92 => out.push_str("\\\\"),
                8 => out.push_str("\\b"),
                12 => out.push_str("\\f"),
                10 => out.push_str("\\n"),
                13 => out.push_str("\\r"),
                9 => out.push_str("\\t"),
                0..=31 => out.push_str(&format!("\\u{u:04x}")),
                0xd800..=0xdbff
                    if self
                        .0
                        .get(i + 1)
                        .is_some_and(|v| (0xdc00..=0xdfff).contains(v)) =>
                {
                    let low = self.0[i + 1];
                    let scalar = 0x10000 + ((u as u32 - 0xd800) << 10) + (low as u32 - 0xdc00);
                    out.push(char::from_u32(scalar).unwrap());
                    i += 1;
                }
                0xd800..=0xdfff => out.push_str(&format!("\\u{u:04x}")),
                _ => out.push(char::from_u32(u as u32).unwrap()),
            }
            i += 1;
        }
        out.push('"');
        out
    }
}
impl Serialize for Utf16String {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        RawValue::from_string(self.json_text())
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }
}
impl<'de> Deserialize<'de> for Utf16String {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Box::<RawValue>::deserialize(deserializer)?;
        Self::from_json(raw.get())
            .ok_or_else(|| serde::de::Error::custom("Expected a UTF-16 JSON string"))
    }
}
