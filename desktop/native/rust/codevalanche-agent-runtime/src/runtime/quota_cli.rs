//! Native CLI subscription quota producers. Claude is ported from the incumbent
//! `lib/desktop/limits/claudeCliSubscriptionQuota.ts` and the provider's
//! failure branch in `claudeCliExternalAgentProvider.ts`.
//!
//! The pause is produced ONLY from Claude's own typed native facts: a
//! `rate_limit_event` whose status is `rejected`, with a known reset and no
//! paid overage. A failure code or error text that merely mentions a limit is
//! never a quota fact (audit CT-02); such a run ends as an ordinary failure.
use super::transitions::fail;
use super::*;
use crate::actors::ActorCompletion;

/// Private Codex facts paired with a matching failed terminal turn.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexQuotaObservation {
    pub rate_limits: Value,
    pub thread_id: String,
    pub model_work_observed: bool,
    pub steering_sent: bool,
}

/// Native facts the Claude actor observed for the final turn. Private: the
/// session id is a continuity handle, never journaled from here.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeQuotaObservation {
    /// The collector's normalized last `rate_limit_event` (`snapshot.rateLimit`).
    pub rate_limit: Value,
    /// Every text block the model wrote in this run (`getAssistantMessage`).
    pub assistant_message: String,
    /// A successful terminal result (`hasTerminalResult`).
    pub has_terminal_result: bool,
    /// Any terminal result, the refused one included (`hasTerminalOutcome`).
    pub has_terminal_outcome: bool,
    pub session_id: Option<String>,
    /// The collector reported a failure (`collectorFailure`).
    pub collector_failure: bool,
    pub pending_background_tasks: usize,
    /// The native child's exit code, when the transport reported one.
    pub native_exit: Option<i32>,
}
/// Server-owned facts of the invocation (`input.runInput`, `input.model`).
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeQuotaRoute {
    pub model_id: String,
    pub goal: String,
    pub reasoning_effort: Option<String>,
}
/// The provider's own `credentialRoute === "subscription"`: the incumbent
/// Claude executor binds the subscription route to exactly the
/// `anthropic-cli` driver of the `claude-code` harness
/// (`claudeCliProviderFactory.ts` expectedDriver/exact binding check).
pub fn claude_subscription_route(choice: &crate::ports::ModelChoice) -> bool {
    choice.driver_id == "anthropic-cli" && choice.harness_id == "claude-code"
}
fn js_string(value: &Value) -> Option<String> {
    match value {
        Value::Null | Value::Bool(false) => None,
        Value::String(s) if s.is_empty() => None,
        Value::String(s) => Some(s.clone()),
        Value::Number(n) if n.as_f64() == Some(0.0) => None,
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(true) => Some("true".into()),
        Value::Array(_) | Value::Object(_) => None,
    }
}
fn github_task_target(text: &str) -> bool {
    let Ok(link) = regex::Regex::new(
        r"^https://github\.com/([^/]+/[^/]+)/(issues|pull)/([1-9][0-9]{0,9})(?:/(?:files|commits))?(?:[?#][^\s]*)?$",
    ) else {
        return false;
    };
    let Some(captures) = link.captures(text.trim()) else {
        return false;
    };
    let repository = &captures[1];
    let valid = regex::Regex::new(
        r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/[A-Za-z0-9_.-]{1,100}$",
    )
    .is_ok_and(|r| r.is_match(repository));
    valid && !matches!(repository.split('/').nth(1), Some(".") | Some(".."))
}
/// `readGithubTaskContext(prompt) !== null`.
fn github_task_prompt(prompt: &str) -> bool {
    let Ok(marker) = regex::Regex::new(
        r#"<<<CODEVALANCHE_UNTRUSTED_DATA id=([a-f0-9]{16}) source="GitHub (?:issue|pr) [^"]+">>>\n[^\n]+\nSource: (https://github\.com/[^\s]+)\n\n?Title: ([^\n]*)"#,
    ) else {
        return false;
    };
    let Some(captures) = marker.captures(prompt) else {
        return false;
    };
    let start = captures.get(0).map_or(0, |m| m.start());
    github_task_target(&captures[2])
        && prompt[start..].ends_with(&format!(
            "<<<END_CODEVALANCHE_UNTRUSTED_DATA id={}>>>",
            &captures[1]
        ))
}
#[test]
fn issue_intake_keeps_native_context_for_claude() {
    for gap in ["", "\n"] {
        let prompt = format!("Check\n\n<<<CODEVALANCHE_UNTRUSTED_DATA id=abcde123456789ab source=\"GitHub issue octo/repo\">>>\nNotice\nSource: https://github.com/octo/repo/issues/7\n{gap}Title: Example\nMessage\n<<<END_CODEVALANCHE_UNTRUSTED_DATA id=abcde123456789ab>>>");
        let input = serde_json::json!({"prompt":prompt,"displayPrompt":"Check"});
        assert_eq!(claude_current_turn(&input).as_deref(), Some(prompt.as_str()));
        let broken = serde_json::json!({"prompt":format!("{prompt} extra"),"displayPrompt":"Check"});
        assert_eq!(claude_current_turn(&broken).as_deref(), Some("Check"));
    }
}
/// `readClaudeFullCurrentTurn`: the raw current turn the provider calls
/// `displayPrompt`; "" for a turn of files without words; None for neither.
pub fn claude_current_turn(input: &Value) -> Option<String> {
    if !input.is_object() {
        return None;
    }
    if let Some(prompt) = input["prompt"].as_str() {
        if github_task_prompt(prompt) {
            return Some(prompt.into());
        }
    }
    if let Some(display) = input["displayPrompt"].as_str() {
        if !display.trim().is_empty() {
            return Some(display.into());
        }
    }
    input["attachmentIds"]
        .as_array()
        .is_some_and(|ids| {
            ids.iter()
                .any(|id| id.as_str().is_some_and(|s| !s.trim().is_empty()))
        })
        .then(String::new)
}
/// `normalizeCodevalancheAgentExternalAgentInput` for the three route facts.
pub fn claude_quota_route(input: &Value, wire_model: &str) -> Option<ClaudeQuotaRoute> {
    let goal = claude_current_turn(input)?;
    let model_id = js_string(&input["selectedModelId"])
        .unwrap_or_else(|| format!("claude:{wire_model}"));
    let reasoning_effort = input["reasoningEffort"]
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 64 && *s == s.trim())
        .map(str::to_owned);
    Some(ClaudeQuotaRoute {
        model_id,
        goal,
        reasoning_effort,
    })
}
/// `unixSecondsToQuotaResetIso`.
fn reset_iso(value: &Value) -> Option<String> {
    let seconds = value.as_f64().filter(|v| v.is_finite() && *v > 0.0)?;
    let millis = seconds.floor() * 1000.0;
    // ECMAScript Date range: |t| <= 8.64e15 ms.
    if millis > 8.64e15 {
        return None;
    }
    chrono::DateTime::from_timestamp_millis(millis as i64)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
/// `throwIfClaudeCliSubscriptionQuota`: the exact ten-field details and the
/// eight-field provider request snapshot, or None when Claude's own typed
/// facts do not describe an exhausted subscription window.
pub fn claude_cli_subscription_quota(
    observation: &ClaudeQuotaObservation,
    route: &ClaudeQuotaRoute,
    observed_at: &str,
) -> Option<QuotaFailure> {
    let rate = &observation.rate_limit;
    if rate["status"].as_str().map(str::to_lowercase).as_deref() != Some("rejected") {
        return None;
    }
    // A rejected subscription window can still be served by paid extra usage.
    if rate["isUsingOverage"] == true {
        return None;
    }
    let reset_at = reset_iso(&rate["resetsAt"])?;
    let partial = !observation.assistant_message.is_empty();
    let details = json!({
        "provider":"anthropic-cli",
        "modelId":route.model_id,
        "authRoute":"claude_subscription",
        "resetAt":reset_at,
        "rateLimitType":rate["rateLimitType"].as_str().unwrap_or("claude_cli_rate_limited"),
        "observedAt":observed_at,
        "promptAccepted":observation.has_terminal_result || observation.has_terminal_outcome || partial,
        "partialOutput":partial,
        "exactContinuationHandle":Value::Null,
        "continuity":observation.session_id.as_ref().filter(|s|!s.is_empty()).map(|id|json!({"kind":"claude_session","id":id})),
    });
    let provider_request = json!({
        "modelId":route.model_id,
        "prompt":route.goal,
        "systemInstruction":Value::Null,
        "responseFormat":"text",
        "jsonSchema":Value::Null,
        "reasoningEffort":route.reasoning_effort,
        "temperature":Value::Null,
        "maxOutputTokens":Value::Null,
    });
    Some(QuotaFailure {
        details,
        provider_request,
    })
}
/// The provider's failure branch around the producer: only an exit that is
/// not a clean successful turn reaches it, and a turn that died with native
/// background work pending is that failure instead (both precede the quota
/// door in the incumbent provider).
pub fn claude_cli_failure_quota(
    observation: &ClaudeQuotaObservation,
    route: &ClaudeQuotaRoute,
    subscription: bool,
    observed_at: &str,
) -> Option<QuotaFailure> {
    let exit = observation.native_exit;
    let successful_terminal_result_missing =
        exit == Some(0) && !observation.collector_failure && !observation.has_terminal_result;
    if !observation.collector_failure
        && !observation.has_terminal_result
        && observation.pending_background_tasks > 0
    {
        return None;
    }
    let failure_branch = exit != Some(0)
        || observation.collector_failure
        || successful_terminal_result_missing;
    if !failure_branch || !subscription {
        return None;
    }
    claude_cli_subscription_quota(observation, route, observed_at)
}

pub(super) fn codex_quota_window(windows: &Value) -> Option<(String, &str)> {
    let mut latest = None::<(f64, String, &Value)>;
    for window in windows.as_array()?.iter().filter(|window| {
        window["usedPercent"]
            .as_f64()
            .is_some_and(|used| used >= 100.0)
    }) {
        // A missing reset keeps readiness blocked. Otherwise use the last
        // exhausted window to clear.
        let seconds = window["resetsAt"].as_f64()?;
        let reset = reset_iso(&window["resetsAt"])?;
        if latest.as_ref().is_none_or(|(last, _, _)| seconds > *last) {
            latest = Some((seconds, reset, window));
        }
    }
    let (_, reset, window) = latest?;
    let name = match window["windowMinutes"].as_u64() {
        Some(300) => "five_hour",
        Some(10_080) => "weekly",
        _ => window["windowName"]
            .as_str()
            .unwrap_or("codex_chatgpt_subscription_quota"),
    };
    Some((reset, name))
}

/// A saved profile must pass the separate account-bound check below.
fn codex_default_connection_bound(facts: &crate::ports::ModelFacts) -> bool {
    let choice = &facts.choice;
    choice.driver_id == "codex"
        && choice.harness_id == "codex"
        && !choice.connection_id.trim().is_empty()
        && facts.connection["profileId"].is_null()
        && facts.connection["connectionId"]
            .as_str()
            .is_none_or(|bound| bound == choice.connection_id)
}

fn codex_cli_subscription_quota(
    observation: &CodexQuotaObservation,
    facts: &crate::ports::ModelFacts,
    input: &Value,
    answer: &str,
    observed_at: &str,
) -> Option<QuotaFailure> {
    let now = chrono::DateTime::parse_from_rfc3339(observed_at)
        .ok()?
        .timestamp_millis();
    let rate_limits = codevalanche_ai_connections::json::from_str(&observation.rate_limits.to_string()).ok()?;
    let windows = codevalanche_ai_connections::usage::read_codex_windows(&rate_limits, now);
    let windows = serde_json::from_str(&windows.to_string()).ok()?;
    let partial = observation.model_work_observed || !answer.trim().is_empty();
    codex_quota_failure(
        facts,
        input,
        codex_quota_window(&windows),
        partial || observation.steering_sent,
        partial,
        json!({"kind":"codex_thread","id":observation.thread_id}),
        observed_at,
    )
}

/// The checkpoint facts of an exhausted ChatGPT subscription; `window` is its
/// reset and name, when known.
pub(super) fn codex_quota_failure(
    facts: &crate::ports::ModelFacts,
    input: &Value,
    window: Option<(String, &str)>,
    prompt_accepted: bool,
    partial: bool,
    continuity: Value,
    observed_at: &str,
) -> Option<QuotaFailure> {
    if !codex_default_connection_bound(facts)
        && super::quota_flow::codex_profile_binding(facts).is_none()
    {
        return None;
    }
    let choice = &facts.choice;
    // The replayed tool input must name the same connection, so a resume can
    // never be dispatched to an account other than the one that hit the limit.
    if ["pickedChoice", "modelChoice"].iter().any(|key| {
        input[*key]["connectionId"].as_str().is_some_and(|named| named != choice.connection_id)
    }) {
        return None;
    }
    let reset_at = window.as_ref().map(|(reset, _)| reset);
    let rate_limit_type = window
        .as_ref()
        .map_or("codex_chatgpt_subscription_quota", |(_, name)| *name);
    let model_id = input["selectedModelId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            // "Automatic" names no model: the account's own CLI picks it.
            if choice.model_id.is_empty() {
                "codex:agent_default".to_owned()
            } else {
                format!("codex:{}", choice.model_id)
            }
        });
    let prompt = input["prompt"].as_str()?;
    let reasoning_effort = input["reasoningEffort"]
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 64 && *s == s.trim());
    Some(QuotaFailure {
        details: json!({
            "provider":"codex","modelId":model_id,"authRoute":"codex_chatgpt_subscription",
            "resetAt":reset_at,"rateLimitType":rate_limit_type,"observedAt":observed_at,
            "promptAccepted":prompt_accepted,"partialOutput":partial,"exactContinuationHandle":null,
            "continuity":continuity,
        }),
        provider_request: json!({
            "modelId":model_id,"prompt":prompt,"systemInstruction":null,"responseFormat":"text",
            "jsonSchema":null,"reasoningEffort":reasoning_effort,"temperature":null,"maxOutputTokens":null,
        }),
    })
}

