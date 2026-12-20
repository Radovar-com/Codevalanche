//! JSON at the JavaScript boundary, including isolated UTF-16 surrogates.
use codevalanche_conversation_import::JsString;
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;

#[derive(Clone, Debug, Default)]
pub enum Json {
    #[default]
    Null,
    Bool(bool),
    Number(f64),
    String(JsString),
    Array(Vec<Json>),
    Object(IndexMap<JsString, Json>),
}
#[derive(Deserialize)]
struct Object(
    #[serde(with = "codevalanche_conversation_import::js_string::ordered_map")]
    IndexMap<JsString, Json>,
);
impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let raw = Box::<RawValue>::deserialize(d)?;
        let raw = raw.get();
        let parse = |e| serde::de::Error::custom(e);
        Ok(match raw.as_bytes().first() {
            Some(b'"') => Self::String(serde_json::from_str(raw).map_err(parse)?),
            Some(b'{') => Self::Object(serde_json::from_str::<Object>(raw).map_err(parse)?.0),
            Some(b'[') => Self::Array(serde_json::from_str(raw).map_err(parse)?),
            Some(b't') => Self::Bool(true),
            Some(b'f') => Self::Bool(false),
            Some(b'n') => Self::Null,
            _ => Self::Number(raw.parse::<f64>().map_err(serde::de::Error::custom)?),
        })
    }
}
impl Serialize for Json {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RawValue::from_string(self.stringify(false))
            .map_err(serde::ser::Error::custom)?
            .serialize(s)
    }
}
impl Json {
    pub fn get(&self, key: &str) -> &Self {
        static NULL: Json = Json::Null;
        match self {
            Self::Object(m) => m.get(&JsString::from(key)).unwrap_or(&NULL),
            _ => &NULL,
        }
    }
    pub fn get_js(&self, key: &JsString) -> &Self {
        static NULL: Json = Json::Null;
        match self {
            Self::Object(m) => m.get(key).unwrap_or(&NULL),
            _ => &NULL,
        }
    }
    pub fn string(&self) -> Option<&JsString> {
        if let Self::String(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn text(&self) -> Option<String> {
        self.string()
            .and_then(|s| String::from_utf16(s.units()).ok())
    }
    pub fn eq(&self, s: &str) -> bool {
        self.string().is_some_and(|v| v == s)
    }
    pub fn bool(&self) -> bool {
        matches!(self, Self::Bool(true))
    }
    pub fn number(&self) -> Option<f64> {
        if let Self::Number(v) = self {
            Some(*v)
        } else {
            None
        }
    }
    pub fn array(&self) -> &[Self] {
        if let Self::Array(v) = self {
            v
        } else {
            &[]
        }
    }
    pub fn object(&self) -> Option<&IndexMap<JsString, Json>> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn entries_js(&self) -> Vec<(&JsString, &Json)> {
        fn index(s: &JsString) -> Option<u32> {
            let value = String::from_utf16(s.units()).ok()?;
            let n = value.parse::<u32>().ok()?;
            (n != u32::MAX && n.to_string() == value).then_some(n)
        }
        let Some(map) = self.object() else {
            return Vec::new();
        };
        let mut rows = map.iter().collect::<Vec<_>>();
        rows.sort_by(|(a, _), (b, _)| match (index(a), index(b)) {
            (Some(a), Some(b)) => a.cmp(&b),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        });
        rows
    }
    pub fn stringify(&self, pretty: bool) -> String {
        fn index(key: &JsString) -> Option<u32> {
            let s = String::from_utf16(key.units()).ok()?;
            let n = s.parse::<u32>().ok()?;
            (n != u32::MAX && n.to_string() == s).then_some(n)
        }
        fn write(v: &Json, out: &mut String, pretty: bool, depth: usize) {
            let indent = |out: &mut String, d| {
                if pretty {
                    out.push('\n');
                    out.push_str(&"  ".repeat(d));
                }
            };
            match v {
                Json::Null => out.push_str("null"),
                Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                Json::Number(n) => out.push_str(&codevalanche_projects::fs::json_stringify(
                    &serde_json::json!(n),
                    false,
                )),
                Json::String(s) => out.push_str(&s.to_json()),
                Json::Array(a) => {
                    out.push('[');
                    for (i, v) in a.iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        indent(out, depth + 1);
                        write(v, out, pretty, depth + 1);
                    }
                    if !a.is_empty() {
                        indent(out, depth);
                    }
                    out.push(']');
                }
                Json::Object(m) => {
                    let mut numeric: Vec<_> =
                        m.keys().filter_map(|k| index(k).map(|n| (n, k))).collect();
                    numeric.sort_by_key(|(n, _)| *n);
                    let keys = numeric
                        .into_iter()
                        .map(|(_, k)| k)
                        .chain(m.keys().filter(|k| index(k).is_none()));
                    out.push('{');
                    for (i, k) in keys.enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        indent(out, depth + 1);
                        out.push_str(&k.to_json());
                        out.push(':');
                        if pretty {
                            out.push(' ');
                        }
                        write(&m[k], out, pretty, depth + 1);
                    }
                    if !m.is_empty() {
                        indent(out, depth);
                    }
                    out.push('}');
                }
            }
        }
        let mut out = String::new();
        write(self, &mut out, pretty, 0);
        out
    }
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-json-private.rs"]
mod tests;
