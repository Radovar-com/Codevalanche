//! The redaction a cloud answer passes through before it leaves the provider:
//! `redactSecretLikeStructure` / `redactSecretLikePlainText` with the provider
//! policy and the run's own key as a known secret, and the owner-policy text
//! stream that guards what is published while an answer is still arriving.
//! The rules are `codevalanche-agent-process`'s ports of the shared decoded-text
//! redaction (`provider_lines`, `provider_plain`).
use codevalanche_agent_process::{
    redaction,
    secret_stream::{SecretStreamReader, SecretStreamSource, SecretTextStream},
};
use serde_json::Value;
use std::rc::Rc;

/// `redactSecretLikeJsonLines(text, { policy: "provider", knownSecrets: [key] })`.
pub fn lines(value: &str, key: &str) -> String {
    redaction::known_forms(&redaction::provider_lines(value, &[key.to_owned()]))
}

/// `redactSecretLikePlainText(text, { policy: "provider", knownSecrets: [key] })`:
/// one text, so an assignment may span lines.
pub fn plain(value: &str, key: &str) -> String {
    redaction::known_forms(&redaction::provider_plain(value, &[key.to_owned()]))
}

/// `redactSecretLikeStructure(value, { policy: "provider", knownSecrets: [key] })`:
/// every string, nothing else (no key rule).
pub fn structure(value: &Value, key: &str) -> Value {
    match value {
        Value::String(text) => Value::String(lines(text, key)),
        Value::Array(items) => Value::Array(items.iter().map(|item| structure(item, key)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(name, item)| (name.clone(), structure(item, key))).collect()),
        other => other.clone(),
    }
}

/// `CodevalancheSecretTextStream` over the answer so far (UTF-16, as the
/// reference measures it): what may be published of text still arriving.
pub struct Boundary {
    source: SecretStreamSource,
    stream: SecretTextStream,
    /// Signed tokens, `Bearer` and URL passwords, which `stream` does not know.
    forms: redaction::FormsStream,
}
impl Boundary {
    pub fn new(key: &str) -> Self {
        let source = SecretStreamSource::default();
        let reader: Rc<dyn SecretStreamReader> = Rc::new(source.clone());
        Self { stream: SecretTextStream::new(reader, vec![key.to_owned()]), source, forms: Default::default() }
    }
    /// Appends `text` to the answer and returns what is now safe to publish.
    pub fn push(&mut self, text: &str) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        let start = self.source.append(&units);
        let safe = String::from_utf16_lossy(&self.stream.push(start, &units));
        self.forms.push(&safe)
    }
    pub fn finish(&mut self) -> String {
        let rest = String::from_utf16_lossy(&self.stream.finish());
        self.forms.push(&rest) + &self.forms.flush()
    }
}
impl Drop for Boundary {
    fn drop(&mut self) {
        self.stream.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cloud_answer_shows_no_key_wherever_it_is_cut() {
        let body = "aB3xQ9mK2pL7vR4t".repeat(6);
        let telling = &body[16..30];
        for secret in [
            "opaque-connection-key-of-the-run".to_owned(),
            format!("sk-proj-{}", &body[..64]),
            format!("eyJ{}.eyJ{}.{}", &body[..30], &body[..30], &body[..40]),
            format!("Bearer {}", &body[..48]),
            format!("https://robot:{}@git.example.test/x", &body[..32]),
        ] {
            let text = format!("Here it is: {secret}\nand all done.");
            for cut in 1..text.len() {
                let mut boundary = Boundary::new("opaque-connection-key-of-the-run");
                let shown = boundary.push(&text[..cut]) + &boundary.push(&text[cut..]) + &boundary.finish();
                assert!(!shown.contains(telling) && !shown.contains("connection-key"), "cut at {cut}: {shown}");
                assert!(shown.starts_with("Here it is: ") && shown.ends_with("\nand all done."), "cut at {cut}: {shown}");
            }
            for kept in [lines(&text, "opaque-connection-key-of-the-run"), plain(&text, "opaque-connection-key-of-the-run")] {
                assert!(!kept.contains(telling) && !kept.contains("connection-key"), "{kept}");
            }
        }
    }
}
