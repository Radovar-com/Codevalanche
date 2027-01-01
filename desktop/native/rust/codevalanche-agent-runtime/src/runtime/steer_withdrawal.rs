//! A message the agent took into its running turn and gave back unread when the
//! person pressed Stop. It never ran, so it is not a sent message any more: it
//! waits in the conversation's queue, in sight, and only "Send" starts it.
use super::transitions::{fail, text};
use super::*;
use crate::{peers, workspace::queue};
use codevalanche_projects::registry;

/// The queue row's key names the sent message it was, so the chat never shows
/// the two together.
pub const WITHDRAWN_KEY_PREFIX: &str = "steer-withdrawn:";
fn sent_message_id(run_id: &str, message_id: &str) -> String {
    format!("desktop-run-steer:{run_id}:{message_id}")
}

impl NativeRuntime {
    /// The queue row a message is steered from keeps its own choices and
    /// references, should the agent give the message back.
    pub(super) fn note_steer_source(&self, run_id: &str, message_id: &str, payload: &Value) {
        if let Ok(mut sources) = self.steer_sources.lock() {
            sources.insert((run_id.to_owned(), message_id.to_owned()), payload.clone());
        }
    }
    pub(super) fn drop_steer_source(&self, run_id: &str, message_id: &str) {
        if let Ok(mut sources) = self.steer_sources.lock() {
            sources.remove(&(run_id.to_owned(), message_id.to_owned()));
        }
    }
    pub(super) fn steer_was_withdrawn(&self, run_id: &str, message_id: &str) -> bool {
        self.steer_bindings
            .lock()
            .is_ok_and(|b| b.get(&(run_id.to_owned(), message_id.to_owned())).is_some_and(|b| b.withdrawn))
    }
    /// Takes the message's sent row away. Whoever writes that row looks at
    /// `steer_was_withdrawn` after writing, so the later of the two removes it.
    pub(super) fn forget_sent_steer(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str, message_id: &str) -> AgentResult<()> {
        self.services.conversations.forget(ctx, scope, &sent_message_id(run_id, message_id))
    }

    /// Queue first: from here on the message is always in at least one place.
    /// Returns the run whose record should say so, when that is still open.
    pub(super) fn restore_withdrawn_steer(&self, ctx: &AgentContext, current_run: &str, message_id: &str) -> AgentResult<String> {
        let (run_id, scope, message, attachments) = {
            let bindings = self.steer_bindings.lock().map_err(|_| fail("run_owner_poisoned"))?;
            // Claude's late answer can arrive in the turn after the stopped one.
            let found = bindings
                .get_key_value(&(current_run.to_owned(), message_id.to_owned()))
                .or_else(|| bindings.iter().find(|((_, id), _)| id == message_id));
            let Some(((run, _), binding)) = found else { return Err(fail("steer_withdrawal_unknown")) };
            (run.clone(), binding.scope.clone(), binding.message.clone(), binding.queue_attachments.clone())
        };
        let (workspace, conversation) = (text(&scope["workspaceId"]), text(&scope["conversationId"]));
        let hint = registry::read_manifest_raw(&ctx.projects, workspace)?;
        ctx.projects.authorize_workspace(&hint, "workspace.edit")?;
        let manifest = registry::get(&ctx.projects, workspace)?;
        let source = self
            .steer_sources
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(&(run_id.clone(), message_id.to_owned()))
            .cloned();
        let template = match source {
            // A row meant for the start of that run is an ordinary message now.
            Some(mut payload) => {
                if let Some(fields) = payload.as_object_mut() {
                    fields.shift_remove("startupSteer");
                }
                payload
            }
            None => peers::service::wake_template(self.state_unchecked(&run_id)?.logic_view())
                .ok_or_else(|| fail("steer_withdrawal_selection_unavailable"))?,
        };
        let id = sent_message_id(&run_id, message_id);
        // A new identity: the old one already has an accepted delivery receipt.
        let mut payload = peers::turn::payload(&template, &format!("back_{}", &sha256_text(&id)[..40]), conversation, &message, &self.clock.now());
        if !template["attachments"].is_null() {
            payload["attachments"] = template["attachments"].clone();
        }
        if !attachments.is_empty() {
            payload["attachmentBatchId"] = attachments[0]["batchId"].clone();
            payload["attachments"] = json!(attachments);
        }
        let (payload, _) = peers::turn::accepted(payload).ok_or_else(|| fail("steer_withdrawal_selection_unavailable"))?;
        self.queue_withdrawn(ctx, &manifest, conversation, &payload, &format!("{WITHDRAWN_KEY_PREFIX}{id}"))?;

        if let Some(binding) = self
            .steer_bindings
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(&(run_id.clone(), message_id.to_owned()))
        {
            binding.withdrawn = true;
        }
        self.drop_steer_source(&run_id, message_id);
        let scope = self.services.conversations.read_scope(ctx, workspace, Some(conversation), None)?;
        self.forget_sent_steer(ctx, &scope, &run_id, message_id)?;
        Ok(run_id)
    }

    fn queue_withdrawn(&self, ctx: &AgentContext, manifest: &Value, conversation: &str, payload: &Value, key: &str) -> AgentResult<()> {
        for _ in 0..8 {
            let current = queue::read(&ctx.projects, manifest, conversation)?;
            let intent = json!({"kind":"restore_steer","expectedGeneration":current["queueGeneration"],"expectedSequence":current["sequence"],
                "idempotencyKey":key,"payload":payload});
            match queue::apply(&ctx.projects, manifest, conversation, &intent, self) {
                Ok(_) => return Ok(()),
                Err(error) if error.code == "prompt_queue_refusal" && ["stale_generation", "stale_sequence"].contains(&error.message.as_str()) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Err(fail("steer_withdrawal_queue_busy"))
    }

    /// The run's own record: its steps and its handed-over history leave the
    /// message out. A run already closed keeps what it has.
    pub(super) fn record_steer_withdrawn(&self, run_id: &str, tool: &Value, message_id: &str, now: &str) -> AgentResult<()> {
        let record = codevalanche_claude_adapter::steer_withdrawn_envelope(run_id, message_id, now);
        let mut payload = super::execution::identity(tool);
        payload["chunk"] = json!(format!("{record}\n"));
        self.commit_tool(run_id, "tool.stdout", &payload, now)?;
        self.commit(run_id, "evidence.added", &json!({"kind":"artifact","toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"content":record.to_string()}), now)?;
        Ok(())
    }
}
