//! Incremental masking of known literal values in human text only. Protocol
//! envelopes and native authority remain the caller's original structures.
use std::sync::Arc;

pub struct KnownTextStream {
    known: Arc<[String]>,
    pending: String,
}
impl KnownTextStream {
    pub fn new(known: Vec<String>) -> Self {
        Self::shared(known.into())
    }
    pub fn shared(known: Arc<[String]>) -> Self {
        Self {
            known,
            pending: String::new(),
        }
    }
    pub fn push(&mut self, text: &str, finish: bool) -> String {
        self.pending.push_str(text);
        for secret in self.known.iter().filter(|s| !s.is_empty()) {
            self.pending = self.pending.replace(secret, "[REDACTED]");
        }
        // The same bounded suffix rule already used by Pi/Muse/OpenCode:
        // don't publish the start of a value until the next chunk disambiguates it.
        let mut keep = 0;
        if !finish {
            for secret in self.known.iter().filter(|s| !s.is_empty()) {
                let most = secret.len().saturating_sub(1).min(self.pending.len());
                for size in (1..=most).rev() {
                    if secret.is_char_boundary(size) && self.pending.ends_with(&secret[..size]) {
                        keep = keep.max(size);
                        break;
                    }
                }
            }
        }
        let at = self.pending.len() - keep;
        let held = self.pending.split_off(at);
        std::mem::replace(&mut self.pending, held)
    }
}
pub fn complete(text: &str, known: &[String]) -> String {
    known
        .iter()
        .filter(|s| !s.is_empty())
        .fold(text.to_owned(), |text, secret| {
            text.replace(secret, "[REDACTED]")
        })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn n10_g3b_known_text_masks_every_unicode_split_and_preserves_other_text() {
        let secret = "private-💰\nvalue";
        for at in (0..=secret.len()).filter(|n| secret.is_char_boundary(*n)) {
            let mut stream = KnownTextStream::new(vec![secret.into()]);
            let mut shown = stream.push(&format!("before {}", &secret[..at]), false);
            shown.push_str(&stream.push(&format!("{} after", &secret[at..]), true));
            assert_eq!(shown, "before [REDACTED] after");
        }
    }
    #[test]
    fn n10_g3b_known_text_empty_values_do_not_change_output() {
        let mut s = KnownTextStream::new(vec![String::new()]);
        assert_eq!(s.push("stdout success 1", true), "stdout success 1");
    }
    #[test]
    fn n10_g3b_known_text_flushes_an_unmatched_prefix() {
        let mut s = KnownTextStream::new(vec!["abcdef".into()]);
        assert_eq!(s.push("abc", false), "");
        assert_eq!(s.push("", true), "abc");
    }
}

/// Versioned wire/control fields (not work data).
fn metadata_key(key: &str) -> bool {
    matches!(
        key,
        "id" | "kind"
            | "type"
            | "subtype"
            | "format"
            | "schema"
            | "source"
            | "method"
            | "role"
            | "status"
            | "model"
            | "modelId"
            | "name"
            | "tool_name"
            | "toolName"
    ) || key.ends_with("Id")
        || key.ends_with("_id")
}
/// Fields whose whole subtree is work data (text rule throughout).
fn opaque_key(key: &str) -> bool {
    matches!(
        key,
        "input" | "output" | "arguments" | "result" | "body" | "text" | "message" | "reason" | "answer"
    )
}
/// The known values a protocol field is checked against with the substring
/// rule: long enough (12+ characters) that a match is the value itself, not
/// a protocol word such as `complete` (8), `in_progress` (11), `dev` or `1`
/// (RV4 R-N1; 8 would still break `completed` for the value `complete`).
const PROTOCOL_SUBSTRING_MIN: usize = 12;
/// A protocol field's value, masked whole: a known value equal to it masks
/// it; a long known value is masked anywhere in it; a short one inside a
/// longer protocol word (`completed`, `item_12`) leaves it as it is.
fn protocol_value(value: &serde_json::Value, known: &[String]) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(s) => {
            if known.iter().any(|k| !k.is_empty() && k == s) {
                return Value::String("[REDACTED]".into());
            }
            Value::String(known.iter().filter(|k| k.chars().count() >= PROTOCOL_SUBSTRING_MIN).fold(s.clone(), |s, k| s.replace(k.as_str(), "[REDACTED]")))
        }
        Value::Array(a) => Value::Array(a.iter().map(|v| protocol_value(v, known)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), protocol_value(v, known))).collect()),
        other => other.clone(),
    }
}
/// Text rule: every known value is masked wherever it appears.
fn text_data(value: &serde_json::Value, known: &[String]) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(s) => Value::String(complete(s, known)),
        Value::Array(a) => Value::Array(a.iter().map(|v| text_data(v, known)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), text_data(v, known))).collect()),
        other => other.clone(),
    }
}
/// The public copy of a native structure. No known value is passed on (n10
/// G3b privacy): text has every known value masked; a protocol field is
/// masked when a known value equals it or a long one (12+) is inside it
/// (RV4 R-N1). Keys and non-string values are kept. Callers must
/// execute/route from the untouched original, never this projection.
pub fn native_data(value: &serde_json::Value, known: &[String]) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(s) => Value::String(complete(s, known)),
        Value::Array(a) => Value::Array(a.iter().map(|v| native_data(v, known)).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, v)| {
                    let shown = if metadata_key(k) {
                        protocol_value(v, known)
                    } else if opaque_key(k) {
                        text_data(v, known)
                    } else {
                        native_data(v, known)
                    };
                    (k.clone(), shown)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}
