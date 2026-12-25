//! Project record encoding and filesystem diagnostics.
use serde_json::Value;

pub(super) const STAT_ID_UNAVAILABLE: &str = "File identity is unavailable.";
pub(super) const REDIRECT_DENIED: &str = "Workspace path is not allowed.";
pub(super) const DIRECTORY_UNAVAILABLE: &str = "Workspace directory is not available.";
pub(super) const INVALID_WORKSPACE_PATH: &str = "Workspace path is not allowed.";
pub(super) const REVISION_ID_UNAVAILABLE: &str = "File identity is unavailable.";
pub(super) const PARENT_REQUIRED: &str = "A parent directory is required.";

/// JSON.stringify ordering and decimal spelling for persisted opaque JSON.
pub fn json_stringify(value: &Value, pretty: bool) -> String {
    fn array_index(key: &str) -> Option<u32> {
        let n = key.parse::<u32>().ok()?;
        if n < u32::MAX && n.to_string() == key {
            Some(n)
        } else {
            None
        }
    }
    fn indent(out: &mut String, depth: usize) {
        for _ in 0..depth {
            out.push_str("  ")
        }
    }
    fn encode(value: &Value, out: &mut String, pretty: bool, depth: usize) {
        match value {
            Value::Null => out.push_str("null"),
            Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Value::Number(value) => {
                let n = value.as_f64().expect("JSON number");
                if n == 0.0 {
                    out.push('0')
                } else {
                    out.push_str(ryu_js::Buffer::new().format_finite(n))
                }
            }
            Value::String(value) => {
                out.push_str(&serde_json::to_string(value).expect("JSON string"))
            }
            Value::Array(values) => {
                out.push('[');
                for (index, value) in values.iter().enumerate() {
                    if index > 0 {
                        out.push(',')
                    }
                    if pretty {
                        out.push('\n');
                        indent(out, depth + 1)
                    }
                    encode(value, out, pretty, depth + 1)
                }
                if pretty && !values.is_empty() {
                    out.push('\n');
                    indent(out, depth)
                }
                out.push(']')
            }
            Value::Object(values) => {
                let mut indexed = values
                    .keys()
                    .filter_map(|key| array_index(key).map(|index| (index, key)))
                    .collect::<Vec<_>>();
                indexed.sort_unstable_by_key(|v| v.0);
                let keys = indexed
                    .into_iter()
                    .map(|v| v.1)
                    .chain(values.keys().filter(|key| array_index(key).is_none()))
                    .collect::<Vec<_>>();
                out.push('{');
                for (index, key) in keys.iter().enumerate() {
                    if index > 0 {
                        out.push(',')
                    }
                    if pretty {
                        out.push('\n');
                        indent(out, depth + 1)
                    }
                    out.push_str(&serde_json::to_string(key).expect("JSON key"));
                    out.push(':');
                    if pretty {
                        out.push(' ')
                    }
                    encode(&values[*key], out, pretty, depth + 1)
                }
                if pretty && !keys.is_empty() {
                    out.push('\n');
                    indent(out, depth)
                }
                out.push('}')
            }
        }
    }
    let mut output = String::new();
    encode(value, &mut output, pretty, 0);
    output
}
