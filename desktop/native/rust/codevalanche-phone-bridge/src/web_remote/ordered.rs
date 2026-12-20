//! JSON as JavaScript sees it, for the bytes a proof or fingerprint hashes:
//! object keys keep their first position (a repeated key keeps its last
//! value, as `JSON.parse` does) and `JSON.stringify` prints numbers with
//! ECMAScript's rules. The bridge enables preserve_order. Decode through
//! Value so decimal numbers also work when the desktop unifies the
//! arbitrary_precision feature with other crates.
use serde_json::{Number, Value};

#[derive(Clone, Debug, PartialEq)]
pub enum Ordered {
    Null,
    Bool(bool),
    Number(Number),
    String(String),
    Array(Vec<Ordered>),
    Object(Vec<(String, Ordered)>),
}

impl Ordered {
    pub fn parse(text: &str) -> Option<Self> {
        serde_json::from_str::<Value>(text).ok().map(|value| Self::from_value(&value))
    }

    /// From a value this crate built (its key order is the order sent).
    pub fn from_value(value: &Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(b) => Self::Bool(*b),
            Value::Number(n) => Self::Number(n.clone()),
            Value::String(s) => Self::String(s.clone()),
            Value::Array(items) => Self::Array(items.iter().map(Self::from_value).collect()),
            Value::Object(map) => Self::Object(map.iter().map(|(k, v)| (k.clone(), Self::from_value(v))).collect()),
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Self::Null => Value::Null,
            Self::Bool(b) => Value::Bool(*b),
            Self::Number(n) => Value::Number(n.clone()),
            Self::String(s) => Value::String(s.clone()),
            Self::Array(items) => Value::Array(items.iter().map(Self::to_value).collect()),
            Self::Object(entries) => Value::Object(entries.iter().map(|(k, v)| (k.clone(), v.to_value())).collect()),
        }
    }

    pub fn get(&self, key: &str) -> Option<&Ordered> {
        match self {
            Self::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// `JSON.stringify`.
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    fn write(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Self::Number(n) => match (n.as_i64(), n.as_u64(), n.as_f64()) {
                (Some(i), _, _) if i.unsigned_abs() <= 9_007_199_254_740_991 => out.push_str(&i.to_string()),
                (_, _, Some(f)) if f.is_finite() => out.push_str(ryu_js::Buffer::new().format(f)),
                _ => out.push_str("null"),
            },
            Self::String(s) => out.push_str(&serde_json::to_string(s).unwrap_or_default()),
            Self::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Self::Object(entries) => {
                out.push('{');
                for (index, (key, value)) in entries.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).unwrap_or_default());
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_values_survive_the_desktop_json_feature_set() {
        let text = r#"{"n":[-0.0,1.25,1e-8],"z":0,"a":1}"#;
        assert_eq!(Ordered::parse(text).map(|v| v.stringify()).as_deref(), Some(r#"{"n":[0,1.25,1e-8],"z":0,"a":1}"#));
    }

    #[test]
    fn keys_keep_javascripts_order_and_numbers_print_as_javascript_does() {
        let text = r#"{"z":1,"a":{"y":2.0,"b":1e21,"c":0.1},"z":3}"#;
        let parsed = Ordered::parse(text).unwrap_or(Ordered::Null);
        assert_eq!(parsed.stringify(), r#"{"z":3,"a":{"y":2,"b":1e+21,"c":0.1}}"#);
        assert_eq!(Ordered::parse(r#"["a\u0001\n","é"]"#).map(|v| v.stringify()).as_deref(), Some(r#"["a\u0001\n","é"]"#));
    }
}