#[cfg(test)]
mod protocol_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn n10_g3b_private_values_are_data_not_protocol_discriminators() {
        // n10 G3b privacy: the original keeps its protocol words for parsing
        // and routing; the public copy never shows a known value, not even in
        // a protocol field (as before G3b).
        let raw = json!({"type":"stdout","status":"success","itemId":"1","text":"stdout success 1","output":{"status":"success"}});
        let masked = native_data(&raw, &["stdout".into(), "success".into(), "1".into()]);
        assert_eq!(masked["type"], "[REDACTED]");
        assert_eq!(masked["status"], "[REDACTED]");
        assert_eq!(masked["itemId"], "[REDACTED]");
        assert_eq!(masked["text"], "[REDACTED] [REDACTED] [REDACTED]");
        assert_eq!(masked["output"]["status"], "[REDACTED]");
        assert_eq!(raw["type"], "stdout");
        assert_eq!(raw["status"], "success");
        assert_eq!(raw["itemId"], "1");
        assert_eq!(raw["text"], "stdout success 1");
    }
}

/// A per-run public projection. Buffer partial literal values independently
/// for each native data field; protocol fields are masked whole. Every value
/// passed on has the known values masked; the original is untouched.
pub struct KnownDataStream {
    known: Arc<[String]>,
    streams: std::collections::BTreeMap<String, KnownTextStream>,
}
impl KnownDataStream {
    pub fn new(known: Vec<String>) -> Self {
        Self {
            known: known.into(),
            streams: Default::default(),
        }
    }
    pub fn project(&mut self, value: &serde_json::Value) -> serde_json::Value {
        self.walk(value, "", false)
    }
    fn walk(&mut self, value: &serde_json::Value, path: &str, opaque: bool) -> serde_json::Value {
        use serde_json::Value;
        match value {
            Value::String(text) => Value::String(
                self.streams
                    .entry(path.to_owned())
                    .or_insert_with(|| KnownTextStream::shared(self.known.clone()))
                    .push(text, false),
            ),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| self.walk(v, &format!("{path}/{i}"), opaque))
                    .collect(),
            ),
            Value::Object(object) => {
                let identity = ["id", "itemId", "item_id", "index"]
                    .iter()
                    .filter_map(|key| object.get(*key))
                    .map(Value::to_string)
                    .collect::<Vec<_>>()
                    .join(":");
                Value::Object(
                    object
                        .iter()
                        .map(|(key, value)| {
                            let metadata = !opaque && metadata_key(key);
                            let data = opaque || opaque_key(key);
                            (
                                key.clone(),
                                if metadata {
                                    // A protocol field is one whole value: it
                                    // is masked at once, never held back for
                                    // the next frame (R-N1 rule).
                                    protocol_value(value, &self.known)
                                } else {
                                    self.walk(value, &format!("{path}/{identity}/{key}"), data)
                                },
                            )
                        })
                        .collect(),
                )
            }
            other => other.clone(),
        }
    }
}

#[cfg(test)]
mod data_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn n10_g3b_public_data_masks_split_text_without_changing_native_metadata() {
        // The original is never changed; split text is still joined per item
        // (keyed by the original id); the public copy masks every known value,
        // protocol fields included (n10 G3b privacy).
        let mut stream =
            KnownDataStream::new(vec!["stdout".into(), "1".into(), "private-value".into()]);
        let mut shown = String::new();
        for part in ["private-", "value"] {
            let original = json!({"type":"stdout","itemId":"1","content":part});
            let frame = stream.project(&original);
            assert_eq!(frame["type"], "[REDACTED]");
            assert_eq!(frame["itemId"], "[REDACTED]");
            assert_eq!(original["type"], "stdout");
            assert_eq!(original["itemId"], "1");
            assert_eq!(original["content"], part);
            shown.push_str(frame["content"].as_str().unwrap());
        }
        assert_eq!(shown, "[REDACTED]");
    }
}

