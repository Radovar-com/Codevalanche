//! Conversation import authority. Readers finish validation before returning rows.
pub mod engine;
pub mod identity;
pub mod js_string;
mod json_value;
pub mod normalize;
pub mod reader;
mod reader_zip;
pub mod sink;
pub mod types;

pub use identity::{conversation_key, idempotency_key, is_import_message_id, message_id};
pub use js_string::JsString;
pub use normalize::{normalize_entry, title_from_text};
pub use reader::{
    read_export, read_export_counted, read_json, read_json_counted, ImportReadError, CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES,
};
pub use types::{ExternalConversation, ExternalMessage, SourceBranches};