impl NativeRuntime {
    pub(super) fn codex_cli_quota_pause(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        tool: &Value,
        input: &Value,
        model: &dyn crate::ports::ModelReservation,
        observation: Option<&CodexQuotaObservation>,
        completion: &ActorCompletion,
        answer: &str,
    ) -> AgentResult<bool> {
        let Some(observation) = observation.filter(|_| {
            completion.closure_confirmed
                && matches!(completion.failure.as_deref(), Some("codex_native_turn_failed" | "codex_cli_rate_limited"))
        }) else {
            return Ok(false);
        };
        let Some(mut pause) = codex_cli_subscription_quota(
            observation,
            model.facts(),
            input,
            answer,
            &self.clock.now(),
        ) else {
            return Ok(false);
        };
        super::quota_flow::bind_quota_account(id, model.facts(), &mut pause.provider_request);
        self.cli_quota_pause(ctx, scope, id, tool, pause, 1)
    }

    /// After a Claude actor ended without a completed answer: when its native
    /// facts describe an exhausted subscription window, the tool exits
    /// (`emit.exited(code || 1)`) and the run pauses on the signed checkpoint
    /// instead of failing. Returns false when this is an ordinary failure.
    pub(super) fn claude_cli_quota_pause(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        tool: &Value,
        input: &Value,
        model: &dyn crate::ports::ModelReservation,
        observation: Option<&ClaudeQuotaObservation>,
        completion: &ActorCompletion,
        wire_model: &str,
    ) -> AgentResult<bool> {
        let Some(observation) = observation else {
            return Ok(false);
        };
        if !completion.closure_confirmed {
            return Ok(false);
        }
        let Some(route) = claude_quota_route(input, wire_model) else {
            return Ok(false);
        };
        let subscription = claude_subscription_route(&model.facts().choice);
        let Some(mut pause) =
            claude_cli_failure_quota(observation, &route, subscription, &self.clock.now())
        else {
            return Ok(false);
        };
        super::quota_flow::bind_quota_account(id, model.facts(), &mut pause.provider_request);
        let exit_code = observation.native_exit.filter(|code| *code != 0).unwrap_or(1);
        self.cli_quota_pause(ctx, scope, id, tool, pause, exit_code)
    }

