//! What is copied out of a conversation: its search index, its title in the
//! lists, an exported file. The transcript itself keeps the exact text, since a
//! message is sent again and a run resumed from it; a copy keeps no key.
use crate::messages::Message;
use codevalanche_agent_process::redaction;
use codevalanche_conversation_import::JsString;

/// The text with each key replaced, as an agent's answer is kept.
pub fn text(value: &str) -> String {
    redaction::answer(value)
}
pub(crate) fn wide(value: &JsString) -> JsString {
    let exact = String::from_utf16(value.units());
    let plain = exact.as_ref().map_or_else(|_| value.to_utf8_lossy(), Clone::clone);
    let masked = text(&plain);
    // Text that is not whole Unicode is copied as it is unless it has a key.
    if masked == plain { value.clone() } else { masked.as_str().into() }
}
/// A message as the search index keeps it: what a hit is found and shown by.
pub(crate) fn indexed(message: &Message) -> Message {
    let mut kept = Message { title: wide(&message.title), body: wide(&message.body), steer_segment_lead: None, ..message.clone() };
    kept.extra.retain(|name, _| name == "promptOrigin");
    kept
}
