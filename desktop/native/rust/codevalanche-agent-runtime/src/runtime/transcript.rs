use super::transitions::text;
use super::*;
use crate::kernel::RunStatus;
use codevalanche_ai_connections::feed::default_run::{CLAUDE_SETTINGS_LINKED, CODEX_SETTINGS_LINKED};

// Cheap candidate check for the startup index. The journal must still prove
// this was a committed Studio Send and the exact tool that failed.
pub(super) fn failed_external_turn(state: &Value) -> bool {
    RunStatus::read(state) == Some(RunStatus::Failed)
        && state["toolCalls"].as_array().is_some_and(|tools| tools.iter().any(|tool| {
            tool["status"] == "failed"
                && tool["capabilityId"] == "external_agent.run"
                && tool["providerId"] == "external-agent"
                && tool["toolCallId"].as_str().and_then(|id| id.strip_prefix("external_"))
                    == state["runId"].as_str()
        }))
}

/// A stopped run whose agent had started: it may have said something by then.
pub(super) fn stopped_external_turn(state: &Value) -> bool {
    RunStatus::read(state) == Some(RunStatus::Cancelled)
        && state["toolCalls"].as_array().is_some_and(|tools| tools.iter().any(|tool| {
            matches!(text(&tool["status"]), "failed" | "resolved") && tool["capabilityId"] == "external_agent.run"
        }))
}

