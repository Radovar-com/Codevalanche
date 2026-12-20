//! The native stores behind FN-3's request preparers
//! (`runtime::native_preparers`): FN-4's chat attachment ledger for #140's
//! pasted text (`readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun`,
//! `resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun`, which
//! consumes what it resolves for the run) and FN-4's conversation and message
//! store for the side chat note (`readSideChat` in `_sideChatNote.ts`).
use codevalanche_agent_runtime::{
    runtime::{native_preparers::{PastedTextReader, SideChatRead}, RunScope},
    AgentContext,
};
use codevalanche_conversations::{attachments, conversations, messages};
use serde_json::{json, Value};

/// FN-4's store context for a request the ingress already admitted.
pub fn store(ctx: &AgentContext) -> codevalanche_conversations::Context {
    let mut projects = ctx.projects.clone();
    if projects.now.is_empty() {
        projects.now = ctx.now.clone();
    }
    codevalanche_conversations::Context::new(projects)
}

/// The run's workspace ledger, read and consumed as the incumbent does.
pub struct ShellPastedText {
    pub conversations: codevalanche_conversations::Context,
    pub workspace_id: String,
}
impl ShellPastedText {
    pub fn new(ctx: &AgentContext, scope: &RunScope) -> Self {
        Self { conversations: store(ctx), workspace_id: scope.workspace_id.clone() }
    }
    fn body(batch_id: Option<&str>, ids: &[String], run_id: &str) -> Value {
        json!({"attachmentIds":ids,"runId":run_id,"batchId":batch_id})
    }
}
impl PastedTextReader for ShellPastedText {
    fn summaries(&self, batch_id: Option<&str>, ids: &[String], run_id: &str) -> Result<Vec<Value>, ()> {
        attachments::summaries_for_run(&self.conversations, &self.workspace_id, &Self::body(batch_id, ids, run_id)).map_err(|_| ())
    }
    fn bytes(&self, batch_id: Option<&str>, ids: &[String], run_id: &str) -> Result<Vec<(String, Vec<u8>)>, ()> {
        let resolved = attachments::resolve_for_run(&self.conversations, &self.workspace_id, &Self::body(batch_id, ids, run_id)).map_err(|_| ())?;
        Ok(resolved
            .into_iter()
            .map(|row| (row.attachment["id"].as_str().unwrap_or("").to_owned(), row.bytes))
            .collect())
    }
}

/// `readSideChat`: the conversation, then (only for a side chat with a
/// source) the source's title, which may fail on its own, and the side chat's
/// message rows.
pub fn read_side_chat(ctx: &AgentContext, workspace_id: &str, conversation_id: &str) -> Result<SideChatRead, ()> {
    let store = store(ctx);
    let conversation = conversations::get(&store, workspace_id, conversation_id).map_err(|_| ())?;
    let source = conversation
        .as_ref()
        .filter(|row| row["sideChat"] == true)
        .and_then(|row| row["forkedFromConversationId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned));
    let Some(source) = source else {
        return Ok(SideChatRead { conversation, source_title: None, messages: vec![] });
    };
    let source_title = conversations::get(&store, workspace_id, &source)
        .ok()
        .flatten()
        .and_then(|row| row["title"].as_str().map(str::to_owned));
    let messages = messages::list(&store, workspace_id, conversation_id)
        .map_err(|_| ())?
        .iter()
        .map(|row| serde_json::to_value(row).map_err(|_| ()))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SideChatRead { conversation, source_title, messages })
}
