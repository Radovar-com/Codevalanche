//! The managed-connection side of the FN2 adapter: a `cvconn_` choice that the
//! models answer does not list is offered on the routes that bind a lease, and
//! every route's launch goes through one call that binds it.
use crate::{error::AgentError, ports::*, provider_routes::launch, AgentResult};
use codevalanche_ai_connections::{
    self as fn2,
    connections_runtime::{legacy_alias, LeaseError, RunLease, RuntimeAuthority},
};
use serde_json::{json, Value};
use std::sync::Arc;

const ANTHROPIC: &str = "anthropic";

/// The connection generation selected before resolving this API-key run's model.
pub(super) struct AnthropicAdmissionSource(Result<Option<RunLease>, LeaseError>);

impl AnthropicAdmissionSource {
    pub(super) fn model_catalog(&self, owner: &fn2::domain::AiConnections, context: &fn2::Context) -> AgentResult<Arc<fn2::json::Value>> {
        owner
            .anthropic_api_key_models(context)
            .map(Arc::new)
            .map_err(|_| super::refusal("native_metadata_unavailable"))
    }
    fn current<'a>(&'a self, authority: &RuntimeAuthority) -> AgentResult<Option<&'a RunLease>> {
        use crate::provider_routes::managed::{bind_error, CLAUDE_ROTATED_MESSAGE, NEW_RUN_UNAVAILABLE_MESSAGE};
        let expected = self.0.as_ref().map_err(|code| bind_error(code, true))?.as_ref();
        match expected {
            Some(lease) if !authority.is_current(lease) => {
                return Err(AgentError::new(409, "claude_cli_credential_rotated", CLAUDE_ROTATED_MESSAGE));
            }
            Some(lease) if !authority.is_eligible_for_new_run(lease) => {
                return Err(AgentError::new(409, "connection_new_run_unavailable", NEW_RUN_UNAVAILABLE_MESSAGE));
            }
            None if !authority.is_ambient_current(Some(ANTHROPIC)) => {
                return Err(AgentError::new(409, "claude_cli_credential_rotated", CLAUDE_ROTATED_MESSAGE));
            }
            _ => {}
        }
        Ok(expected)
    }
}

pub(super) fn acquire_facts(
    port: &super::Fn2AiPort,
    snapshot: &fn2::secrets::CredentialSnapshot,
    choice: &ModelChoice,
) -> AgentResult<(ModelFacts, Option<AnthropicAdmissionSource>)> {
    let scope = (choice.harness_id == "claude-code"
        && choice.driver_id == ANTHROPIC
        && (choice.connection_id.starts_with("cvconn_")
            || legacy_alias(ANTHROPIC).as_deref() == Some(choice.connection_id.as_str())))
        .then(|| AnthropicAdmissionSource(port.connections.capture(&choice.connection_id, ANTHROPIC)));
    let facts = port.facts(snapshot, choice, || match &scope {
        Some(source) => source.model_catalog(&port.owner, &snapshot.context)
            .map(|metadata| port.owner.admit_listed_model(metadata, &choice.driver_id, &choice.model_id)),
        None => port.owner.run_selection_models(
            &snapshot.context, &choice.driver_id, &choice.harness_id,
            &choice.connection_id, &choice.model_id,
        ).map(|metadata| port.owner.admit_listed_model(metadata, &choice.driver_id, &choice.model_id))
        .map_err(|_| super::refusal("native_metadata_unavailable")),
    })?;
    Ok((facts, scope))
}