impl NativeRuntime {
    /// Post-result projection is repairable. Its failure never rewrites an
    /// already durable provider outcome or retires a retained native process.
    pub(super) fn publish_terminal_projection(&self,ctx:&AgentContext,scope:&RunScope,id:&str,state:&Value,answer:Option<&str>)->bool {
        let result=self.persist_terminal(ctx,scope,id,state,answer,false);
        if let Ok(mut runs)=self.owned.lock(){if let Some(run)=runs.get_mut(id){run.transcript_projection_error=result.as_ref().err().map(|error|error.code.clone());}}
        result.is_ok()
    }
    pub(super) fn persist_terminal(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        state: &Value,
        answer: Option<&str>,
        only_if_missing: bool,
    ) -> AgentResult<()> {
        let recorded = state["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| tool["output"]["assistantMessage"].as_str())
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let answer = answer
            .filter(|s| !s.trim().is_empty())
            .or_else(|| (!recorded.is_empty()).then_some(recorded.as_str()))
            .unwrap_or(match RunStatus::read(state) {
                Some(RunStatus::Cancelled) => "The run was stopped before it produced an answer.",
                Some(RunStatus::Interrupted) => "The run was interrupted before it produced an answer.",
                Some(RunStatus::CancelRequested) => "Stop was requested before the run produced an answer.",
                _ => "",
            });
        // H44: the turn's own Undo group is recorded before its transcript row,
        // so a card the user can see is never one the Undo route knows nothing
        // about. Total: a failure here never costs the user their transcript.
        let _ = crate::workspace::undo_record::record_native_turn(&ctx.projects, &scope.workspace_id, state, &self.clock.now());
        let unanswered;
        let answer = if answer.is_empty() {
            let Some(reason) = missing_answer(state) else { return Ok(()) };
            unanswered = reason;
            unanswered.as_ref()
        } else if let Some(told) = answer_with_failure(state, answer) {
            unanswered = told.into();
            unanswered.as_ref()
        } else {
            answer
        };
        let mut metadata = json!({"modelId":state["engine"]["selectedModelId"],"status":state["status"]});
        if only_if_missing {
            metadata["recoveredReplyOnlyIfMissing"] = json!(true);
        }
        let mut created_at = state["finishedAt"].as_str().unwrap_or(&ctx.now).to_owned();
        // P14: a stopped turn's reply is dated at the Stop. The conversation's
        // next message may be admitted while this run still winds down, and
        // the history is ordered by date: the stopped reply stays above it.
        if matches!(RunStatus::read(state), Some(RunStatus::Cancelled | RunStatus::Interrupted)) {
            // The replacement prompt is already stored at the time of Stop.
            // Date the recovered text at the interruption so it sorts before it.
            if let Some(at) = state["recovery"]["interruptedAt"].as_str() {
                if super::recovery::partial_answer(state).is_some() {
                    created_at = at.to_owned();
                }
            }
            if let Some(stopped_at) = self.store.read_run(id).ok().and_then(|events| events.iter()
                .find(|event| event["kind"] == "run.cancel.requested")
                .and_then(|event| event["ts"].as_str().map(str::to_owned)))
            {
                if crate::journal_compaction::parse_iso(&stopped_at) < crate::journal_compaction::parse_iso(&created_at) {
                    created_at = stopped_at;
                }
            }
        }
        self.services.conversations.persist(ctx,&TranscriptWrite{scope:scope.clone(),run_id:id.into(),message_id:format!("desktop-run-assistant:{id}"),role:"assistant".into(),text:answer.into(),created_at,metadata})
    }
}
impl NativeRuntime {
    pub(super) fn external_output(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        tool: &Value,
        answer: &str,
        retained:bool,
    ) -> AgentResult<Value> {
        let safety = if retained{self.services.artifacts.observe_retained_write_safety(ctx,scope,id)?}else{Some(self.services.artifacts.close_write_safety(ctx, scope, id)?)};
        // A kept process's turn is sealed after its answer is published: in a
        // large project the sealing takes seconds, and the person does not wait
        // for it. `complete_kept_turn` and `fill_kept_diff` bring the diff then.
        let kept = retained && safety.is_none();
        let diff = match (!kept).then(|| self.services.artifacts.read_diff(ctx, scope, id)) {
            None => json!({"artifactId":"diff_external_agent","format":"unified_diff","content":"","unavailable":true}),
            Some(Ok(diff)) => diff,
            Some(Err(error)) => {
                let mut diagnostic = super::execution::identity(tool);
                diagnostic["kind"] = json!("diagnostic");
                diagnostic["content"] = json!(format!("External agent diff unavailable: {}", error.message));
                self.commit(id,"evidence.added",&diagnostic,&self.clock.now())?;
                json!({"artifactId":"diff_external_agent","format":"unified_diff","content":"","unavailable":true})
            }
        };
        let evidence = if kept {
            super::owners::MutationEvidence { undo_preimage: None, workspace_mutation_audit: None }
        } else {
            self.services.artifacts.read_mutation_evidence(ctx, scope, id, &diff)?
        };
        let events = self.store.read_run(id)?;
        let count = events.iter()
            .filter(|e| e["kind"] == "evidence.added")
            .count();
        let mut output = json!({"worktreePath":scope.workspace_root,"exitCode":0,"diffArtifact":diff,"evidenceCount":count,"assistantMessage":answer});
        if let Some(final_answer) = super::native_final_answer::project(&events, text(&tool["toolCallId"])) {
            const MAX_TOOL_RESOLVED_TRANSCRIPT_BYTES: usize = 512 * 1024;
            let bounded_transcript = if answer.len() > MAX_TOOL_RESOLVED_TRANSCRIPT_BYTES {
                let mut start = answer.len() - MAX_TOOL_RESOLVED_TRANSCRIPT_BYTES;
                while start < answer.len() && !answer.is_char_boundary(start) {
                    start += 1;
                }
                &answer[start..]
            } else {
                answer
            };
            output["assistantTranscript"] = json!(bounded_transcript);
            output["assistantMessage"] = json!(codevalanche_agent_process::redaction::answer(&final_answer.text));
            output["nativeFinalAnswer"] = final_answer.provenance;
        }
        if let Some(safety)=safety{output["workspaceWriteSafety"]=safety;}
        if let Some(preimage) = evidence.undo_preimage {
            output["undoPreimage"] = preimage;
        }
        if let Some(audit) = evidence.workspace_mutation_audit {
            output["workspaceMutationAudit"] = audit;
        }
        Ok(output)
    }
    /// After a kept process's turn is sealed: its Undo group goes into the
    /// project's operation history. The run is already published, so a failure
    /// here only leaves that group out.
    pub(super) fn complete_kept_turn(&self, ctx: &AgentContext, scope: &RunScope, id: &str) {
        let Ok(state) = self.state_unchecked(id) else { return };
        let Some(mut tool) = kept_tool(state.logic_view()).map(|(_, tool)| tool.clone()) else { return };
        let artifacts = &self.services.artifacts;
        let diff = artifacts.read_diff(ctx, scope, id).unwrap_or_else(|_| tool["output"]["diffArtifact"].clone());
        // Read over a missing diff too: it closes the run's observation window.
        let Ok(evidence) = artifacts.read_mutation_evidence(ctx, scope, id, &diff) else { return };
        tool["output"]["diffArtifact"] = diff;
        if let Some(preimage) = evidence.undo_preimage {
            tool["output"]["undoPreimage"] = preimage;
        }
        let turn = json!({"runId":id,"status":state.logic_view()["status"],"toolCalls":[tool]});
        let _ = crate::workspace::undo_record::record_native_turn(&ctx.projects, &scope.workspace_id, &turn, &self.clock.now());
    }
    /// The run as a person reads it: the diff its journal could not hold yet,
    /// taken from the turn's own snapshot.
    pub(crate) fn fill_kept_diff(&self, ctx: &AgentContext, mut state: crate::kernel::WireProjection) -> crate::kernel::WireProjection {
        let view = state.logic_view();
        let (true, Some((index, _))) = (super::transitions::ended(view), kept_tool(view)) else { return state };
        let Ok(scope) = self.authorize_state(ctx, view) else { return state };
        let Some(diff) = self.services.artifacts.read_kept_diff(ctx, &scope, text(&view["runId"])) else { return state };
        if !crate::projection_legacy_strings::contains_shadows(&diff, &state.shadows) {
            std::sync::Arc::make_mut(&mut state.state)["toolCalls"][index]["output"]["diffArtifact"] = diff;
        }
        state
    }
}

/// The run's last answered agent call when its diff was not there to record.
fn kept_tool(state: &Value) -> Option<(usize, &Value)> {
    state["toolCalls"].as_array()?.iter().enumerate().rev()
        .find(|(_, tool)| tool["capabilityId"] == "external_agent.run" && tool["status"] == "resolved")
        .filter(|(_, tool)| tool["output"]["diffArtifact"]["unavailable"] == true)
}

/// A manual Codex /compact has its own divider and no text reply. An
/// automatic compaction during a normal turn never answers that turn.
fn missing_answer(state: &Value) -> Option<std::borrow::Cow<'static, str>> {
    let Some([tool]) = state["toolCalls"].as_array().map(Vec::as_slice) else {
        return Some(unanswered_failure(state));
    };
    if RunStatus::read(state) == Some(RunStatus::Finished)
        && tool["status"] == "resolved" && tool["capabilityId"] == "external_agent.run"
        && tool["providerId"] == "external-agent" && tool["toolCallId"].is_string()
        && text(&tool["input"]["displayPrompt"]).trim() == "/compact"
        && state["evidence"].as_array().is_some_and(|items| items.iter().any(|entry| {
            entry["kind"] == "stream_json" && entry["toolCallId"] == tool["toolCallId"]
                && serde_json::from_str::<Value>(text(&entry["content"])).is_ok_and(|event| {
                    super::native_final_answer::is_semantic(&event)
                        && event["harnessId"] == "codex" && event["eventType"] == "item/completed"
                        && event["raw"]["item"]["type"] == "contextCompaction"
                })
        }))
    {
        return None;
    }
    Some(unanswered_failure(state))
}

