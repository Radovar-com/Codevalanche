//! Acquiring the metadata-only program lease for the selected connection.
use super::{
    accounts, fn2, managed, metadata_child_environment, metadata_codex_policy_revision,
    metadata_home_generation, owned_executable, refusal, verify_metadata_connection,
    AgentError, AgentResult, Fn2AiPort, MetadataProgramLease, ProgramMetadataQuery, Provider,
};

impl Fn2AiPort {
    /// Metadata-only custody of a qualified CLI and exact account generation.
    /// This path never reserves invocation quota or obtains a ModelReservation.
    pub fn metadata_program(
        &self,
        query: &ProgramMetadataQuery,
    ) -> AgentResult<MetadataProgramLease> {
        if !query.workspace.is_absolute()
            || codevalanche_projects::fs::assert_physical_directory(&query.workspace).is_err()
        {
            return Err(refusal("native_workspace_unavailable"));
        }
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        let mut laps = codevalanche_projects::answer_steps::Laps::start();
        let configured = || accounts::configured_slot_resolves(&snapshot.context, &query.driver_id, &query.connection_id)
            || managed::saved_profile(&snapshot.context, &query.driver_id, &query.connection_id).is_some();
        let verify = |metadata: &_| verify_metadata_connection(
            metadata, &query.driver_id, &query.connection_id,
            query.native_account_ref.as_deref(), configured,
        );
        let metadata = self.owner
            .connection_models(&snapshot.context, &query.driver_id, &query.connection_id, |held| verify(held).is_ok())
            .map_err(|_| refusal("native_metadata_unavailable"));
        laps.lap("models");
        verify(&*metadata?)?;
        let provider = match query.harness_id.as_str() {
            "codex" => Provider::Codex,
            "claude-code" => Provider::Claude,
            _ => return Err(refusal("native_metadata_harness_unavailable")),
        };
        let executable = owned_executable(&snapshot.context, provider)
            .ok_or_else(|| refusal("native_executable_unavailable"))?;
        let binary_identity = executable.identity();
        let runtime_version = if provider == Provider::Codex {
            fn2::qualification::resolve_trusted_codex(&snapshot.context)
                .ok()
                .filter(|trusted| trusted.path == executable.path)
                .map(|trusted| trusted.version)
        } else {
            None
        };
        let mut environment = snapshot.context.env.clone();
        let account_provider = match query.driver_id.as_str() {
            "codex" => Some(Provider::Codex),
            "anthropic-cli" => Some(Provider::Claude),
            _ => None,
        };
        let profiled = match account_provider {
            Some(account) => accounts::bind_profile_home(&snapshot.context, account, &query.connection_id, &mut environment)?,
            None => false,
        };
        // The executor and metadata readers name the same home (separate history).
        if provider == Provider::Codex && !profiled {
            let account = (query.driver_id == "codex").then_some((query.connection_id.as_str(), self.codex_prepare.as_ref()));
            accounts::bind_codex_home(&snapshot.context, &mut environment, account, None)?;
        }
        let account_binding = account_provider
            .map(|provider| {
                let mut context = snapshot.context.clone();
                context.env = environment.clone();
                let home = provider
                    .home(&context)
                    .ok_or_else(|| refusal("native_account_home_missing"))?;
                Ok::<_, AgentError>(accounts::AccountBinding::observe(provider, home, &environment))
            })
            .transpose()?;
        let mut home_context = snapshot.context.clone();
        home_context.env = environment.clone();
        let profile_home = provider
            .home(&home_context)
            .ok_or_else(|| refusal("native_account_home_missing"))?;
        let generation = snapshot
            .context
            .env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION")
            .ok_or_else(|| refusal("native_credential_generation_missing"))?
            .to_owned();
        let home_identity = metadata_home_generation(&profile_home, &generation)?;
        let policy_revision = if provider == Provider::Codex {
            Some(metadata_codex_policy_revision(
                &query.workspace,
                &profile_home,
            )?)
        } else {
            None
        };
        let mut scoped = snapshot.context.clone();
        scoped.env = environment;
        let environment = metadata_child_environment(provider, &mut scoped);
        let lease = MetadataProgramLease {
            snapshot,
            executable,
            harness_id: query.harness_id.clone(),
            workspace: query.workspace.clone(),
            environment,
            account_binding,
            binary_identity,
            profile_home,
            generation,
            home_identity,
            policy_revision,
            runtime_version,
            query_connection: query.connection_id.clone(),
            native_account_ref: query.native_account_ref.clone(),
        };
        lease.assert_current()?;
        Ok(lease)
    }
}
