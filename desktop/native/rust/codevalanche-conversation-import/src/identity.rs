pub use crate::normalize::title_from_text;
use crate::JsString;
use sha2::{Digest, Sha256};

pub(crate) fn digest40(value: impl AsRef<[u8]>) -> String {
    let hash = Sha256::digest(value.as_ref());
    hash[..20]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
fn ambiguous(id: &JsString) -> bool {
    let units = id.units();
    units.contains(&0)
        || units
            .windows(2)
            .rposition(|pair| pair == [b'#' as u16, b'g' as u16])
            .is_some_and(|i| {
                i + 2 < units.len() && units[i + 2..].iter().all(|c| (48..=57).contains(c))
            })
}
pub fn conversation_key(source: &str, id: impl Into<JsString>) -> JsString {
    let mut result = JsString::from(format!("{source}:"));
    result.push(&id.into());
    result
}
pub fn idempotency_key(
    source: &str,
    id: impl Into<JsString>,
    generation: u32,
    version: Option<u8>,
) -> JsString {
    let id = id.into();
    if version != Some(1) && (generation > 1 || ambiguous(&id)) {
        return format!(
            "conversation-import-v2:[{},{},{}]",
            JsString::from(source).to_json(),
            id.to_json(),
            generation
        )
        .into();
    }
    let mut result = JsString::from(format!("conversation-import:{source}:"));
    result.push(&id);
    if generation > 1 {
        result.push_str(&format!("#g{generation}"));
    }
    result
}
pub fn message_id(
    source: &str,
    conversation: impl Into<JsString>,
    message: impl Into<JsString>,
    generation: u32,
    version: Option<u8>,
) -> String {
    let conversation = conversation.into();
    let message = message.into();
    if version != Some(1)
        && (generation > 1 || ambiguous(&conversation) || message.contains_ascii(0))
    {
        let tuple = format!(
            "[{},{},{},{}]",
            JsString::from(source).to_json(),
            conversation.to_json(),
            generation,
            message.to_json()
        );
        return format!("imported-v2-{source}-{}", digest40(tuple));
    }
    let mut input = JsString::from(format!("{source}\0"));
    input.push(&conversation);
    if generation > 1 {
        input.push_str(&format!("#g{generation}"));
    }
    input.push_str("\0");
    input.push(&message);
    format!("imported-{source}-{}", digest40(input.to_utf8_lossy()))
}
pub fn is_import_message_id(id: &str) -> bool {
    id.starts_with("imported-")
}