/// The sentence a run that ended without an answer leaves in the transcript.
/// A provider that refused with 429 is named, so the user knows to wait or
/// change model; the Studio shows it in the reader's language
/// (`codevalancheStudioLegacyRunStatusCopy.ts`, the same English bytes).
///
/// Check of 1.1.56 (11 Nov 2026): a local model's run that failed before it
/// started (its engine could not start, or the model was refused for the
/// conversation's harness) said only "ended without producing an answer"
/// under a "Blocked" chip. A cause the owner can act on is now said in plain
/// words: a known code by its own sentence, otherwise the failed step's own
/// message when it is a sentence written for people.
pub(crate) fn unanswered_failure(state: &Value) -> std::borrow::Cow<'static, str> {
    let reason = text(&state["failedReason"]);
    match reason {
        crate::provider_routes::engine::BODY_LIMIT => return crate::provider_routes::engine::BODY_LIMIT_MESSAGE.into(),
        "claude_cli_connection_lost" => return CONNECTION_LOST_SENTENCE.into(),
        super::claude_failure::PROVIDER_UNAVAILABLE_CODE => return PROVIDER_UNAVAILABLE_SENTENCE.into(),
        // The limit in the reader's language, then what the agent said (its reset time).
        super::agent_failure::USAGE_LIMIT_CODE => {
            return match agents_words(state, reason) {
                Some(message) => format!("{USAGE_LIMIT_SENTENCE}\n\n{message}").into(),
                None => USAGE_LIMIT_SENTENCE.into(),
            }
        }
        "acp_turn_declined" => return CONTENT_DECLINED_SENTENCE.into(),
        "acp_turn_step_cap" => return STEP_LIMIT_SENTENCE.into(),
        "codex_cli_rate_limited" | "claude_cli_rate_limited" => return PROVIDER_RATE_LIMITED_SENTENCE.into(),
        "codevalanche_engine_host_not_ready" | "local_engine_unavailable" | "codevalanche_local_engine_unreachable" => {
            return LOCAL_ENGINE_NOT_STARTED_SENTENCE.into()
        }
        "model_choice_not_offered" => return MODEL_NOT_OFFERED_SENTENCE.into(),
        // COR-W (5 Dec 2026): the engine named why the model did not load, or
        // the model's download had not finished. Its sentence is the reason
        // (a model label may start lower-case, so it is not held to the
        // capital-letter rule below).
        "local_engine_model_architecture_unsupported"
        | "local_engine_model_file_incomplete"
        | "local_engine_model_out_of_memory"
        | "local_model_download_incomplete" => {
            if let Some(message) = failed_tool_messages(state, reason)
                .map(str::trim)
                .filter(|m| !m.is_empty() && m.len() <= 400 && m.ends_with('.') && !m.contains("stderr:"))
                .last()
            {
                return format!("The run failed: {message}").into();
            }
            return LOCAL_ENGINE_NOT_STARTED_SENTENCE.into();
        }
        // 1.1.67 real-app proof: another agent's turn held the folder.
        "lock_busy" => return FOLDER_BUSY_SENTENCE.into(),
        "agent_helper_stopped" => return AGENT_HELPER_STOPPED_SENTENCE.into(),
        "agent_start_timed_out" => return AGENT_START_TIMED_OUT_SENTENCE.into(),
        // V19: the worker's copy or branch changed between its send and its start.
        "agent_work_place_changed" => return WORK_PLACE_CHANGED_SENTENCE.into(),
        // Automatic refuses a linked settings file: the person can put the real one back.
        CLAUDE_SETTINGS_LINKED => return CLAUDE_SETTINGS_LINKED_SENTENCE.into(),
        CODEX_SETTINGS_LINKED => return CODEX_SETTINGS_LINKED_SENTENCE.into(),
        // Bug 7 (5 Dec 2026): a record the journal refused as too large ended
        // the run, and the chat said only "no answer".
        "durable_writer_event_too_large" => return EVENT_TOO_LARGE_SENTENCE.into(),
        _ => {}
    }
    // Drum zi 28 Nov 2026: Claude Code ends a turn on a spent plan window with
    // its own line ("Claude AI usage limit reached|<epoch>", "You've hit your
    // limit · resets 3pm"), no 429 and no typed rejection. That line is not a
    // sentence, so the chat said only "ended without producing an answer" and
    // the person tried again into the same wall. It now says the limit is reached.
    if reason.starts_with("claude_cli_") && failed_tool_messages(state, reason).any(claude_usage_limit_line) {
        return USAGE_LIMIT_SENTENCE.into();
    }
    // A provider that refused (credit, key, too many requests, a bad request).
    let unconfirmed = state["failedDetail"]["subscriptionStatus"] == "unconfirmed";
    let refusal = failed_tool_messages(state, reason).last().unwrap_or_default();
    if let Some(told) = super::provider_refusal::sentence(reason, refusal, unconfirmed) {
        return told.into();
    }
    // Check of 1.1.57: the engine's other refusals (a round it could not
    // grant, a model it could not hold) carry only a code, so they said "no
    // answer". Each `local_*` refusal is the local engine's, and says so.
    if reason.starts_with("local_") || reason.starts_with("codevalanche_local_engine") {
        let written = state["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .filter(|tool| tool["status"] == "failed" && text(&tool["error"]["code"]) == reason)
            .map(|tool| text(&tool["error"]["message"]).trim())
            .find(|message| written_for_people(message, reason));
        return match written {
            Some(message) => format!("The run failed: {message}").into(),
            None => LOCAL_ENGINE_REFUSED_SENTENCE.into(),
        };
    }
    // The agent's own words are its reason however it spells them; an agent
    // that gave none is said to have given none.
    if super::agent_failure::is_reported(reason) {
        return match agents_words(state, reason) {
            Some(message) => format!("The run failed: {}", super::provider_refusal::without_account(message)).into(),
            None => AGENT_GAVE_NO_REASON_SENTENCE.into(),
        };
    }
    let written = state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .filter(|tool| tool["status"] == "failed" && text(&tool["error"]["code"]) == reason)
        .map(|tool| text(&tool["error"]["message"]).trim())
        .find(|message| written_for_people(message, reason));
    match written {
        Some(message) => format!("The run failed: {message}").into(),
        None => UNANSWERED_SENTENCE.into(),
    }
}
/// An answer that broke off part way: its words, then why it stopped, as the
/// last paragraph. `None` when no cause is known; "ended without producing an
/// answer" would be untrue under one.
fn answer_with_failure(state: &Value, answer: &str) -> Option<String> {
    if RunStatus::read(state) != Some(RunStatus::Failed) {
        return None;
    }
    let reason = unanswered_failure(state);
    (reason != UNANSWERED_SENTENCE && !answer.contains(reason.as_ref()))
        .then(|| format!("{}\n\n{reason}", answer.trim_end()))
}
fn failed_tool_messages<'a>(state: &'a Value, reason: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |tool| tool["status"] == "failed" && text(&tool["error"]["code"]) == reason)
        .map(|tool| text(&tool["error"]["message"]))
}
/// What the agent said about this failure; `None` when only its code was filed.
fn agents_words<'a>(state: &'a Value, reason: &'a str) -> Option<&'a str> {
    failed_tool_messages(state, reason).map(str::trim).filter(|message| !message.is_empty() && *message != reason).last()
}
/// Claude Code's own words for a spent plan window, in any of its spellings.
pub(super) fn claude_usage_limit_line(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("usage limit reached")
        || lower.contains("hit your limit")
        || lower.contains("out of extra usage")
        || ["5-hour limit reached", "weekly limit reached", "session limit reached", "opus limit reached"]
            .iter()
            .any(|line| lower.contains(line))
}
/// A sentence, not a code or a raw program line: it starts with a capital
/// letter, has words and ends like a sentence.
fn written_for_people(message: &str, code: &str) -> bool {
    !message.is_empty()
        && message != code
        && message.len() <= 400
        && message.chars().next().is_some_and(char::is_uppercase)
        && message.contains(' ')
        && message.ends_with(['.', '!', '?'])
}
/// `studio.runStatus.failureUsageLimit`, the same English bytes the Studio reads.
pub(crate) const USAGE_LIMIT_SENTENCE: &str =
    "The usage limit for this model has been reached. Wait for it to reset, or choose another model.";