/// `offered_model`, then (for a managed id on a route that binds a lease) any
/// model the provider's default connection offers.
pub(super) fn offered(ctx: &fn2::Context, metadata: &fn2::json::Value, choice: &ModelChoice) -> AgentResult<(Value, Value)> {
    let direct = super::offered_model(metadata, choice);
    // Node has no catalog check on the connection: the lease is captured at
    // launch and an id native does not publish is refused there with its own code.
    let managed = choice.connection_id.starts_with("cvconn_")
        && (crate::provider_routes::managed::binds_lease(&choice.harness_id, &choice.driver_id) || native_source(ctx, choice))
        && direct.as_ref().is_err_and(|error| error.code == "model_choice_not_offered" || error.code == "model_connection_unavailable");
    if !managed {
        return direct;
    }
    let model = metadata["models"]
        .as_array()
        .and_then(|rows| {
            rows.iter().find(|model| {
                let offered = &model["modelChoice"];
                offered["driverId"] == choice.driver_id && offered["modelId"] == choice.model_id && offered["harnessId"] == choice.harness_id
            })
        })
        .map(fn2::json_compat::to_host)
        .ok_or_else(|| AgentError::new(409, "model_choice_not_offered", "model_choice_not_offered"))?;
    let mut connection = metadata["connections"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["driverId"] == choice.driver_id))
        .map(fn2::json_compat::to_host)
        .unwrap_or_else(|| json!({"driverId": choice.driver_id}));
    connection["connectionId"] = json!(choice.connection_id);
    Ok((model, connection))
}

/// Whether `choice` names the configured identity of the native source it runs
/// over: the driver's slot, or a managed account profile of its harness.
fn native_source(ctx: &fn2::Context, choice: &ModelChoice) -> bool {
    use fn2::configured::{guard::slot_of, identity};
    let Some(slot) = slot_of(&choice.driver_id) else { return false };
    let root = ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(str::to_owned).unwrap_or_else(|| ctx.user_data.to_string_lossy().into_owned());
    let env = identity::Env::new(Some(&root));
    let harness = match choice.driver_id.as_str() {
        "codex" => Some("codex"),
        "anthropic-cli" => Some("claude-code"),
        _ => None,
    };
    identity::read_slot(&env, slot).as_deref() == Some(choice.connection_id.as_str())
        || harness.is_some_and(|harness| identity::configured_profiles(&env, harness).iter().any(|p| p.configured_connection_id == choice.connection_id))
}

/// The environment (and the engine and connection holds) a run is launched
/// with, for whichever route its choice names.
pub(super) fn launch_run(
    ctx: &fn2::Context,
    env: &std::collections::BTreeMap<String, String>,
    request: &AcquireModel,
    adapter: (&Option<crate::provider_routes::engine::projects::Verifier>, &Arc<dyn crate::provider_routes::engine::EngineStarter>, &Arc<RuntimeAuthority>),
    cache_authority: Option<&crate::provider_routes::codex_managed::CacheAuthority>,
    anthropic_source: Option<AnthropicAdmissionSource>,
) -> AgentResult<launch::Launched> {
    if let Some(source) = &anthropic_source {
        source.current(adapter.2)?;
    }
    let launched = launch::launch(
        launch::route_of(&request.choice.harness_id, &request.choice.driver_id),
        &launch::LaunchInput {
            ctx,
            raw_env: env,
            choice: &request.choice,
            workspace_id: &request.workspace_id,
            conversation_id: &request.conversation_id,
            run_id: request.provider_request["runId"].as_str().unwrap_or(""),
            request: &request.provider_request,
            projects: adapter.0.as_ref(),
            starter: adapter.1.clone(),
            cancelled: &|| request.stop.load(std::sync::atomic::Ordering::SeqCst),
            connections: adapter.2.clone(),
            notice: request.notice.as_deref().map(|notice| notice as &dyn Fn(&str)),
            cache_authority,
        },
    )?;
    if let Some(source) = anthropic_source {
        let expected = source.current(adapter.2)?.map(RunLease::connection_id);
        let actual = launched.connection.as_ref().and_then(|run| run.lease()).map(RunLease::connection_id);
        if expected != actual {
            return Err(super::refusal("connection_binding_unavailable"));
        }
    }
    Ok(launched)
}