#[cfg(test)]
mod n10_g3b_redactare_tests {
    use super::*;
    use serde_json::json;
    /// n10 G3b privacy (B-2 sweep): a known value is masked wherever it sits
    /// in the public copy, protocol-shaped fields included (`type`, `status`,
    /// ids, names), as before G3b. Native parsing and routing read the
    /// untouched original, so the public copy never has to keep one.
    fn frame(secret: &str) -> serde_json::Value {
        json!({"type":"result","status":"error","error":{"type":secret,"message":secret},
            "id":secret,"itemId":secret,"name":secret,"tool_name":format!("x-{secret}-y"),
            "items":[{"kind":secret,"role":secret}],"model":secret})
    }
    #[test]
    fn n10_g3b_redactare_the_data_stream_masks_a_known_value_in_every_field() {
        let secret = "f1xtureOpaqueValue42";
        let mut stream = KnownDataStream::new(vec![secret.into()]);
        let shown = stream.project(&frame(secret)).to_string();
        assert!(!shown.contains(secret), "{shown}");
        let shown = serde_json::from_str::<serde_json::Value>(&shown).unwrap();
        assert_eq!(shown["type"], "result");
        assert_eq!(shown["status"], "error");
        assert_eq!(shown["error"]["type"], "[REDACTED]");
        assert_eq!(shown["tool_name"], "x-[REDACTED]-y");
    }
    #[test]
    fn n10_g3b_redactare_native_data_masks_a_known_value_in_every_field() {
        let secret = "f1xtureOpaqueValue42";
        let raw = frame(secret);
        let shown = native_data(&raw, &[secret.into()]);
        assert!(!shown.to_string().contains(secret), "{shown}");
        assert_eq!(shown["type"], "result");
        assert_eq!(shown["error"]["type"], "[REDACTED]");
        assert_eq!(raw["error"]["type"], secret, "the original stays untouched");
    }
    #[test]
    fn n10_g3b_redactare_a_whole_field_value_is_never_held_back() {
        // A field that is not streamed text must come out whole in the same
        // frame, even when it ends like the start of a known value.
        let mut stream = KnownDataStream::new(vec!["tail-secret".into()]);
        let shown = stream.project(&json!({"type":"result","status":"error","error":{"type":"bad-tail"}}));
        assert_eq!(shown["type"], "result");
        assert_eq!(shown["status"], "error");
    }
}

#[cfg(test)]
mod n10_g3b_redactare_rn1_tests {
    use super::*;
    use serde_json::json;
    /// RV4 R-N1: a short private value (`complete`, `dev`, `1`) masks a
    /// protocol field only when it is the whole value; a long one (12+
    /// characters) is masked anywhere in it. Text keeps the substring rule.
    fn frame(long: &str) -> serde_json::Value {
        json!({"type":"item.completed","status":"completed","kind":"dev-server","id":"item_12",
            "error":{"type":long,"code":format!("x-{long}")},"text":"completed dev 1"})
    }
    fn check(shown: &serde_json::Value, long: &str) {
        assert_eq!(shown["type"], "item.completed");
        assert_eq!(shown["status"], "completed");
        assert_eq!(shown["kind"], "dev-server");
        assert_eq!(shown["id"], "item_12");
        assert!(!shown.to_string().contains(long), "{shown}");
        assert_eq!(shown["text"], "[REDACTED]d [REDACTED] [REDACTED]");
    }
    fn known(long: &str) -> Vec<String> {
        vec!["complete".into(), "dev".into(), "1".into(), long.into()]
    }
    #[test]
    fn n10_g3b_redactare_rn1_short_values_keep_protocol_fields_in_native_data() {
        let long = "f1xtureOpaqueValue42";
        check(&native_data(&frame(long), &known(long)), long);
        assert_eq!(native_data(&json!({"status":"complete"}), &known(long))["status"], "[REDACTED]", "equal is masked");
    }
    #[test]
    fn n10_g3b_redactare_rn1_short_values_keep_protocol_fields_in_the_stream() {
        let long = "f1xtureOpaqueValue42";
        let mut stream = KnownDataStream::new(known(long));
        check(&stream.project(&frame(long)), long);
        assert_eq!(stream.project(&json!({"status":"complete"}))["status"], "[REDACTED]", "equal is masked");
    }
}