pub(crate) const UNANSWERED_SENTENCE: &str = "The run ended without producing an answer. Try again.";
/// `studio.runStatus.failureAgentGaveNoReason`, the same English bytes.
pub(crate) const AGENT_GAVE_NO_REASON_SENTENCE: &str = "The AI app ended the run without explaining why. Try again, or choose another model.";
/// `studio.runStatus.failureContentDeclined` and `failureStepLimit`, the same English bytes.
pub(crate) const CONTENT_DECLINED_SENTENCE: &str = "The AI provider declined this request. Change the request, then try again.";
pub(crate) const STEP_LIMIT_SENTENCE: &str =
    "The AI app stopped this task at its step limit before finishing. Send a follow-up to let it continue.";
// Stable transcript copy, localized by studio.runStatus.failureConnectionLost.
const CONNECTION_LOST_SENTENCE: &str = "The connection dropped and the reply stopped. After reconnecting, check what the agent did before sending the request again.";
/// `studio.runStatus.failureProviderUnavailable`, the same English bytes.
pub(crate) const PROVIDER_UNAVAILABLE_SENTENCE: &str = "The AI provider could not be reached right now. Try again in a moment, or choose another model.";
pub(crate) const LOCAL_ENGINE_NOT_STARTED_SENTENCE: &str =
    "The local model's engine could not start, so the run stopped before it began. Try again; if it keeps happening, restart Codevalanche.";
