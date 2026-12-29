//! Scoped checkpoint transitions around one canonical run-next-actions cycle.
use super::transitions::{fail, text};
use super::*;
use crate::kernel::RunStatus;
use codevalanche_ai_connections::{accounts::profiles, configured::schema::instance_id_str};
use std::sync::Mutex;
pub(super) struct QuotaCycle {
    mark: Box<dyn quota::QuotaEffectMark>,
    claim: Option<quota::QuotaClaim>,
    entered: bool,
}
pub(super) type SharedQuotaCycle = Arc<Mutex<QuotaCycle>>;

// Only the authenticated retry snapshot carries this binding. A configured
// connection identifies a slot, so the slot alone cannot authorize a replay.
const ACCOUNT_PROOF: &str = "quotaAccountProof";

pub(super) fn codex_profile_binding(facts: &crate::ports::ModelFacts) -> Option<(&str, &str)> {
    let choice = &facts.choice;
    let row = &facts.connection;
    let profile = row["profileId"].as_str()?;
    let account = facts.account.as_str()?;
    let physical = row["connectionId"].as_str()?;
    (choice.driver_id == "codex" && choice.harness_id == "codex"
        && !choice.is_native_default()
        && profiles::valid_id(profile)
        && row["signedIn"] == true
        && !account.trim().is_empty()
        && row["accountRef"] == account
        && physical == profiles::connection_id("codex", account)
        && (choice.connection_id == physical || instance_id_str(&choice.connection_id)))
        .then_some((profile, physical))
}

pub(super) fn binding_proof(id: &str, driver: &str, connection: &str, source: &str, physical: &str) -> String {
    let binding = json!(["quota-account/v1", id, driver, connection, source, physical]);
    codevalanche_agent_control::sha256_text(&binding.to_string())
}

pub(super) fn codex_proof(id: &str, connection: &str, source: &str, physical: &str) -> String {
    binding_proof(id, "codex", connection, source, physical)
}

// Pass only the authenticated, run-scoped binding to the native probe.
// The signed checkpoint and the public projection stay unchanged.
pub(super) fn scope_readiness(checkpoint: &mut Value, stored: &Value) {
    let key = match checkpoint["provider"].as_str() {
        Some("codex") => "codexBinding",
        Some("anthropic-cli") => "claudeBinding",
        _ => return,
    };
    if let Some(proof) = stored["providerRequest"].get(ACCOUNT_PROOF) {
        checkpoint[key] = json!({"run":stored["logicalRequest"]["runId"],"proof":proof});
    }
}

fn configured_account_proof(id: &str, facts: &crate::ports::ModelFacts) -> Option<String> {
    let choice = &facts.choice;
    let row = &facts.connection;
    if let Some((profile, physical)) = codex_profile_binding(facts) {
        return Some(codex_proof(id, &choice.connection_id, profile, physical));
    }
    if !instance_id_str(&choice.connection_id) || row["signedIn"] == false {
        return None;
    }
    let direct = row["connectionId"] == choice.connection_id;
    let (source, physical) = if choice.is_native_default() {
        // FN2's native default lease publishes the account-derived id here.
        let usage = row["usageConnectionId"].as_str()?;
        if !direct
            || row["signedIn"] != true
            || usage.len() != 32
            || !usage.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        ("automatic", usage.to_owned())
    } else {
        let account = facts.account.as_str()?;
        if account.trim().is_empty() || row["accountRef"] != account {
            return None;
        }
        let physical = profiles::connection_id(&choice.driver_id, account);
        match row.get("profileId") {
            None | Some(Value::Null) if direct => ("primary", physical),
            Some(Value::String(profile))
                if super::quota_cli::claude_subscription_route(choice)
                    && profiles::valid_id(profile)
                    && row["signedIn"] == true
                    && row["connectionId"] == physical => (profile.as_str(), physical),
            _ => return None,
        }
    };
    Some(binding_proof(id, &choice.driver_id, &choice.connection_id, source, &physical))
}

