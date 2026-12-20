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
    redaction::provider_lines(value, &[key.to_owned()])
}

/// `redactSecretLikePlainText(text, { policy: "provider", knownSecrets: [key] })`:
/// one text, so an assignment may span lines.
pub fn plain(value: &str, key: &str) -> String {
    redaction::provider_plain(value, &[key.to_owned()])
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
}
impl Boundary {
    pub fn new(key: &str) -> Self {
        let source = SecretStreamSource::default();
        let reader: Rc<dyn SecretStreamReader> = Rc::new(source.clone());
        Self { stream: SecretTextStream::new(reader, vec![key.to_owned()]), source }
    }
    /// Appends `text` to the answer and returns what is now safe to publish.
    pub fn push(&mut self, text: &str) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        let start = self.source.append(&units);
        String::from_utf16_lossy(&self.stream.push(start, &units))
    }
    pub fn finish(&mut self) -> String {
        String::from_utf16_lossy(&self.stream.finish())
    }
}
impl Drop for Boundary {
    fn drop(&mut self) {
        self.stream.release();
    }
}
