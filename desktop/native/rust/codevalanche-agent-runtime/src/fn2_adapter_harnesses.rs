//! The FN2 adapter's per-harness admissions (ACP agents, Z Code, Pi, Muse, OpenCode):
//! each checks its own request, holds its program and builds the child's environment.
//! Split from `fn2_adapter.rs` (execution 36) so the adapter stays under its line cap.
use super::*;

impl Fn2AiPort {
    /// `acpExternalAgentProvider.ts`'s admission, then the held program and the
    /// child's environment. Node's codes are the run's failure codes.
    pub(super) fn acquire_acp(&self, ctx: &AgentContext, request: &AcquireModel, snapshot: fn2::secrets::CredentialSnapshot) -> AgentResult<ModelAdmission> {
        use crate::acp_connections::{admission, program::AcpProgram};
        let env = snapshot.context.env.clone();
        let admitted = admission::admit(&admission::Request {
            input: &request.provider_request["input"],
            policy_context: &request.provider_request["policyContext"],
            workspace: &request.workspace,
            env: &env,
            platform: if cfg!(windows) { "win32" } else { std::env::consts::OS },
        })
        .map_err(|code| AgentError::new(409, &code, &code))?;
        let program = AcpProgram::open(&admitted)?;
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: serde_json::json!({}),
            connection: serde_json::json!({"connectionId": request.choice.connection_id, "driverId": "acp", "signedIn": true}),
            credential_generation: snapshot.context.env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION").unwrap_or("acp-no-credential").into(),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => return Ok(ModelAdmission::QuotaPaused(value)),
            InvocationAdmission::Ready(lease) => lease,
        };
        let reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: run_approval(request),
            facts,
            snapshot,
            executable: Program::ThirdParty(Box::new(program)),
            invocation,
            cwd: admitted.cwd.clone(),
            environment: admitted.environment.clone(),
            account_binding: None,
            acp: Some(admitted),
            zcode: None,
            pi: None,
            muse: None,
            engine: None,
            connection: None,
            opencode: None,
            default_lease: None,
        };
        reservation.assert_current()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }
    /// `zcodeCliExternalAgentProvider.ts`'s admission (Node's order and
    /// sentences), then the held program: ZCode's own Electron, else the
    /// person's `node`, running the person's `zcode.cjs app-server`.
    pub(super) fn acquire_zcode(&self, ctx: &AgentContext, request: &AcquireModel, snapshot: fn2::secrets::CredentialSnapshot) -> AgentResult<ModelAdmission> {
        use crate::zcode::{admission, install, program::ZCodeProgram};
        let env = snapshot.context.env.clone();
        let admitted = admission::admit_with_catalog(
            &admission::Request {
                input: &request.provider_request["input"],
                policy_context: &request.provider_request["policyContext"],
                run_id: request.provider_request["runId"].as_str(),
                workspace: &request.workspace,
                env: &env,
            },
            &|| install::inspect(&snapshot.context, &env),
            &|path| install::load_api_key(path).map_err(str::to_owned),
            Some(&|installation, id| {
                if !snapshot.is_current() || request.choice.model_id != id
                    || !request.choice.matches(&request.provider_request["policyContext"]["modelChoice"])
                {
                    return None;
                }
                let model = fn2::models::zcode::confirmed_extra(
                    &snapshot.context, installation.runtime.as_ref()?,
                    &installation.bundle_path, &installation.provider_config_path, id,
                )?;
                snapshot.is_current().then_some(model)
            }),
        )
        .map_err(|refusal| AgentError::new(409, &refusal.code, &refusal.message))?;
        let program = ZCodeProgram::open(&admitted)?;
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: serde_json::json!({}),
            connection: serde_json::json!({"connectionId": request.choice.connection_id, "driverId": "zai-plan", "signedIn": true}),
            credential_generation: snapshot.context.env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION").unwrap_or("zcode-no-credential").into(),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => return Ok(ModelAdmission::QuotaPaused(value)),
            InvocationAdmission::Ready(lease) => lease,
        };
        let reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: run_approval(request),
            facts,
            snapshot,
            executable: Program::ThirdParty(Box::new(program)),
            invocation,
            cwd: admitted.cwd.clone(),
            environment: admitted.environment.clone(),
            account_binding: None,
            acp: None,
            zcode: Some(admitted),
            pi: None,
            muse: None,
            engine: None,
            connection: None,
            opencode: None,
            default_lease: None,
        };
        reservation.assert_current()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }
}
impl Fn2AiPort {
    /// `piExternalAgentProvider.ts`'s admission (Node's order and codes), then the
    /// held program: the stored launch on the person's own `node`.
    pub(super) fn acquire_pi(&self, ctx: &AgentContext, request: &AcquireModel, snapshot: fn2::secrets::CredentialSnapshot) -> AgentResult<ModelAdmission> {
        use crate::pi::{admission, program::PiProgram};
        let env = snapshot.context.env.clone();
        let admitted = admission::admit(
            &admission::Request {
                input: &request.provider_request["input"],
                policy_context: &request.provider_request["policyContext"],
                run_id: request.provider_request["runId"].as_str(),
                workspace: &request.workspace,
                env: &env,
            },
            self.credentials.as_ref(),
        )
        .map_err(|code| AgentError::new(409, &code, &code))?;
        let program = PiProgram::open(&admitted)?;
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: serde_json::json!({}),
            connection: serde_json::json!({"connectionId": request.choice.connection_id, "driverId": "pi", "signedIn": true}),
            credential_generation: snapshot.context.env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION").unwrap_or("pi-no-credential").into(),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => return Ok(ModelAdmission::QuotaPaused(value)),
            InvocationAdmission::Ready(lease) => lease,
        };
        let reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: run_approval(request),
            facts,
            snapshot,
            executable: Program::ThirdParty(Box::new(program)),
            invocation,
            cwd: admitted.cwd.clone(),
            environment: admitted.environment.clone(),
            account_binding: None,
            acp: None,
            zcode: None,
            pi: Some(admitted),
            muse: None,
            engine: None,
            connection: None,
            opencode: None,
            default_lease: None,
        };
        reservation.assert_current()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }
    /// `museExternalAgentProvider.ts`'s admission (Node's order and codes), then the
    /// held program: the stored publisher binary.
    pub(super) fn acquire_muse(&self, ctx: &AgentContext, request: &AcquireModel, snapshot: fn2::secrets::CredentialSnapshot) -> AgentResult<ModelAdmission> {
        use crate::muse::{admission, program::MuseProgram};
        let env = snapshot.context.env.clone();
        let admitted = admission::admit(
            &admission::Request {
                input: &request.provider_request["input"],
                policy_context: &request.provider_request["policyContext"],
                run_id: request.provider_request["runId"].as_str(),
                workspace: &request.workspace,
                env: &env,
            },
            self.credentials.as_ref(),
        )
        .map_err(|code| AgentError::new(409, &code, &code))?;
        let program = MuseProgram::open(&admitted)?;
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: serde_json::json!({}),
            connection: serde_json::json!({"connectionId": request.choice.connection_id, "driverId": "muse", "signedIn": true}),
            credential_generation: snapshot.context.env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION").unwrap_or("muse-no-credential").into(),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => return Ok(ModelAdmission::QuotaPaused(value)),
            InvocationAdmission::Ready(lease) => lease,
        };
        let reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: run_approval(request),
            facts,
            snapshot,
            executable: Program::ThirdParty(Box::new(program)),
            invocation,
            cwd: admitted.cwd.clone(),
            environment: admitted.environment.clone(),
            account_binding: None,
            acp: None,
            zcode: None,
            pi: None,
            muse: Some(admitted),
            engine: None,
            connection: None,
            opencode: None,
            default_lease: None,
        };
        reservation.assert_current()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }

    /// `opencodeExternalAgentProvider.ts`'s admission (Node's order and codes), then the
    /// held program: the stored publisher binary.
    pub(super) fn acquire_opencode(&self, ctx: &AgentContext, request: &AcquireModel, snapshot: fn2::secrets::CredentialSnapshot) -> AgentResult<ModelAdmission> {
        use crate::opencode::{admission, program::OpenCodeProgram};
        let env = snapshot.context.env.clone();
        // `randomBytes(32).toString("hex")`: the server's own password, for this run only.
        let password: String = rand::random::<[u8; 32]>().iter().map(|b| format!("{b:02x}")).collect();
        let admitted = admission::admit(
            &admission::Request {
                input: &request.provider_request["input"],
                policy_context: &request.provider_request["policyContext"],
                run_id: request.provider_request["runId"].as_str(),
                workspace: &request.workspace,
                env: &env,
            },
            self.credentials.as_ref(),
            &password,
        )
        .map_err(|code| AgentError::new(409, &code, &code))?;
        let program = OpenCodeProgram::open(&admitted)?;
        let facts = ModelFacts {
            choice: request.choice.clone(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: serde_json::json!({}),
            connection: serde_json::json!({"connectionId": request.choice.connection_id, "driverId": "opencode", "signedIn": true}),
            credential_generation: snapshot.context.env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION").unwrap_or("opencode-no-credential").into(),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => return Ok(ModelAdmission::QuotaPaused(value)),
            InvocationAdmission::Ready(lease) => lease,
        };
        let reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: run_approval(request),
            facts,
            snapshot,
            executable: Program::ThirdParty(Box::new(program)),
            invocation,
            cwd: admitted.cwd.clone(),
            environment: admitted.environment.clone(),
            account_binding: None,
            acp: None,
            zcode: None,
            pi: None,
            muse: None,
            engine: None,
            connection: None,
            opencode: Some(admitted),
            default_lease: None,
        };
        reservation.assert_current()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }
}
