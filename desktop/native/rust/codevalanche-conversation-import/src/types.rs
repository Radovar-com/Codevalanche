use crate::JsString;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMessage {
    pub role: String,
    pub text: JsString,
    pub created_at: String,
    pub external_id: JsString,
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
}