pub(crate) const LOCAL_ENGINE_REFUSED_SENTENCE: &str =
    "The local model's engine is running but could not take this run, so it stopped before it began. Try again; if it keeps happening, restart Codevalanche.";
pub(crate) const MODEL_NOT_OFFERED_SENTENCE: &str =
    "This model is not available for this conversation right now, so the run did not start. Pick it again in the model menu, or choose another model.";
pub(crate) const FOLDER_BUSY_SENTENCE: &str =
    "Another agent is working in this folder right now, so this run did not start. Try again when it finishes.";
pub(crate) const AGENT_HELPER_STOPPED_SENTENCE: &str = "The helper stopped while starting the agent. Try again.";
/// `studio.runStatus.failureAgentStartTimedOut`, the same English bytes.
pub(crate) const AGENT_START_TIMED_OUT_SENTENCE: &str = "The PC is very busy, so the agent did not start in time. Try again.";
/// Kept word for word as `failureWorkPlaceChanged` in the app's own copy.
const WORK_PLACE_CHANGED_SENTENCE: &str =
    "This agent's working copy or its branch changed just before it started, so it did not start and nothing was changed. Your message was kept. Send it again to start on the current branch.";
/// `failureClaudeSettingsLinked` and `failureCodexSettingsLinked`, the same English bytes.
const CLAUDE_SETTINGS_LINKED_SENTENCE: &str =
    "Claude Code's settings file (settings.json / settings.local.json), yours or the project's, is a link or sits in a linked folder. With the Automatic model a task can't start that way. Put the real file in its place, or choose a model.";
