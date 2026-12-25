//! The prompts a Send left in a conversation and no run projected yet, by scope.
use super::{AgentResult, HashMap, Index, RuntimeStore, Value};

pub(super) type SendPromptScope = [String; 4];
pub(super) type SendPromptIndex = HashMap<SendPromptScope, Vec<String>>;

pub(super) fn studio_send_scope(start: &Value) -> Option<SendPromptScope> {
    if start.get("studioSendV1").is_none() {
        return None;
    }
    let binding = &start["nativeRunBinding"];
    let workspace = &start["workspace"];
    Some([binding["tenantId"].as_str()?.into(), binding["userId"].as_str()?.into(),
        workspace["id"].as_str()?.into(), workspace["conversationId"].as_str()?.into()])
}

fn send_prompt_index(index: &mut Index) -> &mut SendPromptIndex {
    let runs = &index.runs;
    index.send_prompts.get_or_insert_with(|| {
        let mut pending = SendPromptIndex::new();
        for (id, run) in runs {
            if let Some(scope) = run.summary.get("sendPromptScope") {
                if let Ok(scope) = serde_json::from_value::<SendPromptScope>(scope.clone()) {
                    pending.entry(scope).or_default().push(id.clone());
                }
            }
        }
        pending
    })
}

impl RuntimeStore {
    pub(crate) fn pending_send_prompts(&self, scope: SendPromptScope) -> AgentResult<Vec<String>> {
        let mut index = self.lock()?;
        let pending = send_prompt_index(&mut index).get(&scope).cloned().unwrap_or_default();
        if !pending.is_empty() {
            self.require_verified()?;
        }
        Ok(pending)
    }

    pub(crate) fn send_prompt_projected(&self, scope: SendPromptScope, id: &str) -> AgentResult<()> {
        let mut index = self.lock()?;
        let pending = send_prompt_index(&mut index);
        if let Some(runs) = pending.get_mut(&scope) {
            runs.retain(|run| run != id);
            if runs.is_empty() {
                pending.remove(&scope);
            }
        }
        Ok(())
    }
}
