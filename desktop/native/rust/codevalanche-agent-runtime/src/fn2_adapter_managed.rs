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

/// A run nobody watches (`exactConnection`, an automation) stays on the account it was
/// saved with. A person's choice may be carried to the connection that replaced its own
/// (`replaced_primary_connection`); here that could be another account, so the run is
/// refused. The id of a CLI login not read yet names no account, and is carried as before.
pub(super) fn keep_exact_connection(ctx: &fn2::Context, request: &AcquireModel, facts: &ModelFacts) -> AgentResult<()> {
    let choice = &request.choice;
    let replaced = facts.connection["connectionId"] != choice.connection_id
        && saved_profile(ctx, &choice.driver_id, &choice.connection_id).is_none()
        && choice.connection_id != crate::runtime::plan_stores::codex_threads::connection_id(&choice.driver_id, None);
    if replaced && request.provider_request["input"]["exactConnection"] == true {
        return Err(super::refusal("automation_connection_binding_unavailable"));
    }
    Ok(())
}

/// `offered_model`, then (for a managed id on a route that binds a lease) any
/// model the provider's default connection offers.
pub(super) fn offered(ctx: &fn2::Context, metadata: &fn2::json::Value, choice: &ModelChoice) -> AgentResult<(Value, Value)> {
    if choice.driver_id == "codex" && choice.harness_id == "codex"
        && choice.connection_id.starts_with("cvconn_") && metadata["codexModelDiscovery"].is_object()
    {
        // Once the catalog is per account, a provider-wide match cannot prove
        // another profile offered this model. Use the existing exact lookup.
        let legacy = fn2::feed::codex_catalog_connection(ctx, &choice.connection_id)
            .ok_or_else(|| super::refusal("model_choice_not_offered"))?;
        let scoped = ModelChoice { connection_id: legacy.clone(), ..choice.clone() };
        let (mut model, mut connection) = super::offered_model_on(metadata, &scoped)?;
        if model["connections"].as_array().is_some_and(|peers| peers.iter().any(|peer| {
            peer["connectionId"] == legacy && peer["catalogState"] == "unread"
        })) {
            return Err(super::refusal("model_choice_not_offered"));
        }
        model["modelChoice"]["connectionId"] = json!(choice.connection_id);
        connection["connectionId"] = json!(choice.connection_id);
        return Ok((model, connection));
    }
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
        .or_else(|| signed_in_profile_model(ctx, metadata, choice))
        .ok_or_else(|| AgentError::new(409, "model_choice_not_offered", "model_choice_not_offered"))?;
    let mut connection = metadata["connections"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["driverId"] == choice.driver_id))
        .map(fn2::json_compat::to_host)
        .unwrap_or_else(|| json!({"driverId": choice.driver_id}));
    connection["connectionId"] = json!(choice.connection_id);
    Ok((model, connection))
}

/// The saved profile `connection` names, of an account signed in inside the app.
/// It is not a row of the feed while the CLI's default login is missing.
pub(super) fn saved_profile(ctx: &fn2::Context, driver: &str, connection: &str) -> Option<fn2::json::Value> {
    let provider = match driver {
        "codex" => super::Provider::Codex,
        "anthropic-cli" => super::Provider::Claude,
        _ => return None,
    };
    super::accounts::profile_row(ctx, provider, connection)
}

/// The catalog's own row for a model picked on an account signed in only inside
/// the app. `models` keeps what the CLI's default login can run, so on a new
/// computer, where that login does not exist, it is empty and every model of the
/// connected account was refused. The account's own login answers instead; one
/// that is signed out, a provider switched off and a harness that cannot run
/// here stay refused.
fn signed_in_profile_model(ctx: &fn2::Context, metadata: &fn2::json::Value, choice: &ModelChoice) -> Option<Value> {
    if !matches!((choice.driver_id.as_str(), choice.harness_id.as_str()), ("codex", "codex") | ("anthropic-cli", "claude-code")) {
        return None;
    }
    let profile = saved_profile(ctx, &choice.driver_id, &choice.connection_id)?;
    if profile["signedIn"] != true && profile["credentialPresent"] != true
        || fn2::models::activation_refusal(ctx, &choice.driver_id).is_some()
    {
        return None;
    }
    let row = metadata["catalogModels"].as_array()?.iter().find(|row| {
        row["provider"] == choice.driver_id
            && row["isStaticPlaceholder"] != true
            && row["id"].as_str().and_then(|id| id.split_once(':')).is_some_and(|(_, model)| model == choice.model_id)
            && row["harnessAvailability"].as_array().is_some_and(|rows| rows.iter().any(|one| one["harnessId"] == choice.harness_id && one["executable"] == true))
    })?;
    let mut model = fn2::json_compat::to_host(row);
    model["providerStatus"] = json!("ready");
    model["modelChoice"] = json!({"connectionId":choice.connection_id,"driverId":choice.driver_id,"modelId":choice.model_id,"harnessId":choice.harness_id});
    Some(model)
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