pub(super) fn bind_quota_account(id: &str, facts: &crate::ports::ModelFacts, provider: &mut Value) {
    if let Some(proof) = configured_account_proof(id, facts) {
        provider[ACCOUNT_PROOF] = json!(proof);
    }
}

impl NativeRuntime {
    pub(super) fn request_for_reserved_model(
        &self,
        id: &str,
        tool: &Value,
        requested: &crate::ports::ModelChoice,
        model: &dyn crate::ports::ModelReservation,
    ) -> AgentResult<NativeToolRequest> {
        let request = self.provider_request(id, tool)?;
        if request.quota_replay.is_some() {
            let stale = || fail("native_account_credentials_stale");
            let cycle = self.quota_cycle(id)?.ok_or_else(stale)?;
            let cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let claim = cycle.claim.as_ref().ok_or_else(stale)?;
            claim.check_connection(id, requested, model.facts())?;
        }
        Ok(request)
    }
}

impl quota::QuotaClaim {
    // A fresh pick can follow a replacement primary connection. A background
    // retry cannot: the requested choice can still name the original account
    // even when the catalog returned a replacement row.
    fn check_connection(
        &self,
        id: &str,
        requested: &crate::ports::ModelChoice,
        facts: &crate::ports::ModelFacts,
    ) -> AgentResult<()> {
        let proof = self.stored_request()["providerRequest"].get(ACCOUNT_PROOF);
        // A legacy direct id (including cvconn_default) still has to match
        // exactly. A configured UUID without original proof needs manual retry.
        let named_codex = requested.driver_id == "codex" && !facts.connection["profileId"].is_null();
        let same_account = if proof.is_some() || named_codex || instance_id_str(&requested.connection_id) {
            configured_account_proof(id, facts).is_some_and(|current| {
                proof.and_then(Value::as_str) == Some(current.as_str())
            })
        } else {
            facts.connection["connectionId"] == requested.connection_id
        };
        if &facts.choice != requested
            || self.checkpoint()["provider"] != requested.driver_id
            || !same_account
            || facts.connection.get("driverId").is_some_and(|id| id.as_str() != Some(requested.driver_id.as_str()))
        {
            return Err(fail("native_account_credentials_stale"));
        }
        Ok(())
    }
}