const CODEX_SETTINGS_LINKED_SENTENCE: &str =
    "Codex's settings file (config.toml), yours or the project's, is a link or sits in a linked folder. With the Automatic model a task can't start that way. Put the real file in its place, or choose a model.";
pub(crate) const EVENT_TOO_LARGE_SENTENCE: &str =
    "Part of this run was too large to record, so the run stopped. Try again with fewer or smaller attachments.";
pub(crate) const PROVIDER_RATE_LIMITED_SENTENCE: &str =
    "The provider is limiting requests right now, so the run stopped. Wait a few minutes and try again, or choose another model.";

#[cfg(test)]
mod unanswered_failure_tests {
    use super::*;

    #[test]
    fn only_completed_codex_compact_has_no_missing_answer() {
        let completed = codevalanche_codex_adapter::project_semantic(
            "codex",
            &json!({"type":"item/completed","item":{"type":"contextCompaction","id":"item1"}}),
        );
        let compact = json!({
            "status":"finished",
            "toolCalls":[{"status":"resolved","capabilityId":"external_agent.run","providerId":"external-agent",
                "toolCallId":"turn","input":{"displayPrompt":"/compact"}}],
            "evidence":[{"kind":"stream_json","toolCallId":"turn","content":completed.to_string()}]
        });
        assert_eq!(missing_answer(&compact), None);
        // Automatic compaction inside a regular turn does not answer the person's question.
        let mut ordinary = compact.clone();
        ordinary["toolCalls"][0]["input"]["displayPrompt"] = json!("Explain the code");
        assert_eq!(missing_answer(&ordinary).as_deref(), Some(UNANSWERED_SENTENCE));
        let mut failed = compact.clone();
        failed["status"] = json!("failed");
        failed["failedReason"] = json!("codex_cli_rate_limited");
        assert_eq!(missing_answer(&failed).as_deref(), Some(PROVIDER_RATE_LIMITED_SENTENCE));
        let mut unrelated = compact.clone();
        unrelated["evidence"][0]["toolCallId"] = json!("other");
        assert_eq!(missing_answer(&unrelated).as_deref(), Some(UNANSWERED_SENTENCE));
        let mut unresolved = compact.clone();
        unresolved["toolCalls"][0]["status"] = json!("failed");
        assert_eq!(missing_answer(&unresolved).as_deref(), Some(UNANSWERED_SENTENCE));
        let mut started = compact;
        started["evidence"][0]["content"] = json!(completed.to_string().replace("item/completed", "item/started"));
        assert_eq!(missing_answer(&started).as_deref(), Some(UNANSWERED_SENTENCE));
    }

    #[test]
    fn an_agents_error_shows_its_own_words_or_says_it_gave_none() {
        let failed = |code: &str, message: &str| json!({"status":"failed","failedReason":code,"toolCalls":[{"status":"failed","error":{"code":code,"message":message}}]});
        // No capital letter and no full stop: still the agent's reason.
        assert_eq!(unanswered_failure(&failed("acp_rpc_error", "model gemini-9 not found")), "The run failed: model gemini-9 not found");
        assert_eq!(unanswered_failure(&failed("pi_turn_failed", "pi_turn_failed")), AGENT_GAVE_NO_REASON_SENTENCE);
        assert_eq!(unanswered_failure(&failed("zcode_native_turn_failed:1302", "slow down")), "The run failed: slow down");
        assert_eq!(
            unanswered_failure(&failed("agent_usage_limit_reached", "Your quota will reset after 3h.")),
            format!("{USAGE_LIMIT_SENTENCE}\n\nYour quota will reset after 3h.")
        );
        assert_eq!(unanswered_failure(&failed("acp_turn_declined", "")), CONTENT_DECLINED_SENTENCE);
        assert_eq!(unanswered_failure(&failed("acp_turn_step_cap", "")), STEP_LIMIT_SENTENCE);
        assert_eq!(unanswered_failure(&failed("agent_helper_stopped", "")), AGENT_HELPER_STOPPED_SENTENCE);
        assert_eq!(unanswered_failure(&failed("agent_start_timed_out", "")), AGENT_START_TIMED_OUT_SENTENCE);
        // Codevalanche's own codes keep the old rule.
        assert_eq!(unanswered_failure(&failed("acp_process_failed", "raw line")), UNANSWERED_SENTENCE);
    }
    #[test]
    fn oversized_local_turn_explains_the_next_send_even_after_partial_output() {
        let state = json!({"status":"failed","failedReason":"local_engine_request_too_large"});
        assert_eq!(unanswered_failure(&state), "This request exceeded the local 8 MiB limit. Your chat and files are saved. Send a new message here to continue with recent text and file paths for earlier images. Attach any image you want the model to see again.");
        let partial = answer_with_failure(&state, "A partial answer").unwrap();
        assert!(partial.starts_with("A partial answer\n\n"));
        assert!(partial.contains("8 MiB"));
        assert!(answer_with_failure(&state, &partial).is_none());
    }

