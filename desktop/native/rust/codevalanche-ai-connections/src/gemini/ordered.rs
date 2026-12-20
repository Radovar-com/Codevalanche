//! `JSON.stringify` of an error body in the order the object was built: the SDK
//! puts the text of a failed call's body (as parsed, or as it builds one for a
//! body that is not JSON) in its error message, and the shared `Value` keeps its
//! keys sorted.
use crate::configured::ojson::{parse, write_string, J};
use serde_json::Value;

fn write(out: &mut String, value: &J) {
    match value {
        J::Null => out.push_str("null"),
        J::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        J::Num(number) => {
            let mut number = Value::from(*number);
            crate::json_compat::round_finite(&mut number);
            out.push_str(&crate::json_compat::stringify(&number));
        }
        J::Str(text) => write_string(out, text),
        J::Arr(items) => {
            out.push('[');
            for (at, item) in items.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write(out, item);
            }
            out.push(']');
        }
        J::Obj(_) => {
            out.push('{');
            for (at, (key, item)) in value.entries().into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write(out, item);
            }
            out.push('}');
        }
    }
}

/// A JSON body as `JSON.stringify(JSON.parse(body))` writes it (`None` when it does not parse).
pub(super) fn restringify(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let parsed = parse(text.strip_prefix('\u{feff}').unwrap_or(&text))?;
    let mut out = String::new();
    write(&mut out, &parsed);
    Some(out)
}

/// The body the SDK builds for a failed call whose answer is not JSON.
pub(super) fn plain_error(text: &str, status: u16, name: &str) -> String {
    let mut out = String::from("{\"error\":{\"message\":");
    write_string(&mut out, text);
    out.push_str(&format!(",\"code\":{status},\"status\":"));
    write_string(&mut out, name);
    out.push_str("}}");
    out
}
