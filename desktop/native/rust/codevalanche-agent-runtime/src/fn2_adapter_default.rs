//! The model-less run ("Automatic", an `agent_default` choice) of the FN2 adapter:
//! the account's own CLI picks the model, so no model row is offered, none is
//! named at launch and nothing is recorded to resume. What the run holds
//! instead is the feed's lease of the account's native configuration
//! (`provider_routes::native_default`), asked again where Node asks it: before
//! the CLI is started, when its first turn is admitted and before any later
//! prompt is written to it. Already accepted output is never taken back.
use super::{refusal, Fn2AiPort, Fn2Reservation, Program};
use crate::{
    error::AgentError,
    ports::*,
    provider_routes::{
        env::subscription_child,
        managed::NEW_RUN_UNAVAILABLE_MESSAGE,
        native_default::{self, DefaultLease, Launch, Validation},
    },
    AgentContext, AgentResult,
};
use codevalanche_ai_connections::accounts::{process::owned_executable, profiles::Provider};
use serde_json::json;
use std::sync::Arc;

fn unavailable() -> AgentError {
    AgentError::new(409, native_default::UNAVAILABLE, NEW_RUN_UNAVAILABLE_MESSAGE)
}

impl Fn2AiPort {
    /// `acquire` for a choice that names no model.
    pub(super) fn acquire_default(&self, ctx: &AgentContext, request: &AcquireModel, default: &NativeDefault) -> AgentResult<ModelAdmission> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        let provider = match request.choice.harness_id.as_str() {
            "codex" => Provider::Codex,
            "claude-code" => Provider::Claude,
            _ => return Err(refusal("native_harness_not_qualified")),
        };
        let executable = owned_executable(&snapshot.context, provider).ok_or_else(|| refusal("native_executable_unavailable"))?;
        let command = executable.path.to_str().map(str::to_owned);
        let workspace = request.workspace.to_str().ok_or_else(|| refusal("native_path_unrepresentable"))?;
        // The request validator: the choice the run was admitted under is the choice it names,
        // the turn is not a retained one, and the workspace is the one the run was created in.
        let root_ref = format!("local:{workspace}");
        let valid = native_default::validated_root(
            &snapshot.context,
            &snapshot.context.env,
            &Validation { owned: &default.owned, selected: &default.choice, harness_turn: default.harness_turn, root_ref: Some(&root_ref), workspace_root: Some(default.workspace_root.as_deref().unwrap_or(workspace)) },
        );
        if valid.is_none() {
            return Err(unavailable());
        }
        let lease = native_default::capture(
            &snapshot.context,
            &snapshot.context.env,
            &Launch { driver_id: &request.choice.driver_id, harness_id: &request.choice.harness_id, choice: &default.choice, workspace_root: workspace, command: command.as_deref() },
        )?;
        if !snapshot.is_current() {
            return Err(refusal("native_credentials_stale"));
        }
        // The account's own reading, at the exact home the CLI starts in.
        let mut usage_context = snapshot.context.clone();
        if let Some(home) = lease.env().get("CODEX_HOME") {
            usage_context.env.insert("CODEX_HOME".into(), home.clone());
        }
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: serde_json::Value::Null,
            // The legacy connection id is what usage is published under.
            connection: json!({
                "connectionId": request.choice.connection_id,
                "driverId": request.choice.driver_id,
                "signedIn": true,
                "usageConnectionId": lease.legacy_connection_id(),
            }),
            model: json!({}),
            credential_generation: snapshot
                .context
                .env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION")
                .ok_or_else(|| refusal("native_credential_generation_missing"))?
                .into(),
            bound_usage: super::usage::bound(&usage_context, &request.choice, Some(lease.legacy_connection_id())),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => return Ok(ModelAdmission::QuotaPaused(value)),
            InvocationAdmission::Ready(lease) => lease,
        };
        // The CLI starts in the account's exact home, as the lease has it.
        let environment = lease.env().clone();
        let account_binding = {
            let mut context = snapshot.context.clone();
            context.env = environment.clone();
            let home = provider.home(&context).ok_or_else(|| refusal("native_account_home_missing"))?;
            let binding = super::accounts::AccountBinding::observe(provider, home, &environment);
            binding.login.as_ref().ok_or_else(|| refusal("native_account_credentials_unavailable"))?;
            Some(binding)
        };
        // Nothing the app holds goes with it, as for an exact model (`managed::launch_run`).
        let environment = subscription_child(&request.choice.harness_id, &environment);
        let reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: super::run_approval(request),
            facts,
            snapshot,
            executable: Program::Native(executable),
            invocation,
            cwd: request.workspace.clone(),
            environment,
            account_binding,
            engine: None,
            connection: None,
            default_lease: Some(lease),
            acp: None,
            zcode: None,
            pi: None,
            muse: None,
            opencode: None,
        };
        reservation.assert_current()?;
        reservation.assert_default()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }
}

impl Fn2Reservation {
    /// Whether the account's native configuration is still the one the run was admitted under.
    pub(super) fn assert_default(&self) -> AgentResult<()> {
        self.default_lease.as_ref().map_or(Ok(()), DefaultLease::assert_current)
    }
}
