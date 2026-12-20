//! One selected record's lossless JSON value. The document scanner validates
//! grammar separately and discards unrelated wrapper values without building it.
use crate::JsString;
use indexmap::IndexMap;

#[derive(Debug)]
pub(crate) enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(JsString),
    Array(Vec<JsonValue>),
    Object(IndexMap<JsString, JsonValue>),
}
// Native JSON.parse accepts arbitrarily deep records. Destruction must remain
// iterative too; recursively dropping a valid ignored subtree can abort Rust.
impl Drop for JsonValue {
    fn drop(&mut self) {
        let mut pending = Vec::new();
        match self {
            Self::Array(values) => pending.append(values),
            Self::Object(values) => pending.extend(values.drain(..).map(|(_, value)| value)),
            _ => {}
        }
        while let Some(mut value) = pending.pop() {
            match &mut value {
                Self::Array(values) => pending.append(values),
                Self::Object(values) => pending.extend(values.drain(..).map(|(_, value)| value)),
                _ => {}
            }
        }
    }
}
impl JsonValue {
    pub fn object(&self) -> Option<&IndexMap<JsString, Self>> {
        if let Self::Object(value) = self {
            Some(value)
        } else {
            None
        }
    }
    pub fn get(&self, key: &str) -> Option<&Self> {
        self.object()?.get(&JsString::from(key))
    }
    pub fn string(&self) -> Option<&JsString> {
        if let Self::String(value) = self {
            Some(value)
        } else {
            None
        }
    }
    pub fn array(&self) -> Option<&Vec<Self>> {
        if let Self::Array(value) = self {
            Some(value)
        } else {
            None
        }
    }
    pub fn number(&self) -> Option<f64> {
        if let Self::Number(value) = self {
            Some(*value)
        } else {
            None
        }
    }
    pub fn is_true(&self) -> bool {
        matches!(self, Self::Bool(true))
    }
    pub fn to_json(&self) -> String {
        match self {
            Self::Null => "null".into(),
            Self::Bool(v) => v.to_string(),
            Self::Number(v) => {
                if v.is_finite() {
                    ryu_js::Buffer::new().format(*v).to_owned()
                } else {
                    "null".into()
                }
            }
            Self::String(v) => v.to_json(),
            Self::Array(v) => format!(
                "[{}]",
                v.iter().map(Self::to_json).collect::<Vec<_>>().join(",")
            ),
            Self::Object(v) => format!(
                "{{{}}}",
                v.iter()
                    .map(|(key, value)| format!("{}:{}", key.to_json(), value.to_json()))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        }
    }
}
impl From<&serde_json::Value> for JsonValue {
    fn from(value: &serde_json::Value) -> Self {
        match value {
            serde_json::Value::Null => Self::Null,
            serde_json::Value::Bool(v) => Self::Bool(*v),
            serde_json::Value::Number(v) => Self::Number(v.as_f64().unwrap_or(f64::INFINITY)),
            serde_json::Value::String(v) => Self::String(v.into()),
            serde_json::Value::Array(v) => Self::Array(v.iter().map(Self::from).collect()),
            serde_json::Value::Object(v) => Self::Object(
                v.iter()
                    .map(|(key, value)| (key.into(), Self::from(value)))
                    .collect(),
            ),
        }
    }
}

enum Frame {
    Array(Vec<JsonValue>),
    Object(IndexMap<JsString, JsonValue>, Option<JsString>),
}
pub(crate) fn parse(text: &str) -> Result<JsonValue, &'static str> {
    let bytes = text.as_bytes();
    let mut frames = Vec::new();
    let mut root = None;
    let mut i = 0;
    while i < bytes.len() {
        let value = match bytes[i] {
            b' ' | b'\n' | b'\r' | b'\t' | b',' | b':' => {
                i += 1;
                continue;
            }
            b'[' => {
                frames.push(Frame::Array(Vec::new()));
                i += 1;
                continue;
            }
            b'{' => {
                frames.push(Frame::Object(IndexMap::new(), None));
                i += 1;
                continue;
            }
            b']' | b'}' => {
                i += 1;
                match frames.pop().ok_or("unmatched JSON container")? {
                    Frame::Array(values) => JsonValue::Array(values),
                    Frame::Object(values, _) => JsonValue::Object(values),
                }
            }
            b'"' => {
                let start = i;
                i += 1;
                while i < bytes.len() {
                    match bytes[i] {
                        b'\\' => i += 2,
                        b'"' => {
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
                if i > bytes.len() || bytes[i - 1] != b'"' {
                    return Err("unterminated JSON string");
                }
                let value = JsString::from_json(&text[start..i]);
                if let Some(Frame::Object(_, key @ None)) = frames.last_mut() {
                    *key = Some(value);
                    continue;
                }
                JsonValue::String(value)
            }
            b't' => {
                i += 4;
                JsonValue::Bool(true)
            }
            b'f' => {
                i += 5;
                JsonValue::Bool(false)
            }
            b'n' => {
                i += 4;
                JsonValue::Null
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                i += 1;
                while i < bytes.len()
                    && matches!(bytes[i], b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
                {
                    i += 1;
                }
                JsonValue::Number(
                    text[start..i]
                        .parse::<f64>()
                        .map_err(|_| "invalid JSON number")?,
                )
            }
            _ => return Err("invalid JSON token"),
        };
        match frames.last_mut() {
            Some(Frame::Array(values)) => values.push(value),
            Some(Frame::Object(values, key)) => {
                values.insert(key.take().ok_or("missing object key")?, value);
            }
            None => root = Some(value),
        }
    }
    if !frames.is_empty() {
        return Err("unterminated JSON container");
    }
    root.ok_or("empty JSON")
}
