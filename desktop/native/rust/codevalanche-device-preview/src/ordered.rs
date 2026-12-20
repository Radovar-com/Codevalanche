//! JSON with the key order JavaScript's `JSON.stringify` gives an object built
//! in source order. The routes' answers are byte-compared with Node's, so the
//! order of keys is part of the contract and a sorted map would not do.
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    /// A leaf (or a subtree whose own order does not matter, e.g. a `Value` array).
    Value(Value),
    Object(Vec<(String, Json)>),
    Array(Vec<Json>),
}

impl Json {
    pub fn object() -> Self {
        Json::Object(Vec::new())
    }
    /// Sets a key: an existing key keeps its position (as assignment does in
    /// JavaScript), a new one is appended.
    pub fn set(&mut self, key: &str, value: impl Into<Json>) {
        if let Json::Object(entries) = self {
            let value = value.into();
            match entries.iter_mut().find(|(name, _)| name == key) {
                Some((_, slot)) => *slot = value,
                None => entries.push((key.to_owned(), value)),
            }
        }
    }
    /// `delete object[key]`, or assigning `undefined` (which `JSON.stringify` omits).
    pub fn remove(&mut self, key: &str) {
        if let Json::Object(entries) = self {
            entries.retain(|(name, _)| name != key);
        }
    }
    pub fn with(mut self, key: &str, value: impl Into<Json>) -> Self {
        self.set(key, value);
        self
    }
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries.iter().find(|(name, _)| name == key).map(|(_, value)| value),
            _ => None,
        }
    }
    pub fn render(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
    fn write(&self, out: &mut String) {
        match self {
            Json::Value(value) => out.push_str(&serde_json::to_string(value).expect("JSON value")),
            Json::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Json::Object(entries) => {
                out.push('{');
                for (index, (key, value)) in entries.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).expect("JSON key"));
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

impl From<Value> for Json {
    fn from(value: Value) -> Self {
        Json::Value(value)
    }
}
impl From<&str> for Json {
    fn from(value: &str) -> Self {
        Json::Value(Value::String(value.to_owned()))
    }
}
impl From<String> for Json {
    fn from(value: String) -> Self {
        Json::Value(Value::String(value))
    }
}
impl From<bool> for Json {
    fn from(value: bool) -> Self {
        Json::Value(Value::Bool(value))
    }
}
impl From<u64> for Json {
    fn from(value: u64) -> Self {
        Json::Value(Value::from(value))
    }
}
impl From<i64> for Json {
    fn from(value: i64) -> Self {
        Json::Value(Value::from(value))
    }
}
impl From<Vec<Json>> for Json {
    fn from(value: Vec<Json>) -> Self {
        Json::Array(value)
    }
}