    #[test]
    fn an_answer_that_broke_off_says_why_under_its_words() {
        let down = json!({"status":"failed","failedReason":"claude_cli_provider_unavailable"});
        let told = answer_with_failure(&down, "Starting work. ").unwrap();
        assert_eq!(told, format!("Starting work.\n\n{PROVIDER_UNAVAILABLE_SENTENCE}"));
        assert_eq!(answer_with_failure(&down, &told), None, "said once");
        assert_eq!(answer_with_failure(&json!({"status":"failed","failedReason":"codex_native_turn_failed"}), "Words"), None, "no known cause");
        assert_eq!(answer_with_failure(&json!({"status":"cancelled","failedReason":"claude_cli_provider_unavailable"}), "Words"), None);
    }

    #[test]
    fn a_run_the_provider_rate_limited_says_so_instead_of_no_answer() {
        assert_eq!(unanswered_failure(&json!({"status":"failed","failedReason":"codex_cli_rate_limited"})), PROVIDER_RATE_LIMITED_SENTENCE);
        assert_eq!(unanswered_failure(&json!({"status":"failed","failedReason":"claude_cli_rate_limited"})), PROVIDER_RATE_LIMITED_SENTENCE);
        assert_eq!(
            unanswered_failure(&json!({"status":"failed","failedReason":"codex_native_turn_failed"})),
            "The run ended without producing an answer. Try again."
        );
    }

    /// Bug 7 (5 Dec 2026, 1.1.78.2): the run the journal stopped on a record
    /// too large to keep said only "The run ended without producing an answer".
    #[test]
    fn a_run_stopped_on_a_record_too_large_says_so() {
        let state = json!({"status":"failed","failedReason":"durable_writer_event_too_large","toolCalls":[{"status":"failed","error":{"code":"durable_writer_event_too_large","message":"durable_writer_event_too_large"}}]});
        assert_eq!(unanswered_failure(&state), EVENT_TOO_LARGE_SENTENCE);
    }

    /// 1.1.67 real-app proof (13 Nov 2026): a woken agent refused because
    /// another agent's turn held the folder said only "no answer".
    #[test]
    fn a_run_another_agent_kept_out_of_the_folder_says_so() {
        let busy = json!({"status":"failed","failedReason":"lock_busy","toolCalls":[{"status":"failed","error":{"code":"lock_busy","message":"lock_busy"}}]});
        assert_eq!(unanswered_failure(&busy), FOLDER_BUSY_SENTENCE);
        let moved = json!({"failedReason": "agent_work_place_changed"});
        assert_eq!(unanswered_failure(&moved), WORK_PLACE_CHANGED_SENTENCE);
    }

    #[test]
    fn a_first_message_on_automatic_says_which_settings_file_is_a_link() {
        let refused = |code: &str| json!({"status":"failed","failedReason":code,"toolCalls":[{"status":"failed","error":{"code":code,"message":code}}]});
        assert_eq!(unanswered_failure(&refused("native_default_claude_settings_linked")), CLAUDE_SETTINGS_LINKED_SENTENCE);
        assert_eq!(unanswered_failure(&refused("native_default_codex_settings_linked")), CODEX_SETTINGS_LINKED_SENTENCE);
    }

    /// Check of 1.1.56: the two local-model failures the owner hit, as the
    /// journal recorded them, now say their cause.
    #[test]
    fn a_run_that_failed_before_starting_says_the_real_reason_in_plain_words() {
        let engine = json!({"status":"failed","failedReason":"codevalanche_engine_host_not_ready","toolCalls":[{"status":"failed","error":{"code":"codevalanche_engine_host_not_ready",
            "message":"the engine host closed stdout before its startup line; stderr: codevalanche-engine-host bind failed on port 11541: Only one usage of each socket address (protocol/network address/port) is normally permitted. (os error 10048)"}}]});
        assert_eq!(unanswered_failure(&engine), LOCAL_ENGINE_NOT_STARTED_SENTENCE);
        let offer = json!({"status":"failed","failedReason":"model_choice_not_offered","toolCalls":[{"status":"failed","error":{"code":"model_choice_not_offered","message":"model_choice_not_offered"}}]});
        assert_eq!(unanswered_failure(&offer), MODEL_NOT_OFFERED_SENTENCE);
        let harness = json!({"status":"failed","failedReason":"model_harness_unavailable","toolCalls":[{"status":"failed","error":{"code":"model_harness_unavailable",
            "message":"Gemma 4 26B-A4B can't run with Gemini CLI on this computer. Pick another way to run it in the model menu, or another model."}}]});
        assert_eq!(unanswered_failure(&harness), "The run failed: Gemma 4 26B-A4B can't run with Gemini CLI on this computer. Pick another way to run it in the model menu, or another model.");
        let raw = json!({"status":"failed","failedReason":"spawn_failed","toolCalls":[{"status":"failed","error":{"code":"spawn_failed","message":"os error 2"}}]});
        assert_eq!(unanswered_failure(&raw), UNANSWERED_SENTENCE, "a raw program line is not shown");
    }

