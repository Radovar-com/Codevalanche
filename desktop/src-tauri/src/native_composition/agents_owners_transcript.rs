//! Production transcript adapter shared by the native owner and its store regressions.
use codevalanche_agent_runtime::{runtime::TranscriptWrite, AgentContext, AgentError, AgentResult};
use codevalanche_conversations::messages::{self, NativeSettlement, RuntimeMessageEvidence};
use serde_json::json;

fn store(ctx: &AgentContext) -> codevalanche_conversations::Context {
    let mut projects = ctx.projects.clone();
    if projects.now.is_empty() {
        projects.now = ctx.now.clone();
    }
    codevalanche_conversations::Context::new(projects)
}

/// The run's own verdict for the message it writes: the runtime passes its
/// replayed state with every transcript write, so no second reader is opened.
/// The state speaks the run kernel's vocabulary (`finished`, `failed`, ...);
/// the incumbent stamps only a failure on the desktop answer row
/// (`_runtimeTranscript.ts`: `state.status === "failed" ? { runStatus:
/// "failed" }`), every other run status stays unset.
struct WriteEvidence<'a>(&'a TranscriptWrite);
impl RuntimeMessageEvidence for WriteEvidence<'_> {
    fn recovery_only_if_missing(&self) -> bool {
        self.0.metadata["recoveredReplyOnlyIfMissing"] == true
    }
    fn committed_send_admission_key(&self) -> Option<&str> {
        if self.0.metadata["committedSendPrompt"] == true {
            self.0.metadata["sendAdmissionKey"].as_str()
        } else {
            None
        }
    }
    fn run_status(
        &self,
        _: &str,
        run_id: &str,
    ) -> codevalanche_conversations::Result<Option<String>> {
        Ok(
            (run_id == self.0.run_id && self.0.metadata["status"] == "failed")
                .then(|| "failed".to_owned()),
        )
    }
    fn terminal_settlement(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> codevalanche_conversations::Result<Option<NativeSettlement>> {
        Ok(None)
    }
}

pub fn message(ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<messages::Message> {
    let metadata = &write.metadata;
    let model = metadata["modelId"]
        .as_str()
        .unwrap_or("codevalanche-desktop-agent");
    let title = if write.role == "assistant" {
        model
    } else {
        metadata["title"].as_str().unwrap_or("Prompt")
    };
    let mut row = json!({
        "id": write.message_id,
        "conversationId": write.scope.conversation_id,
        "role": write.role,
        "title": title,
        "body": write.text,
        "createdAt": write.created_at,
        "modelId": model,
        "runId": write.run_id,
    });
    // SOL-24n 0014: a message steered into a running turn
    // (`desktop-run-steer:<run>:<message>`) is saved WITHOUT the run's id, as
    // the Studio's own copy is: the run is in the id. With it, the store keeps
    // one user row per run and the steer lost to the run's prompt, so the
    // owner's words never showed as his bubble once the chat was read again
    // (drum-14 on 1.1.74.15: a message sent while an agent's report opened the
    // Coordinator's turn). RETIRED HERE: `runId` on the steer row.
    if write.message_id.starts_with("desktop-run-steer:") {
        if let Some(fields) = row.as_object_mut() {
            fields.remove("runId");
        }
    }
    if let Some(origin) = metadata["promptOrigin"].as_str() {
        row["promptOrigin"] = json!(origin);
    }
    if write.role == "user" && metadata["promptOrigin"] == "harness_turn"
        && metadata["promptBodyKind"] == "harness_turn_fallback"
    {
        row["promptBodyKind"] = json!("harness_turn_fallback");
    }
    if write.role == "user" {
        if let Some(queue_row) = metadata["queueRowId"].as_str() {
            row["queueRowId"] = json!(queue_row);
        }
        if let Some(request) = metadata.get("attachmentRequest") {
            // Only the authorized native ledger supplies public summaries.
            // Never persist caller-supplied attachment metadata or file paths.
            let mut request = request.clone();
            request["runId"] = json!(write.run_id);
            let summaries = codevalanche_conversations::attachments::summaries_for_run(
                &store(ctx),
                &write.scope.workspace_id,
                &request,
            )?;
            if !summaries.is_empty() {
                row["attachments"] = json!(summaries);
            }
        }
    }
    serde_json::from_value(row).map_err(|_| {
        AgentError::new(
            500,
            "transcript_message_invalid",
            "transcript_message_invalid",
        )
    })
}

pub fn persist(ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()> {
    let message = message(ctx, write)?;
    let added = messages::append_runtime(
        &store(ctx),
        &write.scope.workspace_id,
        &write.scope.conversation_id,
        &[message],
        &WriteEvidence(write),
    )?;
    if write.metadata["recoveredReplyOnlyIfMissing"] == true && added.is_empty() {
        return Ok(());
    }
    // 1.1.36, bug 11: the model-written recap, on its own thread (never waited for).
    crate::native_composition::agents_recap::schedule(ctx, write);
    Ok(())
}
