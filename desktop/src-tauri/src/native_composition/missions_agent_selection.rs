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

/// The Coordinator keeps the model its turn ran on when its conversation has
/// none saved: without one it opens on the model last picked in any chat. A
/// saved choice is the owner's and is never replaced. `true`: written now.
pub(super) fn keep_first(ctx: &Context, workspace_id: &str, conversation_id: &str, input: &Value) -> Result<bool> {
    let choice = &input["modelChoice"];
    let effort = input.get("reasoningEffort").cloned().unwrap_or(Value::Null);
    let mut patch = Map::new();
    if choice["modelId"].as_str().is_some_and(|id| !id.is_empty()) || choice["kind"] == "agent_default" {
        patch.insert("modelPreference".into(), json!({"modelChoice":choice,"reasoningEffort":effort}));
    } else if let Some(model) = input["selectedModelId"].as_str().filter(|model| !model.is_empty()) {
        patch.insert("modelId".into(), json!(model));
    } else {
        return Ok(false);
    }
    let Some(current) = conversations::get(ctx, workspace_id, conversation_id)? else { return Ok(false) };
    if has_model(&current) {
        return Ok(false);
    }
    patch.insert("reasoningEffort".into(), effort);
    patch.insert("expectedUpdatedAt".into(), current["updatedAt"].clone());
    conversations::update(ctx, workspace_id, conversation_id, &Value::Object(patch))?;
    Ok(true)
}

/// The owner's turn on Automatic replaces the model a restart chose, as a turn
/// on another model does. It names none, so it is told apart by its choice.
/// Never refuses the turn.
pub(super) fn automatic_replaces_a_restart(engine: &codevalanche_missions::Missions, workspace_id: &str, conversation_id: &str, input: &Value) {
    if input["modelChoice"]["kind"] != "agent_default" || input.get("selectedModelId").is_some() { return }
    if let Err(error) = engine.coordinator_on_automatic(workspace_id, conversation_id) {
        eprintln!("missions_coordinator_automatic_unwritten workspace={workspace_id} code={}", error.code);
    }
}

/// Whether the conversation has a model of its own saved.
pub(super) fn has_model(conversation: &Value) -> bool {
    conversation["modelPreference"].is_object() || conversation["modelId"].as_str().is_some_and(|id| !id.trim().is_empty())
}

/// The Coordinator's model is its own: a turn of a conversation with none saved
/// saves the one it runs on, so a model picked in another chat never moves it.
pub(super) fn keep_coordinator_model(projects: &codevalanche_projects::ProjectsContext, scope_workspace: &str, conversation_id: &str, input: &Value) {
    let conversations = codevalanche_conversations::Context::new(projects.clone());
    if let Err(error) = keep_first(&conversations, scope_workspace, conversation_id, input) {
        // The turn runs on its model all the same; the next one tries again.
        eprintln!("missions_coordinator_model_unwritten workspace={scope_workspace} code={}", error.code);
    }
}
