//! A delegated conversation remembers the selection of its own native run.
use codevalanche_conversations::{conversations, Context, Error, Result};
use serde_json::{json, Map, Value};

/// Save display/follow-up intent through the conversation's existing contract;
/// this grants no native permission and never changes the admitted run input.
pub(super) fn remember(ctx: &Context, workspace_id: &str, conversation_id: &str, input: &Value) -> Result<()> {
    let mut patch = Map::new();
    let choice = &input["modelChoice"];
    let effort = input.get("reasoningEffort").cloned().unwrap_or(Value::Null);
    if ["connectionId", "driverId", "modelId"].iter().all(|key| choice[*key].as_str().is_some_and(|value| !value.is_empty())) {
        patch.insert("modelPreference".into(), json!({"modelChoice":choice,"reasoningEffort":effort}));
        patch.insert("reasoningEffort".into(), effort);
    } else if let Some(model) = input["selectedModelId"].as_str().filter(|model| !model.is_empty()) {
        patch.insert("modelId".into(), json!(model));
        patch.insert("reasoningEffort".into(), effort);
    }
    if let Some(mode) = input["nativePermission"]["value"].as_str().filter(|mode| !mode.is_empty()) {
        patch.insert("permissionMode".into(), json!(mode));
    }
    if patch.is_empty() { return Ok(()) }
    let current = conversations::get(ctx, workspace_id, conversation_id)?
        .ok_or_else(|| Error::new(404, "conversation_not_found", "The delegated conversation is not available."))?;
    if patch.iter().all(|(key, value)| current.get(key) == Some(value)) { return Ok(()) }
    patch.insert("expectedUpdatedAt".into(), current["updatedAt"].clone());
    conversations::update(ctx, workspace_id, conversation_id, &Value::Object(patch))?;
    Ok(())
}
