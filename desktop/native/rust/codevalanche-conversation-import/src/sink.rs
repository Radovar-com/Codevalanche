//! Storage belongs to the caller. Implementations must preserve stable creation
//! keys and idempotent message IDs, including when retrying a partially appended import.
use crate::JsString;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkspace {
    pub name: JsString,
    pub template_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversation {
    pub workspace_id: String,
    pub title: JsString,
    pub idempotency_key: JsString,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_from_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CreatedConversation {
    pub id: String,
    pub title: JsString,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportMessage {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub title: JsString,
    pub body: JsString,
    pub created_at: String,
    pub model_id: JsString,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredMessage {
    pub id: String,
    pub role: String,
    pub body: JsString,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImportAppend {
    Appended,
    MirrorClaimed,
}

pub trait ImportSink {
    /// Whose projects these are, where one saved state serves several accounts.
    fn account(&self) -> Option<&str> {
        None
    }
    /// The project is there, but belongs to an account that is not signed in.
    fn waits_for_another_account(&self, _workspace_id: &str) -> bool {
        false
    }
    fn workspace_exists(&mut self, workspace_id: &str) -> Result<bool, String>;
    fn create_workspace(&mut self, input: &CreateWorkspace) -> Result<String, String>;
    /// Include archived conversations; a deleted or missing conversation is false.
    fn conversation_live(
        &mut self,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<bool, String>;
    fn create_conversation(
        &mut self,
        input: &CreateConversation,
    ) -> Result<CreatedConversation, String>;
    fn list_messages(
        &mut self,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<Vec<StoredMessage>, String>;
    /// Append at most twenty messages in source order. IDs are deterministic.
    /// Check for local messages in the same transaction as the write. A
    /// claimed mirror receives no upstream rows from this batch.
    fn append_messages(
        &mut self,
        workspace_id: &str,
        conversation_id: &str,
        messages: &[ImportMessage],
    ) -> Result<ImportAppend, String>;
}
