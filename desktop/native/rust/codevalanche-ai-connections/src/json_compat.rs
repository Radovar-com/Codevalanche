//! IEEE754 input and JSON.stringify number semantics shared by native owners.
use serde_json::{Number, Value};
mod host_values;
pub use host_values::{from_host, to_host};
/// Feature-independent free-JSON boundary. An ordinary object key must never
/// invoke serde_json's arbitrary_precision synthetic-number map visitor.
pub fn from_str(text: &str) -> Result<Value, serde_json::Error> {
    crate::wire::parse_node_json(text).map_err(|_| {
        // Preserve syntax/EOF classification used by existing provider errors;
        // IgnoredAny validates syntax without constructing ambiguous Value maps.
        match serde_json::from_str::<serde::de::IgnoredAny>(text) {
            Err(error) => error,
            Ok(_) => <serde_json::Error as serde::de::Error>::custom("invalid JSON"),
        }
    })
}
pub fn from_slice(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| <serde_json::Error as serde::de::Error>::custom("invalid JSON UTF-8"))?;
    from_str(text)
}
pub fn round_finite(value: &mut Value) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::Number(number) => {
                if let Some(float) = number.as_f64() {
                    *number = if float.fract() == 0.0
                        && float >= i64::MIN as f64
                        && float < i64::MAX as f64
                    {
                        Number::from(float as i64)
                    } else {
                        Number::from_f64(float).expect("finite JSON number")
                    };
                }
            }
            Value::Array(values) => pending.extend(values.iter_mut()),
            Value::Object(values) => pending.extend(values.values_mut()),
            _ => {}
        }
    }
}
pub fn for_serialization(mut value: Value) -> Value {
    let mut pending = vec![&mut value];
    while let Some(value) = pending.pop() {
        match value {
            Value::Number(number) if number.as_f64().is_none() => *value = Value::Null,
            Value::Array(values) => pending.extend(values.iter_mut()),
            Value::Object(values) => pending.extend(values.values_mut()),
            _ => {}
        }
    }
    value
}
pub fn to_vec(value: &Value) -> Result<Vec<u8>, serde_json::Error> {
    serialize_iterative(value, false)
}
pub fn to_vec_pretty(value: &Value) -> Result<Vec<u8>, serde_json::Error> {
    serialize_iterative(value, true)
}
pub fn stringify(value: &Value) -> String {
    String::from_utf8(to_vec(value).expect("serializable JSON value")).expect("JSON is UTF-8")
}
pub fn to_string_pretty(value: &Value) -> Result<String, serde_json::Error> {
    to_vec_pretty(value).map(|bytes| String::from_utf8(bytes).expect("JSON is UTF-8"))
}
fn serialize_iterative(value: &Value, pretty: bool) -> Result<Vec<u8>, serde_json::Error> {
    enum Work<'a> {
        Value(&'a Value, usize),
        Key(&'a str),
        Bytes(&'static [u8]),
        Indent(usize),
        End(u8, usize),
    }
    fn indent(bytes: &mut Vec<u8>, depth: usize) {
        for _ in 0..depth {
            bytes.extend_from_slice(b"  ");
        }
    }
    let mut bytes = Vec::new();
    let mut work = vec![Work::Value(value, 0)];
    while let Some(item) = work.pop() {
        match item {
            Work::Value(Value::Array(values), depth) if !values.is_empty() => {
                bytes.push(b'[');
                if pretty {
                    bytes.push(b'\n');
                }
                work.push(Work::End(b']', depth));
                for (index, value) in values.iter().enumerate().rev() {
                    work.push(Work::Value(value, depth + 1));
                    if pretty {
                        work.push(Work::Indent(depth + 1));
                    }
                    if index > 0 {
                        work.push(Work::Bytes(if pretty { b",\n" } else { b"," }));
                    }
                }
            }
            Work::Value(Value::Object(values), depth) if !values.is_empty() => {
                bytes.push(b'{');
                if pretty {
                    bytes.push(b'\n');
                }
                work.push(Work::End(b'}', depth));
                for (index, (key, value)) in values.iter().enumerate().rev() {
                    work.push(Work::Value(value, depth + 1));
                    work.push(Work::Bytes(if pretty { b": " } else { b":" }));
                    work.push(Work::Key(key));
                    if pretty {
                        work.push(Work::Indent(depth + 1));
                    }
                    if index > 0 {
                        work.push(Work::Bytes(if pretty { b",\n" } else { b"," }));
                    }
                }
            }
            Work::Value(Value::Array(_), _) => bytes.extend_from_slice(b"[]"),
            Work::Value(Value::Object(_), _) => bytes.extend_from_slice(b"{}"),
            Work::Value(Value::Null, _) => bytes.extend_from_slice(b"null"),
            Work::Value(Value::Bool(value), _) => {
                bytes.extend_from_slice(if *value { b"true" } else { b"false" })
            }
            Work::Value(Value::String(value), _) => serde_json::to_writer(&mut bytes, value)?,
            Work::Key(value) => serde_json::to_writer(&mut bytes, value)?,
            Work::Value(Value::Number(value), _) => {
                if value.as_f64().is_none() {
                    bytes.extend_from_slice(b"null");
                } else {
                    serde_json::to_writer(&mut bytes, value)?;
                }
            }
            Work::Bytes(value) => bytes.extend_from_slice(value),
            Work::Indent(depth) => indent(&mut bytes, depth),
            Work::End(end, depth) => {
                if pretty {
                    bytes.push(b'\n');
                    indent(&mut bytes, depth);
                }
                bytes.push(end);
            }
        }
    }
    Ok(bytes)
}
pub fn drop_iterative(value: Value) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::Array(values) => pending.extend(values),
            Value::Object(values) => pending.extend(values.into_values()),
            _ => {}
        }
    }
}
/// Internal ownership guard for free JSON locals with early-return paths.
pub(crate) struct ValueGuard(Value);
impl ValueGuard {
    pub(crate) fn new(value: Value) -> Self {
        Self(value)
    }
    pub(crate) fn take(&mut self) -> Value {
        std::mem::replace(&mut self.0, Value::Null)
    }
}
impl std::ops::Deref for ValueGuard {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.0
    }
}
impl std::ops::DerefMut for ValueGuard {
    fn deref_mut(&mut self) -> &mut Value {
        &mut self.0
    }
}
impl Drop for ValueGuard {
    fn drop(&mut self) {
        drop_iterative(self.take());
    }
}
pub fn clone_iterative(value: &Value) -> Value {
    enum Work<'a> {
        Value(&'a Value),
        Array(usize),
        Object(Vec<String>),
    }
    let mut work = vec![Work::Value(value)];
    let mut output = Vec::new();
    while let Some(item) = work.pop() {
        match item {
            Work::Value(Value::Array(values)) => {
                work.push(Work::Array(values.len()));
                work.extend(values.iter().rev().map(Work::Value));
            }
            Work::Value(Value::Object(values)) => {
                work.push(Work::Object(values.keys().cloned().collect()));
                work.extend(values.values().rev().map(Work::Value));
            }
            Work::Value(value) => output.push(value.clone()),
            Work::Array(count) => {
                let values = output.split_off(output.len() - count);
                output.push(Value::Array(values));
            }
            Work::Object(keys) => {
                let values = output.split_off(output.len() - keys.len());
                output.push(Value::Object(keys.into_iter().zip(values).collect()));
            }
        }
    }
    output.pop().expect("one cloned JSON root")
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-json-numbers.rs"
    ));
}
#[cfg(test)]
mod boundary_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-json-boundaries.rs"
    ));
}
#[cfg(test)]
mod depth_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-json-depth.rs"
    ));
}