    fn cli_quota_pause(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        tool: &Value,
        pause: QuotaFailure,
        exit_code: i32,
    ) -> AgentResult<bool> {
        let transition = self.transition_for_scope(scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state_unchecked(id)?;
        // A stopped turn settles as cancelled, never as a quota pause.
        if super::transitions::ended(state.logic_view())
            || state.logic_view()["cancelRequested"] == true
        {
            return Ok(false);
        }
        let mut exited = super::execution::identity(tool);
        exited["exitCode"] = json!(exit_code);
        self.commit_tool(id, "tool.exited", &exited, &self.clock.now())?;
        self.quota_pause(
            ctx,
            scope,
            id,
            tool,
            &json!({"quota":pause.details,"providerRequest":pause.provider_request}),
        )?;
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.executing = false;
            // P13: what the agent started stays reachable (Stop, close), as after any other turn.
            if !run.actor.as_ref().is_some_and(|a| a.holds_background_only()) { run.actor = None; }
            run.publication_error = None;
        }
        self.services.queue.wake(scope);
        Ok(true)
    }
}

#[cfg(test)]
mod codex_binding_tests {
    use super::*;
    use crate::ports::{BoundUsage, ModelChoice, ModelFacts};

    fn facts(connection: Value, model_id: &str) -> ModelFacts {
        ModelFacts {
            choice: ModelChoice {
                connection_id: "cvconn_default".into(),
                driver_id: "codex".into(),
                model_id: model_id.into(),
                harness_id: "codex".into(),
            },
            account: json!("acct_fixture"),
            bound_usage: BoundUsage::Unknown,
            model: Value::Null,
            connection,
            credential_generation: "g".into(),
        }
    }
    fn observation() -> CodexQuotaObservation {
        CodexQuotaObservation {
            rate_limits: json!({"limitId":"codex","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":1793280000}}),
            thread_id: "thread".into(),
            model_work_observed: false,
            steering_sent: false,
        }
    }
    fn input(connection: &str) -> Value {
        json!({"prompt":"Fix","modelChoice":{"connectionId":connection,"driverId":"codex","harnessId":"codex"}})
    }
    const AT: &str = "2026-11-07T18:00:00.000Z";

    #[test]
    fn default_connection_pauses_and_native_default_names_a_stable_model() {
        let pause = codex_cli_subscription_quota(&observation(), &facts(json!({"connectionId":"cvconn_default"}), ""), &input("cvconn_default"), "", AT)
            .expect("the default ChatGPT connection pauses");
        assert_eq!(pause.details["modelId"], "codex:agent_default");
        assert_eq!(pause.details["promptAccepted"], false);
        assert_eq!(pause.details["authRoute"], "codex_chatgpt_subscription");
    }

    #[test]
    fn managed_account_or_mismatched_connection_stays_an_ordinary_failure() {
        let managed = facts(json!({"profileId":"acct_0123abcd","connectionId":"cvconn_default"}), "gpt-5.5");
        assert!(codex_cli_subscription_quota(&observation(), &managed, &input("cvconn_default"), "", AT).is_none());
        let other_row = facts(json!({"connectionId":"cvconn_other"}), "gpt-5.5");
        assert!(codex_cli_subscription_quota(&observation(), &other_row, &input("cvconn_default"), "", AT).is_none());
        let plain = facts(Value::Null, "gpt-5.5");
        assert!(codex_cli_subscription_quota(&observation(), &plain, &input("cvconn_other"), "", AT).is_none());
        assert!(codex_cli_subscription_quota(&observation(), &plain, &input("cvconn_default"), "", AT).is_some());
    }
}
