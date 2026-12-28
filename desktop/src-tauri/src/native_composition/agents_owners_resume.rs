//! A new conversation can carry text from an old one without acquiring its
//! native session, permissions, files or transcript. Read the old journal in
//! its own scope through the ordinary cross-model handoff reader, once.
use super::*;
use codevalanche_agent_runtime::ports::ModelChoice;

pub(super) fn include_source(
    history: &mut Value,
    sources: &ShellHandoffSources,
    scope: &RunScope,
    choice: &ModelChoice,
    window: &handoff_window::WindowSources,
) -> AgentResult<()> {
    let unavailable = || refuse(409, "conversation_history_unavailable");
    let own = history["messages"].as_array().ok_or_else(unavailable)?;
    // A subsequent turn belongs to the new conversation, even after the
    // source was archived, edited or deleted. A refused start can retry.
    if own.iter().any(|row| row["nativeAccepted"] == true && row["role"] == "user") {
        return Ok(());
    }
    let child = sources.conversation()?.ok_or_else(unavailable)?;
    let source = child["forkedFromConversationId"].as_str().ok_or_else(unavailable)?;
    let run = child["forkedFromRunId"].as_str().ok_or_else(unavailable)?;
    let through = child["forkedFromMessageId"].as_str().ok_or_else(unavailable)?;
    if source.is_empty() || source == scope.conversation_id || child["id"] != scope.conversation_id
        || child["workspaceId"] != scope.workspace_id || run.is_empty()
        || through != format!("desktop-run-assistant:{run}") || choice.harness_id != "claude-code"
    {
        return Err(unavailable());
    }
    let old_sources = ShellHandoffSources {
        conversations: sources.conversations.clone(),
        workspace_id: sources.workspace_id.clone(),
        conversation_id: source.into(),
        through_message: Some(through.into()),
        journal: sources.journal.clone(),
    };
    let old_scope = RunScope { conversation_id: source.into(), ..scope.clone() };
    // Deliberately non-recursive, even if the old chat was itself a continuation.
    let old = own_history(&old_sources, &old_scope, choice, None, window)?;
    let rows = old["messages"].as_array().ok_or_else(unavailable)?;
    let destination = json!({"harnessId":choice.harness_id,"driverId":choice.driver_id,"connectionId":choice.connection_id});
    if !rows.iter().any(|row| row["id"] == through && row["runId"] == run && row["role"] == "assistant"
        && row["nativeAccepted"] == true && row["destination"] == destination)
    {
        return Err(unavailable());
    }
    let mut prior = Vec::new();
    for row in rows {
        if row["nativeAccepted"] != true || row["source"] == "material" || row["source"] == "dispatch"
            || !matches!(row["role"].as_str(), Some("assistant" | "user"))
            || row["body"].as_str().is_none_or(|body| body.trim().is_empty())
        {
            continue;
        }
        prior.push(json!({
            "id":row["id"], "runId":row["runId"], "createdAt":row["createdAt"],
            "body":row["body"], "role":row["role"], "changedPaths":row["changedPaths"],
            "nativeAccepted":true, "destination":row["destination"]
        }));
    }
    if !prior.iter().any(|row| row["id"] == through) {
        return Err(unavailable());
    }
    prior.extend(own.iter().cloned());
    history["messages"] = Value::Array(prior);
    history["compactResume"] = json!(true);
    history["compactCrossSessionHandoff"] = json!(true);
    history["completeHistory"] = json!(false);
    Ok(())
}
