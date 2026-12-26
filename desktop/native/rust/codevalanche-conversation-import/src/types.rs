use crate::JsString;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMessage {
    pub role: String,
    pub text: JsString,
    pub created_at: String,
    pub external_id: JsString,
    /// Alternate line of a matched Codex event/response pair. Only the
    /// parser can supply it. Neither source JSON nor saved state carries it.
    #[serde(skip)]
    pub paired_external_id: Option<JsString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<JsString>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalConversation {
    pub source_id: String,
    pub external_id: JsString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_external_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_message_ids: Option<Vec<JsString>>,
    pub title: JsString,
    pub project_dir: Option<JsString>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub messages: Vec<ExternalMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<JsString>,
    /// Only for a source that keeps every branch of a conversation.
    #[serde(skip)]
    pub branches: Option<SourceBranches>,
}
/// The messages of a source tree, hidden ones included.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SourceBranches {
    /// From the first message to the open one, then everything that follows it.
    pub active: Vec<JsString>,
    /// The other answers, and what was written after them.
    pub other: Vec<JsString>,
}