fn logical(scope: &RunScope, id: &str) -> AgentResult<Value> {
    let root = scope
        .workspace_root
        .to_str()
        .ok_or_else(|| fail("codevalanche_desktop_agent_quota_workspace_identity_missing"))?;
    Ok(
        json!({"format":"codevalanche-desktop-agent-run-quota-request/v1","workspaceId":scope.workspace_id,"workspaceRoot":root,"runId":id,"action":"run_next_actions"}),
    )
}
fn quota_details(output: &Value) -> Option<&Value> {
    let quota = &output["codevalancheSubscriptionQuota"];
    (matches!(
        text(&quota["format"]),
        "codevalanche-agent-subscription-quota/v1" | "creator-agent-subscription-quota/v1"
    ) && quota["details"].is_object()
        && ["provider", "modelId", "authRoute"]
            .iter()
            .all(|key| quota["details"][*key].is_string()))
    .then(|| &quota["details"])
}
fn checked_pause_details(raw: &Value, provider: &Value) -> AgentResult<Value> {
    let keys = [
        "provider",
        "modelId",
        "authRoute",
        "resetAt",
        "rateLimitType",
        "observedAt",
        "promptAccepted",
        "partialOutput",
        "exactContinuationHandle",
        "continuity",
    ];
    let object = raw
        .as_object()
        .ok_or_else(|| fail("codevalanche_subscription_quota_details_invalid"))?;
    let valid = keys.iter().all(|key| object.contains_key(*key))
        && ["provider", "modelId", "authRoute"]
            .iter()
            .all(|key| raw[*key].as_str().is_some_and(|s| !s.trim().is_empty()))
        && raw["observedAt"]
            .as_str()
            .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
        && (raw["resetAt"].is_null()
            || raw["resetAt"]
                .as_str()
                .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok()))
        && (raw["rateLimitType"].is_null() || raw["rateLimitType"].is_string())
        && raw["promptAccepted"].is_boolean()
        && raw["partialOutput"].is_boolean()
        && ["exactContinuationHandle", "continuity"].iter().all(|key| {
            raw[*key].is_null()
                || raw[*key].is_object()
                    && raw[*key]["kind"].is_string()
                    && raw[*key]["id"].is_string()
        });
    if !valid {
        return Err(fail("codevalanche_subscription_quota_details_invalid"));
    }
    if !provider.is_null() {
        let fields = [
            "modelId",
            "prompt",
            "systemInstruction",
            "responseFormat",
            "jsonSchema",
            "reasoningEffort",
            "temperature",
            "maxOutputTokens",
        ];
        if provider
            .as_object()
            .is_none_or(|p| fields.iter().any(|key| !p.contains_key(*key)))
            || !provider["modelId"].is_string()
            || !matches!(text(&provider["responseFormat"]), "text" | "json")
            || ["systemInstruction", "reasoningEffort"]
                .iter()
                .any(|key| !provider[*key].is_null() && !provider[*key].is_string())
            || ["temperature", "maxOutputTokens"]
                .iter()
                .any(|key| !provider[*key].is_null() && !provider[*key].is_number())
        {
            return Err(fail("workspace_subscription_quota_request_corrupt"));
        }
    }
    Ok(Value::Object(
        keys.into_iter()
            .map(|key| (key.into(), raw[key].clone()))
            .collect(),
    ))
}
/// The same exact-input retry selection as the incumbent quota coordinator.
pub fn retry_source(state: &Value, checkpoint: &Value) -> AgentResult<(Value, Option<String>)> {
    if RunStatus::read(state) != Some(RunStatus::Running)
        || state["pendingApprovalIds"]
            .as_array()
            .is_some_and(|ids| !ids.is_empty())
    {
        return Err(fail(
            "codevalanche_agent_subscription_quota_retry_state_invalid",
        ));
    }
    let tools = state["toolCalls"]
        .as_array()
        .ok_or_else(|| fail("codevalanche_agent_subscription_quota_retry_source_missing"))?;
    let (index, source) = tools
        .iter()
        .enumerate()
        .rev()
        .find(|(_, t)| t["status"] == "resolved" && quota_details(&t["output"]).is_some())
        .ok_or_else(|| fail("codevalanche_agent_subscription_quota_retry_source_missing"))?;
    let details = quota_details(&source["output"]).unwrap();
    if ["provider", "modelId", "authRoute"]
        .iter()
        .any(|k| details[*k] != checkpoint[*k])
        || checkpoint["logicalScopeId"] != format!("desktop-agent-run:{}", text(&state["runId"]))
        || checkpoint["workspaceId"] != state["workspace"]["id"]
        || !matches!(
            text(&source["capabilityId"]),
            "external_agent.run" | "model.invoke"
        )
    {
        return Err(fail(
            "codevalanche_agent_subscription_quota_retry_identity_mismatch",
        ));
    }
    let input = source
        .get("input")
        .ok_or_else(|| fail("codevalanche_agent_subscription_quota_retry_input_missing"))?;
    let prepared: Vec<&Value> = tools
        .iter()
        .skip(index + 1)
        .filter(|t| {
            t["capabilityId"] == source["capabilityId"]
                && t["providerId"] == source["providerId"]
                && t["cancelPolicy"] == source["cancelPolicy"]
                && codevalanche_projects::fs::json_stringify(&t["input"], false)
                    == codevalanche_projects::fs::json_stringify(input, false)
        })
        .collect();
    if prepared.len() > 1 {
        return Err(fail(
            "codevalanche_agent_subscription_quota_retry_duplicate_prepared",
        ));
    }
    if let Some(prepared) = prepared.first() {
        return match text(&prepared["status"]) {
            "requested" => Ok((source.clone(), Some(text(&prepared["toolCallId"]).into()))),
            "running" => Err(fail(
                "codevalanche_agent_subscription_quota_retry_boundary_ambiguous",
            )),
            _ => Err(fail(
                "codevalanche_agent_subscription_quota_retry_attempt_already_terminal",
            )),
        };
    }
    Ok((source.clone(), None))
}
impl NativeRuntime {
    fn quota_context(&self, ctx: &AgentContext) -> AgentContext {
        let mut ctx = ctx.clone();
        ctx.now = self.clock.now();
        ctx.projects.now = ctx.now.clone();
        ctx
    }
    fn quota_cycle(&self, id: &str) -> AgentResult<Option<SharedQuotaCycle>> {
        Ok(self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(id)
            .and_then(|r| r.quota_cycle.clone()))
    }
    /// Caller holds the shared native admission guard and transitions lock.
    pub(super) fn quota_prepare(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        state: &Value,
    ) -> AgentResult<bool> {
        if self.quota_cycle(id)?.is_some() {
            return Ok(true);
        }
        let current = self.quota_context(ctx);
        let request = logical(scope, id)?;
        let checkpoint = self.services.quota.inspect(&current, scope, id, &request)?;
        let mut claim = None;
        if let Some(checkpoint) = checkpoint {
            let projection = quota::project(&checkpoint);
            let refusal=if checkpoint["lifecycle"]["state"]=="ambiguous"{checkpoint["lifecycle"]["reason"].as_str().ok_or_else(||fail("workspace_subscription_quota_checkpoint_corrupt"))?.to_owned()}else{"subscription_quota_resume_in_progress".into()};
            if let Some(run) = self
                .owned
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .get_mut(id)
            {
                run.quota_pause = Some(projection);
                run.quota_pause_error = Some(refusal);
            }
            match text(&checkpoint["lifecycle"]["state"]) {
                "completed" => {
                    self.services
                        .quota
                        .read_terminal(&current, scope, id, &request)?;
                    if let Some(run) = self
                        .owned
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .get_mut(id)
                    {
                        run.quota_pause = None;
                        run.quota_pause_error = None;
                    }
                    return Ok(false);
                }
                "paused_quota" => {}
                _ => return Ok(false),
            }
            // F04: opening its chat asks for the resume too. While the project is
            // paused or its owner stopped the agent the answer is "not yet", as
            // before the reset; the checkpoint stays for the sweep after that.
            if self.holds_automatic_turn(&scope.workspace_id, &scope.conversation_id) {
                if let Some(run)=self.owned.lock().map_err(|_|fail("run_owner_poisoned"))?.get_mut(id){run.quota_pause_error=Some("workspace_subscription_quota_readiness_reset_not_reached".into());}
                return Ok(false);
            }
            let acquired = match self
                .services
                .quota
                .prepare_resume(&current, scope, id, &request, 30_000)
            {
                Ok(claim) => claim,
                Err(error)
                    if matches!(
                        error.code.as_str(),
                        "workspace_subscription_quota_readiness_reset_not_reached"
                            | "workspace_subscription_quota_readiness_reset_unknown"
                            | "workspace_subscription_quota_readiness_subscription_unavailable"
                    ) =>
                {
                    if let Some(run)=self.owned.lock().map_err(|_|fail("run_owner_poisoned"))?.get_mut(id){run.quota_pause_error=Some(error.code);}
                    return Ok(false)
                }
                Err(error) => return Err(error),
            };
            let prepared = (|| -> AgentResult<()> {
                let (source, existing) = retry_source(state, &checkpoint)?;
                if existing.is_none() {
                    let mut payload = json!({"toolCallId":self.store.allocate_id("tool")?,"capabilityId":source["capabilityId"],"providerId":source["providerId"],"input":source["input"],"cancelPolicy":source["cancelPolicy"]});
                    if let Some(deadline) = source.get("_explicitDeadlineAt") {
                        payload["_explicitDeadlineAt"] = deadline.clone();
                    }
                    self.commit_tool(id, "tool.requested", &payload, &current.now)?;
                }
                Ok(())
            })();
            if let Err(error) = prepared {
                self.services.quota.release(&current, &acquired)?;
                return Err(error);
            }
            claim = Some(acquired);
        }
        let mark = match self.services.quota.watermark(&current, scope) {
            Ok(mark) => mark,
            Err(error) => {
                if let Some(claim) = &claim {
                    self.services.quota.release(&current, claim)?;
                }
                return Err(error);
            }
        };
        let cycle = Arc::new(Mutex::new(QuotaCycle {
            mark,
            claim,
            entered: false,
        }));
        let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
        run.quota_cycle = Some(cycle);
        run.quota_pause = None;
        run.quota_pause_error = None;
        Ok(true)
    }
    pub(super) fn quota_replay(&self, id: &str) -> AgentResult<Option<QuotaReplay>> {
        let Some(cycle) = self.quota_cycle(id)? else {
            return Ok(None);
        };
        let cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
        Ok(cycle.claim.as_ref().map(|claim| {
            let mut provider_request = claim.stored_request()["providerRequest"].clone();
            if let Some(fields) = provider_request.as_object_mut() {
                fields.remove(ACCOUNT_PROOF);
            }
            QuotaReplay {
                provider_request,
                checkpoint: claim.checkpoint().clone(),
            }
        }))
    }
    /// Native invocation preparation boundary, after exact request validation and
    /// before any provider request can cross the captured process boundary.
    pub(super) fn quota_enter(&self, ctx: &AgentContext, id: &str) -> AgentResult<()> {
        let Some(cycle) = self.quota_cycle(id)? else {
            return Ok(());
        };
        let mut cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
        if !cycle.entered {
            if let Some(claim) = &cycle.claim {
                self.services.quota.mark_resumed(
                    &self.quota_context(ctx),
                    claim,
                    &super::operations::runtime_id(),
                )?;
            }
            cycle.entered = true;
        }
        Ok(())
    }
    /// Whether this execution continues a turn its quota pause released.
    pub(super) fn quota_resuming(&self, id: &str) -> AgentResult<bool> {
        let Some(cycle) = self.quota_cycle(id)? else { return Ok(false) };
        let cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
        Ok(cycle.claim.is_some())
    }
    /// The pause of a turn whose native program was never started.
    pub(super) fn pause_before_launch(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        tool: &Value,
        pause: &Value,
    ) -> AgentResult<()> {
        let transition = self.transition_for_scope(scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        self.quota_pause(ctx, scope, id, tool, pause)
    }
    pub(super) fn quota_pause(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        tool: &Value,
        facts: &Value,
    ) -> AgentResult<()> {
        let cycle = self
            .quota_cycle(id)?
            .ok_or_else(|| fail("workspace_subscription_quota_watermark_missing"))?;
        let cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let provider = facts.get("providerRequest").unwrap_or(&Value::Null);
        let details = checked_pause_details(facts.get("quota").unwrap_or(facts), provider)?;
        let (before, after) = cycle.mark.assess()?;
        let current = self.quota_context(ctx);
        let state = self.state_unchecked(id)?;
        let status = state.logic_view()["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| t["toolCallId"] == tool["toolCallId"])
            .map(|t| text(&t["status"]))
            .unwrap_or("");
        if status == "requested" {
            self.commit_tool(
                id,
                "tool.started",
                &super::execution::identity(tool),
                &current.now,
            )?;
        }
        let mut payload = super::execution::identity(tool);
        payload["output"] = json!({"codevalancheSubscriptionQuota":{"format":"codevalanche-agent-subscription-quota/v1","details":details}});
        self.commit_tool(id, "tool.resolved", &payload, &current.now)?;
        let checkpoint = match self.services.quota.pause(
            &current,
            scope,
            id,
            &logical(scope, id)?,
            provider,
            &details,
            &before,
            &after,
        ) {
            Ok(checkpoint) => checkpoint,
            Err(error) => {
                if error.code == "workspace_subscription_quota_ambiguous_repause_unrepresentable" {
                    if let Some(claim) = &cycle.claim {
                        self.services.quota.mark_ambiguous(&current, claim)?;
                    }
                }
                let state = self.state_unchecked(id)?;
                let state = state.logic_view();
                if RunStatus::read(state) != Some(RunStatus::Running)
                    || state["pendingApprovalIds"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty())
                    || state["toolCalls"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|tool| matches!(text(&tool["status"]), "requested" | "running"))
                {
                    return Err(fail("codevalanche_agent_quota_pause_refusal_state_invalid"));
                }
                if !error.code.starts_with("workspace_subscription_quota_")
                    || !error
                        .code
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                {
                    return Err(error);
                }
                self.commit(
                    id,
                    "run.failed",
                    &json!({"reason":error.code}),
                    &current.now,
                )?;
                let state = self.state_unchecked(id)?;
                self.publish_terminal_projection(&current, scope, id, state.logic_view(), None);
                return Err(error);
            }
        };
        let projection = quota::project(&checkpoint);
        self.commit(
            id,
            "run.checkpointed",
            &json!({"pauseKind":"subscription_quota","quotaCheckpoint":projection}),
            &current.now,
        )?;
        let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
        run.quota_pause = Some(projection);
        run.quota_pause_error = Some("subscription_quota_exhausted".into());
        run.quota_cycle = None;
        run.executing = false;
        Ok(())
    }
    pub(super) fn quota_finish(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
    ) -> AgentResult<()> {
        let Some(cycle) = self.quota_cycle(id)? else {
            return Ok(());
        };
        let cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let current = self.quota_context(ctx);
        if let Some(claim) = &cycle.claim {
            if !cycle.entered {
                self.services.quota.release(&current, claim)?;
                if let Some(run) = self
                    .owned
                    .lock()
                    .map_err(|_| fail("run_owner_poisoned"))?
                    .get_mut(id)
                {
                    run.quota_cycle = None;
                }
                return Err(fail(
                    "workspace_subscription_quota_resume_provider_boundary_missing",
                ));
            }
            let state = self.state_unchecked(id)?.try_value()?;
            let conversation_persisted=self.publish_terminal_projection(&current, scope, id, &state, None);
            let digest = sha256_text(&codevalanche_projects::fs::json_stringify(&state, false));
            let response = json!({"requestId":ctx.request_id,"ok":true,"runId":id,"state":state});
            let terminal = json!({"providerTerminalReceipt":{"requestId":ctx.request_id,"runId":id,"ok":true,"stateSha256":digest},"output":response,"effectLedger":{"conversationPersisted":conversation_persisted,"stateSha256":digest},"toolLedger":{"toolCalls":state["toolCalls"]},"continuity":claim.checkpoint()["attempts"].as_array().and_then(|a|a.last()).map(|a|a["continuity"].clone()).unwrap_or(Value::Null),"completedAt":current.now});
            self.services.quota.complete(&current, claim, &terminal)?;
        }
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.quota_cycle = None;
        }
        Ok(())
    }
    pub(super) fn quota_fail(&self, ctx: &AgentContext, id: &str) -> AgentResult<()> {
        let Some(cycle) = self.quota_cycle(id)? else {
            return Ok(());
        };
        let cycle = cycle.lock().map_err(|_| fail("run_owner_poisoned"))?;
        if let Some(claim) = &cycle.claim {
            if cycle.entered {
                self.services
                    .quota
                    .mark_ambiguous(&self.quota_context(ctx), claim)?;
            } else {
                self.services
                    .quota
                    .release(&self.quota_context(ctx), claim)?;
            }
        }
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.quota_cycle = None;
        }
        Ok(())
    }
}