    /// COR-W (5 Dec 2026): Maintainer's Qwen4 sends said "The local model's engine
    /// could not start". The engine's own reason is now the run's sentence.
    #[test]
    fn cor_w_a_local_model_that_could_not_load_says_why() {
        let arch = "This version of the local engine can't run this model's architecture (qwen4). Choose another model, or wait for a Codevalanche update that supports it.";
        let state = json!({"status":"failed","failedReason":"local_engine_model_architecture_unsupported","toolCalls":[{"status":"failed","error":{"code":"local_engine_model_architecture_unsupported","message":arch}}]});
        assert_eq!(unanswered_failure(&state), format!("The run failed: {arch}"));
        let downloading = "qwen4 Q4_K_M is still downloading (1%). Wait for the download to finish under Local Models, or choose another model.";
        let state = json!({"status":"failed","failedReason":"local_model_download_incomplete","toolCalls":[{"status":"failed","error":{"code":"local_model_download_incomplete","message":downloading}}]});
        assert_eq!(unanswered_failure(&state), format!("The run failed: {downloading}"), "a lower-case label keeps its sentence");
        let bare = json!({"status":"failed","failedReason":"local_engine_model_file_incomplete","toolCalls":[]});
        assert_eq!(unanswered_failure(&bare), LOCAL_ENGINE_NOT_STARTED_SENTENCE);
    }

    /// Drum zi 28 Nov 2026: a Claude turn that ended on a spent plan window,
    /// in the CLI's own words and with no typed rejection, says the limit is reached.
    #[test]
    fn a_claude_turn_on_a_spent_plan_window_says_the_limit_is_reached() {
        for (code, message) in [
            ("claude_cli_error_result", "Claude AI usage limit reached|1793280000"),
            ("claude_cli_error_result", "You've hit your limit · resets 3pm (Europe/Helsinki)"),
            ("claude_cli_external_agent_failed", "Weekly limit reached ∙ resets Mon 9am"),
            ("claude_cli_error_result", "5-hour limit reached ∙ resets 2pm"),
        ] {
            let state = json!({"status":"failed","failedReason":code,"toolCalls":[{"status":"failed","error":{"code":code,"message":message}}]});
            assert_eq!(unanswered_failure(&state), USAGE_LIMIT_SENTENCE, "{message}");
        }
        let other = json!({"status":"failed","failedReason":"claude_cli_error_result","toolCalls":[{"status":"failed","error":{"code":"claude_cli_error_result","message":"exit 1"}}]});
        assert_eq!(unanswered_failure(&other), UNANSWERED_SENTENCE, "any other Claude line keeps the old sentence");
        let local = json!({"status":"failed","failedReason":"spawn_failed","toolCalls":[{"status":"failed","error":{"code":"spawn_failed","message":"usage limit reached"}}]});
        assert_eq!(unanswered_failure(&local), UNANSWERED_SENTENCE, "only Claude's own line is read this way");
    }

    /// Check of 1.1.57: Gemma's "Failed after 19s" said "no answer"; its code
    /// was the engine's round refusal, which now says what happened.
    #[test]
    fn a_local_engine_refusal_says_so_instead_of_no_answer() {
        let round = json!({"status":"failed","failedReason":"local_round_lease_binding_unavailable","toolCalls":[{"status":"failed","error":{"code":"local_round_lease_binding_unavailable","message":"local_round_lease_binding_unavailable"}}]});
        assert_eq!(unanswered_failure(&round), LOCAL_ENGINE_REFUSED_SENTENCE);
        let worded = json!({"status":"failed","failedReason":"local_model_too_large","toolCalls":[{"status":"failed","error":{"code":"local_model_too_large","message":"This model needs more memory than this computer has free."}}]});
        assert_eq!(unanswered_failure(&worded), "The run failed: This model needs more memory than this computer has free.");
    }
}
