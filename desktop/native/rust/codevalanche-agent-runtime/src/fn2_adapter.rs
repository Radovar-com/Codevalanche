//! FN2 primitive in-process adapter. No whole runtime route delegation.
use crate::{ports::*, AgentContext, AgentError, AgentResult};
use codevalanche_ai_connections::{
    self as fn2,
    accounts::{
        process::{owned_executable, NativeExecutable},
        profiles::Provider,
    },
    domain::AiConnections,
    json::Value as CatalogValue,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
#[path = "fn2_adapter_accounts.rs"]
mod accounts;
#[path = "fn2_adapter_managed.rs"]
mod managed;
#[path = "fn2_adapter_default.rs"]
mod default_run;
#[path = "fn2_adapter_metadata.rs"]
mod metadata;
#[path = "fn2_adapter_metadata_program.rs"]
mod metadata_program;
#[path = "fn2_adapter_usage.rs"]
mod usage;
#[path = "fn2_adapter_harnesses.rs"]
mod harnesses;
pub use metadata::{MetadataCodexSession, MetadataProgramLease, ProgramMetadataQuery};
use metadata::{metadata_codex_policy_revision, metadata_home_generation};
pub use accounts::CodexPrepare;
/// Host-only project environment. Never part of provider_request/toolInput.
pub struct ProjectEnvironment {
    pub environment: std::collections::BTreeMap<String, String>,
    pub private_values: Vec<String>,
    /// The variables the project itself sets, already part of `environment`.
    pub own: std::collections::BTreeMap<String, String>,
}
pub type ProjectEnvironmentReader = Arc<dyn Fn(&AgentContext, &AcquireModel, &std::collections::BTreeMap<String, String>) -> AgentResult<Option<ProjectEnvironment>> + Send + Sync>;
#[derive(Clone)]
pub struct Fn2AiPort {
    project_environment: Option<ProjectEnvironmentReader>,
    project_own: std::collections::BTreeMap<String, String>,
    private_environment_values: Vec<String>,
    owner: Arc<AiConnections>,
    context: fn2::Context,
    invocation: Arc<dyn ModelInvocationAuthority>,
    third_party: Arc<dyn ThirdPartyMaterialPort>,
    codex_prepare: Option<accounts::CodexPrepare>,
    starter: Arc<dyn crate::provider_routes::engine::EngineStarter>,
    projects: Option<crate::provider_routes::engine::projects::Verifier>,
    connections: Arc<fn2::connections_runtime::RuntimeAuthority>,
    /// The managed-key owner of the dedicated harnesses (Pi, Muse, OpenCode with a key).
    credentials: Arc<dyn crate::dedicated::Credentials>,
    /// L5h: the active sign-in session's claims, which a managed local Codex
    /// run's cache affinity is bound to (none: no affinity).
    session_claims: Option<Arc<dyn Fn() -> Option<crate::provider_routes::cache_authority::SessionClaims> + Send + Sync>>,
}
fn refusal(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
/// n10 M0-8: the run's login no longer holds. The code stays the one every
/// reader knows; `details.reason` says why, never which account.
fn account_stale(change: accounts::AccountChange) -> AgentError {
    let mut error = refusal("native_account_credentials_stale");
    error.details = Some(json!({"reason": change.reason()}));
    error
}
/// How a harness is named to the owner.
fn harness_label(harness: &str) -> &str {
    match harness {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "gemini-cli" => "Gemini CLI",
        "zcode" => "ZCode",
        other => other,
    }
}
/// SOL-24n 0018 (t22, the second of three queued messages): the run started
/// while the model list was being rebuilt (a runtime pack had just been
/// installed), the catalog answered without the model the first message had
/// run on 34 s earlier, and the run was refused `model_choice_not_offered`.
/// The queue then held the third message behind "an earlier message failed".
/// RETIRED HERE: one read of the catalog decided. A choice it does not list
/// is read again, once a second, a few times, before the refusal stands; a
/// model that is really gone is refused as before, a few seconds later.
const OFFER_REREADS: usize = 5;
fn offered_after_catalog_settles<T, M>(
    mut read: impl FnMut() -> AgentResult<M>,
    mut pick: impl FnMut(&M) -> AgentResult<T>,
    rereads: impl Fn() -> usize,
    mut wait: impl FnMut(),
) -> AgentResult<AgentResult<T>> {
    let mut metadata = read()?;
    let mut attempt = 0;
    loop {
        match pick(&metadata) {
            Err(error) if error.code == "model_choice_not_offered" && attempt < rereads() => {
                attempt += 1;
                wait();
                metadata = read()?;
            }
            outcome => return Ok(outcome),
        }
    }
}
/// The offered model a choice names. The offer binds each model to ONE harness
/// (the one last chosen for its provider), but a conversation keeps the
/// harness it already runs on: a local model picked in a Claude Code
/// conversation (check of 1.1.56, 11 Nov 2026) was refused with
/// `model_choice_not_offered` and the run ended with no answer, although
/// Claude Code is a harness local models run on. A choice is offered when the
/// model lists its harness as executable here; when the harness cannot run it
/// here the refusal says so in plain words.
fn offered_model(metadata: &CatalogValue, choice: &ModelChoice) -> AgentResult<(Value, Value)> {
    match offered_model_on(metadata, choice) {
        Err(error) if error.code == "model_choice_not_offered" => match replaced_primary_connection(metadata, choice) {
            Some(rebound) => offered_model_on(metadata, &rebound).map_err(|_| error),
            None => Err(error),
        },
        outcome => outcome,
    }
}
/// Bug 14 (5 Dec 2026, D's probes on 1.1.78.2/1.1.78.3): on a fresh profile
/// the signed-in Claude CLI first showed under one connection id that was then
/// replaced; a model picked meanwhile was refused `model_choice_not_offered`
/// and the message got no answer. A choice whose connection the catalog no
/// longer knows at all is carried to the ONE primary connection (no profile:
/// not a second account) of the same provider. Never when the old connection
/// is still listed, never when two connections could be meant.
fn replaced_primary_connection(metadata: &CatalogValue, choice: &ModelChoice) -> Option<ModelChoice> {
    let rows = |key: &str| metadata[key].as_array().map(Vec::as_slice).unwrap_or_default();
    let known = rows("connections").iter().any(|row| row["connectionId"] == choice.connection_id)
        || rows("models").iter().any(|model| {
            model["modelChoice"]["connectionId"] == choice.connection_id
                || model["connections"].as_array().is_some_and(|peers| peers.iter().any(|peer| peer["connectionId"] == choice.connection_id))
        });
    if known {
        return None;
    }
    let same_provider: Vec<&CatalogValue> = rows("connections").iter().filter(|row| row["driverId"] == choice.driver_id).collect();
    let [only] = same_provider.as_slice() else { return None };
    let primary = only["profileId"].as_str().is_none_or(str::is_empty);
    let id = only["connectionId"].as_str().filter(|_| primary)?;
    Some(ModelChoice { connection_id: id.to_owned(), ..choice.clone() })
}
fn offered_model_on(metadata: &CatalogValue, choice: &ModelChoice) -> AgentResult<(Value, Value)> {
    let same_model = |model: &&CatalogValue| {
        let offered = &model["modelChoice"];
        offered["driverId"] == choice.driver_id
            && offered["modelId"] == choice.model_id
            && (offered["connectionId"] == choice.connection_id
                || model["connections"].as_array().is_some_and(|peers| {
                    peers
                        .iter()
                        .any(|peer| peer["connectionId"] == choice.connection_id)
                }))
    };
    let rows = metadata["models"].as_array();
    let exact = rows.and_then(|rows| {
        rows.iter()
            .find(|model| same_model(model) && model["modelChoice"]["harnessId"] == choice.harness_id)
    });
    let model = match exact {
        Some(model) => fn2::json_compat::to_host(model),
        None => {
            let Some(model) = rows.and_then(|rows| rows.iter().find(same_model)) else {
                return Err(refusal("model_choice_not_offered"));
            };
            let runs_here = model["harnessAvailability"].as_array().is_some_and(|rows| {
                rows.iter().any(|row| row["harnessId"] == choice.harness_id && row["executable"] == true)
            });
            if !runs_here {
                let label = model["label"].as_str().unwrap_or(choice.model_id.as_str());
                return Err(AgentError::new(
                    409,
                    "model_harness_unavailable",
                    format!(
                        "{label} can't run with {} on this computer. Pick another way to run it in the model menu, or another model.",
                        harness_label(&choice.harness_id)
                    ),
                ));
            }
            let mut model = fn2::json_compat::to_host(model);
            model["modelChoice"]["harnessId"] = json!(choice.harness_id);
            model
        }
    };
    let connection = metadata["connections"]
        .as_array()
        .and_then(|rows| {
            rows.iter().find(|row| {
                row["connectionId"] == choice.connection_id && row["driverId"] == choice.driver_id
            })
        })
        .map(fn2::json_compat::to_host)
        .or_else(|| {
            model["connections"]
                .as_array()
                .and_then(|rows| {
                    rows.iter()
                        .find(|row| row["connectionId"] == choice.connection_id)
                })
                .cloned()
        })
        .ok_or_else(|| refusal("model_connection_unavailable"))?;
    Ok((model, connection))
}
fn codex_run_home(environment: &std::collections::BTreeMap<String, String>) -> AgentResult<&std::path::Path> {
    fn2::accounts::codex_home::env_home(environment)
        .map(std::path::Path::new)
        .ok_or_else(|| refusal("native_codex_home_unavailable"))
}
fn command_material(
    command: std::process::Command,
    args: &[String],
    cwd: PathBuf,
    mut environment: std::collections::BTreeMap<String, String>,
) -> AgentResult<LaunchMaterial> {
    let executable = PathBuf::from(command.get_program());
    let mut prefix = command
        .get_args()
        .map(|v| {
            v.to_str()
                .map(str::to_owned)
                .ok_or_else(|| refusal("native_path_unrepresentable"))
        })
        .collect::<AgentResult<Vec<_>>>()?;
    prefix.extend_from_slice(args);
    for (key, value) in command.get_envs() {
        let key = key
            .to_str()
            .ok_or_else(|| refusal("native_environment_unrepresentable"))?;
        match value {
            Some(value) => {
                environment.insert(
                    key.into(),
                    value
                        .to_str()
                        .ok_or_else(|| refusal("native_environment_unrepresentable"))?
                        .into(),
                );
            }
            None => {
                environment.remove(key);
            }
        }
    }
    Ok(LaunchMaterial {
        executable,
        args: prefix,
        cwd: command
            .get_current_dir()
            .map(std::path::Path::to_path_buf)
            .unwrap_or(cwd),
        environment,
    })
}
/// Sol W14 A4: on Windows a variable's name has no case (`home` is `HOME`).
/// The composed environment keeps one entry per name: the project's value
/// wins, spelled as the app's own environment spells it, else in capitals,
/// so every exact lookup (`HOME`, `CLAUDE_CONFIG_DIR`) finds it. Elsewhere
/// names differing in case stay distinct.
pub(crate) fn one_name_per_variable(
    base: &std::collections::BTreeMap<String, String>,
    composed: std::collections::BTreeMap<String, String>,
    windows: bool,
) -> std::collections::BTreeMap<String, String> {
    if !windows {
        return composed;
    }
    let name = |key: &str| base.keys().find(|b| b.eq_ignore_ascii_case(key)).cloned().unwrap_or_else(|| key.to_ascii_uppercase());
    // The app's own entries first, then the project's, which win.
    let (own, project): (Vec<_>, Vec<_>) = composed.into_iter().partition(|(k, v)| base.get(k) == Some(v));
    let mut out = std::collections::BTreeMap::new();
    for (key, value) in own.into_iter().chain(project) {
        out.insert(name(&key), value);
    }
    out
}
/// What a metadata-only CLI process is given; never what the app holds for itself.
fn metadata_child_environment(provider: Provider, scoped: &mut fn2::Context) -> std::collections::BTreeMap<String, String> {
    use fn2::accounts::environment;
    if provider == Provider::Codex {
        scoped.env = environment::safe_os_environment(scoped);
        environment::harness_environment(scoped)
    } else {
        environment::claude_auth_environment(scoped)
    }
}
#[cfg(test)]
#[path = "fn2_adapter_tests.rs"]
mod tests;
impl Fn2AiPort {
    fn validate_explicit_homes(context: &fn2::Context) -> AgentResult<()> {
        // Every FN2 home lookup is explicit. Do not fill this from process env.
        // An unnamed CODEX_HOME is chosen per program (separate history).
        for key in ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
            let named = context.env(key);
            if !named.is_some_and(|v| PathBuf::from(v).is_absolute()) && (key != "CODEX_HOME" || named.is_some_and(|v| !fn2::trim_ecma(v).is_empty())) {
                return Err(refusal("native_explicit_home_required"));
            }
        }
        Ok(())
    }
    pub fn new(
        owner: Arc<AiConnections>,
        context: fn2::Context,
        invocation: Arc<dyn ModelInvocationAuthority>,
        third_party: Arc<dyn ThirdPartyMaterialPort>,
    ) -> AgentResult<Self> {
        Self::validate_explicit_homes(&context)?;
        owner.snapshot(&context).map_err(refusal)?;
        Ok(Self {
            project_environment: None,
            project_own: Default::default(),
            private_environment_values: vec![],
            owner,
            context,
            invocation,
            third_party,
            codex_prepare: None,
            starter: Arc::new(crate::provider_routes::engine::AdoptOnly),
            projects: None,
            connections: fn2::connections_runtime::RuntimeAuthority::shared(),
            credentials: Arc::new(crate::dedicated::NoCredentials),
            session_claims: None,
        })
    }
    /// The composition's Codex identity owner, for separate history's
    /// continuation home (`prepareCodexCliSubscriptionRunIdentity`).
    /// Resolve owner environment before account/home and model admission.
    pub fn with_project_environment(mut self, reader: ProjectEnvironmentReader) -> Self {
        self.project_environment = Some(reader);
        self
    }
    pub fn with_codex_prepare(mut self, prepare: accounts::CodexPrepare) -> Self {
        self.codex_prepare = Some(prepare);
        self
    }
    /// The admitted FN-2 context of the current credential snapshot: the
    /// profile's explicit environment (HOME, USERPROFILE, ...) and user data.
    /// Metadata readers (the permissions catalogue's Gemini settings and ZCode
    /// installation) read it; it grants no model or quota.
    pub fn context_snapshot(&self) -> AgentResult<fn2::Context> {
        self.owner.snapshot(&self.now()).map(|snapshot| snapshot.context).map_err(refusal)
    }
    /// FN-2's `GET /api/codevalanche-desktop/models` feed for the current
    /// credential snapshot, as `getCodevalancheDesktopModels(request, options)`
    /// answers it (`query` is the request's search parameters, e.g.
    /// `readOnly=1`, `view=connections`). The caller admits the session first
    /// ([`crate::fn2_adapter`] callers: the shell's `models_for_caller`).
    pub fn models_feed(&self, query: &[(&str, &str)]) -> AgentResult<Value> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        let mut request = fn2::Request::new("GET", "/api/codevalanche-desktop/models", fn2::json_compat::from_host(&Value::Null));
        for (key, value) in query {
            request.query.insert((*key).to_owned(), (*value).to_owned());
        }
        let response = self.owner.handle(&snapshot.context, &request).ok_or_else(|| refusal("native_metadata_unavailable"))?;
        if response.status != 200 {
            return Err(refusal("native_metadata_unavailable"));
        }
        fn2::json_compat::from_slice(&response.body)
            .map(|value| fn2::json_compat::to_host(&value))
            .map_err(|_| refusal("native_metadata_invalid"))
    }
    /// FN-2's runtime inventory (`GET /api/codevalanche-desktop/providers/inventory`:
    /// `resolveCodevalancheDesktopRuntimeInventory` with the route's own
    /// revalidation), the observation the models feed is built from. The
    /// Projects target and resource binding read it through
    /// `codevalanche_harness_registry::runtime::harness_cli`.
    pub fn runtime_inventory(&self) -> AgentResult<Value> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        let answer = self.read(&snapshot.context, "/api/codevalanche-desktop/providers/inventory")?;
        match answer.get("inventory") {
            Some(inventory) if inventory.is_object() => Ok(inventory.clone()),
            _ => Err(refusal("native_metadata_invalid")),
        }
    }
    /// L5c: the managed engine's starter (the shell's engine-control owner).
    pub fn with_engine_starter(mut self, starter: Arc<dyn crate::provider_routes::engine::EngineStarter>) -> Self { self.starter = starter; self }
    /// L5b item 7: the Projects owner's vouching for a run's Projects marker (Node: the verifier the server composition registers).
    /// L5e: the managed-connection authority runs capture their lease from (the process's by default).
    pub fn with_connection_authority(mut self, authority: Arc<fn2::connections_runtime::RuntimeAuthority>) -> Self { self.connections = authority; self }
    pub fn with_projects_verifier(mut self, verifier: crate::provider_routes::engine::projects::Verifier) -> Self { self.projects = Some(verifier); self }
    /// Attaches the connections owner that leases a managed key to a dedicated run.
    pub fn with_credentials(mut self, credentials: Arc<dyn crate::dedicated::Credentials>) -> Self {
        self.credentials = credentials;
        self
    }
    /// L5h: where the active session's claims are read (`getActiveSessionContext`).
    pub fn with_session_claims(mut self, claims: Arc<dyn Fn() -> Option<crate::provider_routes::cache_authority::SessionClaims> + Send + Sync>) -> Self { self.session_claims = Some(claims); self }
    fn read(&self, context: &fn2::Context, path: &str) -> AgentResult<Value> {
        let response = self
            .owner
            .handle(context, &fn2::Request::new("GET", path, fn2::json_compat::from_host(&Value::Null)))
            .ok_or_else(|| refusal("native_metadata_unavailable"))?;
        if response.status != 200 {
            return Err(refusal("native_metadata_unavailable"));
        }
        fn2::json_compat::from_slice(&response.body)
            .map(|value| fn2::json_compat::to_host(&value))
            .map_err(|_| refusal("native_metadata_invalid"))
    }
    fn facts(
        &self,
        snapshot: &fn2::secrets::CredentialSnapshot,
        choice: &ModelChoice,
        read: impl FnMut() -> AgentResult<Arc<CatalogValue>>,
    ) -> AgentResult<ModelFacts> {
        let offer = offered_after_catalog_settles(
            read,
            |metadata| managed::offered(&snapshot.context, metadata, choice),
            // A disabled provider offers nothing, and says why at once (below).
            || OFFER_REREADS * usize::from(fn2::models::activation_refusal(&snapshot.context, &choice.driver_id).is_none()),
            || {
                // A reread waits a second: the start trace says how many there were.
                crate::runtime::turn_start_trace::current_step("acquire.models_reread");
                std::thread::sleep(std::time::Duration::from_secs(1))
            },
        )?;
        let (model, mut connection) = match offer {
            Ok(found) => found,
            // A disabled provider offers no model; Node says why
            // (`provider_disabled`, `provider_settings_unavailable`).
            Err(error) if error.code == "model_choice_not_offered" => {
                return Err(match fn2::models::activation_refusal(&snapshot.context, &choice.driver_id) {
                    Some((code, message)) => AgentError::new(409, code, message),
                    None => error,
                })
            }
            Err(error) => return Err(error),
        };
        let mut usage_context = snapshot.context.clone();
        let provider = match choice.driver_id.as_str() {
            "codex" => Some(Provider::Codex),
            "anthropic-cli" => Some(Provider::Claude),
            _ => None,
        };
        if let Some(provider) = provider {
            if let Some(profile) = accounts::profile_row(&snapshot.context, provider, &choice.connection_id) {
                connection = fn2::json_compat::to_host(&profile);
            }
            accounts::bind_profile_home(&snapshot.context, provider, &choice.connection_id, &mut usage_context.env)?;
        }
        let bound_usage = usage::bound(&usage_context, choice, connection["connectionId"].as_str());
        if !snapshot.is_current() {
            return Err(refusal("native_credentials_stale"));
        }
        Ok(ModelFacts {
            choice: choice.clone(),
            account: connection["accountRef"].clone(),
            connection,
            model,
            credential_generation: snapshot
                .context
                .env("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION")
                .ok_or_else(|| refusal("native_credential_generation_missing"))?
                .into(),
            bound_usage,
        })
    }
    pub fn prepare_services(
        &self,
        harness: &str,
        workspace: Option<&str>,
        root: Option<&str>,
    ) -> AgentResult<Value> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        let plan = self
            .owner
            .services()
            .prepare_launch(&snapshot.context, harness, workspace, root, None)
            .map_err(AgentError::from)?;
        if !snapshot.is_current() {
            return Err(refusal("native_credentials_stale"));
        }
        Ok(fn2::json_compat::to_host(&plan))
    }
    pub fn service_access_token(&self, id: &str) -> AgentResult<String> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        let token = self
            .owner
            .services()
            .access_token(&snapshot.context, id)
            .map_err(AgentError::from)?;
        if !snapshot.is_current() {
            return Err(refusal("native_credentials_stale"));
        }
        Ok(token)
    }
    pub fn execute_supabase_tool(
        &self,
        folder: &std::path::Path,
        tool: &str,
        args: Value,
        options: fn2::services::SupabaseToolOptions<'_>,
    ) -> AgentResult<Value> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        if !snapshot.is_current() {
            return Err(refusal("native_credentials_stale"));
        }
        self.owner
            .services()
            .execute_supabase_tool(
                &snapshot.context,
                folder,
                tool,
                fn2::json_compat::from_host(&args),
                options,
            )
            .map(|value| fn2::json_compat::to_host(&value))
            .map_err(AgentError::from)
    }
}
impl NativeAiPort for Fn2AiPort {
    fn metadata(&self, _: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts> {
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        self.facts(&snapshot, &query.choice, || {
            self.owner.selection_models(&snapshot.context, &query.choice.driver_id)
                .map(|metadata| self.owner.admit_listed_model(metadata, &query.choice.driver_id, &query.choice.model_id))
                .map_err(|_| refusal("native_metadata_unavailable"))
        })
    }
    fn acquire(&self, ctx: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        if let Some(reader) = &self.project_environment {
            if let Some(project) = reader(ctx, request, &self.context.env)? {
                let mut scoped = self.clone();
                scoped.project_environment = None;
                scoped.context.env = one_name_per_variable(&self.context.env, project.environment, cfg!(windows));
                scoped.project_own = project.own;
                scoped.private_environment_values = project.private_values;
                // A project overlay follows the same existing home contract
                // as initial composition; cloning cannot bypass that check.
                Self::validate_explicit_homes(&scoped.context)?;
                return scoped.acquire(ctx, request);
            }
        }
        if let Some(default) = &request.native_default {
            return self.acquire_default(ctx, request, default);
        }
        let snapshot = self.owner.snapshot(&self.now()).map_err(refusal)?;
        crate::runtime::turn_start_trace::current_step("acquire.credentials_read");
        // L5d: an ACP connection is admitted from its own store, not the models route.
        if request.choice.harness_id == "acp" && request.choice.driver_id == "acp" {
            return self.acquire_acp(ctx, request, snapshot);
        }
        // L5g: ZCode runs on the person's own install, admitted from its own checks.
        if request.choice.harness_id == "zcode" && request.choice.driver_id == "zai-plan" {
            return self.acquire_zcode(ctx, request, snapshot);
        }
        // L5g: Pi runs on the person's own install, admitted from its own checks.
        if request.choice.harness_id == "pi" && request.choice.driver_id == "pi" {
            return self.acquire_pi(ctx, request, snapshot);
        }
        // L5i: Muse runs on the person's own install, admitted from its own checks.
        if request.choice.harness_id == "muse" && request.choice.driver_id == "muse" {
            return self.acquire_muse(ctx, request, snapshot);
        }
        // L5i: OpenCode runs on the person's own install, admitted from its own checks.
        if request.choice.harness_id == "opencode" && request.choice.driver_id == "opencode" {
            return self.acquire_opencode(ctx, request, snapshot);
        }
        let (facts, anthropic_source) = managed::acquire_facts(self, &snapshot, &request.choice)?;
        managed::keep_exact_connection(&snapshot.context, request, &facts)?;
        crate::runtime::turn_start_trace::current_step("acquire.models_read");
        if facts.connection["signedIn"] == false {
            return Err(refusal("native_account_not_signed_in"));
        }
        if !facts.model["harnessAvailability"]
            .as_array()
            .is_some_and(|rows| {
                rows.iter().any(|row| {
                    row["harnessId"] == facts.choice.harness_id && row["executable"] == true
                })
            })
        {
            return Err(refusal("native_harness_not_qualified"));
        }
        let provider = match facts.choice.harness_id.as_str() { "codex" => Some(Provider::Codex), "claude-code" => Some(Provider::Claude), _ => None };
        let executable = match provider {
            Some(provider) => Program::Native(
                owned_executable(&snapshot.context, provider)
                    .ok_or_else(|| refusal("native_executable_unavailable"))?,
            ),
            None => Program::ThirdParty(self.third_party.acquire(
                &snapshot.context,
                request,
                &facts,
            )?),
        };
        let invocation = match self.invocation.reserve(ctx, request, &facts)? {
            InvocationAdmission::QuotaPaused(value) => {
                return Ok(ModelAdmission::QuotaPaused(value))
            }
            InvocationAdmission::Ready(lease) => lease,
        };
        crate::runtime::turn_start_trace::current_step("acquire.invocation_reserved");
        let mut environment = snapshot.context.env.clone();
        // A gateway route (L5a) owns its whole launch environment below: its
        // isolated home replaces both the saved-account binding and the Codex
        // history home.
        let routed = crate::provider_routes::launch::route_of(&request.choice.harness_id, &request.choice.driver_id);
        // Select the exact named account when FN2 provides a saved profile binding.
        let profiled = match provider {
            Some(provider) if routed.is_none() => accounts::bind_profile_home(&snapshot.context, provider, &request.choice.connection_id, &mut environment)?,
            _ => false,
        };
        if !profiled && provider == Some(Provider::Claude) && request.choice.driver_id == "anthropic-cli" && routed.is_none() {
            // Catalog replacement alone cannot authorize use of the default
            // home. A cached peer may still be listed after profile removal.
            let id = request.choice.connection_id.as_str();
            let peer = facts.connection["profileId"].as_str().is_some_and(|p| !p.is_empty() && p != "default");
            let primary = if id.starts_with("cvconn_") {
                accounts::configured_slot_resolves(&snapshot.context, "anthropic-cli", id)
            } else if id == crate::runtime::plan_stores::codex_threads::connection_id("anthropic-cli", None) {
                true
            } else if let Some(current) = fn2::configured::guard::default_connection_id(&snapshot.context, Provider::Claude) {
                // A refreshed catalog may omit the native account reference.
                current == id
            } else {
                facts.connection["connectionId"] == id
                    || facts.account.as_str().is_some_and(|account| {
                        fn2::accounts::profiles::connection_id("anthropic-cli", account) == id
                    })
            };
            if peer || !primary {
                return Err(refusal("exact_native_account_unavailable"));
            }
        }
        // Separate history: the default Codex account's home, or the one an
        // old conversation's native thread lives in.
        if provider == Some(Provider::Codex) && !profiled && routed.is_none() {
            let conversation = Some((request.workspace_id.as_str(), request.conversation_id.as_str()));
            let account = (request.choice.driver_id == "codex").then_some((request.choice.connection_id.as_str(), self.codex_prepare.as_ref()));
            accounts::bind_codex_home(&snapshot.context, &mut environment, account, conversation)?;
        }
        // An account's home was read file by file as it was chosen; a gateway's
        // as it was made. A saved profile's and the default home are read here.
        if provider == Some(Provider::Codex) && routed.is_none() && (profiled || request.choice.driver_id != "codex") {
            accounts::admit_codex_home(&snapshot.context, &environment)?;
        }
        let account_binding = match request.choice.driver_id.as_str() { "codex" => Some(Provider::Codex), "anthropic-cli" => Some(Provider::Claude), _ => None }
        .map(|provider| {
            let mut context = snapshot.context.clone();
            context.env = environment.clone();
            let home = provider
                .home(&context)
                .ok_or_else(|| refusal("native_account_home_missing"))?;
            let binding = accounts::AccountBinding::observe(provider, home, &environment);
            binding.login.as_ref().ok_or_else(|| refusal("native_account_credentials_unavailable"))?;
            Ok::<_, AgentError>(binding)
        })
        .transpose()?;
        crate::runtime::turn_start_trace::current_step("acquire.account_bound");
        let claims = self.session_claims.as_ref().and_then(|read| read());
        let cache_authority = crate::provider_routes::cache_authority::resolve(claims.as_ref(), request.provider_request["policyContext"].get("session"), &request.choice.connection_id);
        let crate::provider_routes::launch::Launched { env: environment, engine, connection } = managed::launch_run(&snapshot.context, &environment, request, (&self.projects, &self.starter, &self.connections), cache_authority.as_ref(), anthropic_source)?;
        crate::runtime::turn_start_trace::current_step("acquire.launch_prepared");
        let mut reservation = Fn2Reservation {
            project_own: self.project_own.clone(),
            private_environment_values: self.private_environment_values.clone(),
            _approval: run_approval(request),
            facts,
            snapshot,
            executable,
            invocation,
            cwd: request.workspace.clone(),
            environment,
            account_binding,
            engine,
            connection,
            acp: None,
            zcode: None,
            pi: None,
            muse: None,
            opencode: None,
            default_lease: None,
        };
        // Retained launch identity follows the same scope as live revocation.
        reservation.facts.credential_generation = reservation.launch_generation()
            .ok_or_else(|| refusal("native_credentials_stale"))?.to_string();
        reservation.assert_current()?;
        Ok(ModelAdmission::Ready(Arc::new(reservation)))
    }
}
enum Program {
    Native(NativeExecutable),
    ThirdParty(Box<dyn QualifiedProgram>),
}
struct Fn2Reservation {
    /// Given to the process only: the app's own keys of the same name are what
    /// `launch_generation` watches.
    project_own: std::collections::BTreeMap<String, String>,
    private_environment_values: Vec<String>,
    facts: ModelFacts,
    snapshot: fn2::secrets::CredentialSnapshot,
    executable: Program,
    invocation: Box<dyn InvocationLease>,
    cwd: PathBuf,
    environment: std::collections::BTreeMap<String, String>,
    account_binding: Option<accounts::AccountBinding>,
    /// L5b: the managed engine's round (released on drop), binding and verdict slot.
    engine: Option<crate::provider_routes::engine::EngineHold>,
    /// The managed connection's lease (or ambient key): revoked, the run stops.
    connection: Option<crate::provider_routes::managed::ConnectionRun>,
    acp: Option<crate::acp_connections::admission::Admitted>,
    zcode: Option<crate::zcode::admission::Admitted>,
    pi: Option<crate::pi::admission::Admitted>,
    muse: Option<crate::muse::admission::Admitted>,
    opencode: Option<crate::opencode::admission::Admitted>,
    /// A model-less run's lease of the account's native configuration (`fn2_adapter_default`).
    default_lease: Option<crate::provider_routes::native_default::DefaultLease>,
    /// n10 S3: this run's place on the app's approval journal: dropped with
    /// the run, it revokes the run's unused approvals and settles what it
    /// never reported as `unknown` (K7.8, K7.9).
    _approval: Option<codevalanche_agent_process::approval::RunApproval>,
}

/// n10 S3: registers the run on the app's approval journal, when the app has one.
pub(crate) fn run_approval(request: &AcquireModel) -> Option<codevalanche_agent_process::approval::RunApproval> {
    let run_id = request.provider_request["runId"].as_str().filter(|r| !r.is_empty())?;
    codevalanche_agent_process::approval::RunApproval::register(run_id)
}
impl Fn2Reservation {
    fn launch_generation(&self) -> Option<u64> {
        use crate::provider_routes::launch::{route_of, Route};
        let choice = &self.facts.choice;
        let route = route_of(&choice.harness_id, &choice.driver_id);
        self.snapshot.launch_generation(|name| {
            if matches!(route, Some(Route::Gateway(gateway)) if name == gateway.credential_env_key) {
                return true;
            }
            // claude_child strips inherited Anthropic keys. Its overlay
            // uses this name for the vendor key or a local grant.
            if route.is_some() && choice.harness_id == "claude-code" && name == "ANTHROPIC_API_KEY" {
                return false;
            }
            self.environment.keys().any(|key| key.eq_ignore_ascii_case(name))
        })
    }
}

impl ModelReservation for Fn2Reservation {
    fn private_environment_values(&self) -> &[String] { &self.private_environment_values }
    fn zcode(&self) -> Option<&crate::zcode::admission::Admitted> {
        self.zcode.as_ref()
    }
    fn pi(&self) -> Option<&crate::pi::admission::Admitted> {
        self.pi.as_ref()
    }
    fn muse(&self) -> Option<&crate::muse::admission::Admitted> {
        self.muse.as_ref()
    }
    fn opencode(&self) -> Option<&crate::opencode::admission::Admitted> {
        self.opencode.as_ref()
    }
    fn acp(&self) -> Option<&crate::acp_connections::admission::Admitted> {
        self.acp.as_ref()
    }
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        if self.launch_generation().is_none() {
            return Some(Err(refusal("native_credentials_stale")));
        }
        if let Some(change) = self.account_binding.as_ref().and_then(accounts::AccountBinding::withdrawn) {
            return Some(Err(account_stale(change)));
        }
        if let Err(error) = self.engine.as_ref().map_or(Ok(()), |engine| engine.idle_revocation()) {
            return Some(Err(error));
        }
        if let Err(error) = self.connection.as_ref().map_or(Ok(()), |run| run.idle_revocation()) {
            return Some(Err(error));
        }
        Some(Ok(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.launch_generation().is_none() || !self.snapshot.context.secret_authority_current() {
            return Err(refusal("native_credentials_stale"));
        }
        if let Some(change) = self.account_binding.as_ref().and_then(accounts::AccountBinding::change) {
            return Err(account_stale(change));
        }
        if let Program::ThirdParty(program) = &self.executable {
            program.assert_current()?;
        }
        self.engine.as_ref().map_or(Ok(()), |engine| engine.assert_alive())?;
        self.connection.as_ref().map_or(Ok(()), |run| run.assert_current())?;
        self.invocation.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.planned_launch(args)?;
        if self.facts.choice.harness_id == "codex" {
            use fn2::accounts::codex_home;
            // Codex is logged in with the selected key; its tools never see it.
            if self.facts.choice.driver_id == "openai" {
                material.environment.retain(|name, _| !name.eq_ignore_ascii_case("OPENAI_API_KEY"));
            }
            codex_home::validate_run_home(&self.snapshot.context.user_data, codex_run_home(&material.environment)?).map_err(refusal)?;
        }
        Ok(material)
    }
    fn planned_launch(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.assert_current()?;
        self.assert_default()?;
        self.engine.as_ref().map_or(Ok(()), |engine| engine.assert_instance()).map_err(refusal)?;
        let command = match &self.executable {
            Program::Native(program) => program.run_command(&self.environment),
            Program::ThirdParty(program) => program.base_command(),
        };
        let mut material = command_material(command, args, self.cwd.clone(), self.environment.clone())?;
        crate::provider_routes::env::give_project_values(&self.facts.choice.harness_id, &mut material.environment, &self.project_own);
        if self.facts.choice.harness_id == "claude-code" {
            codevalanche_claude_adapter::enable_task_tools(&mut material.environment);
            codevalanche_claude_adapter::wait_for_the_person(&mut material.environment, &material.cwd);
        }
        if self.facts.choice.harness_id == "codex" {
            codex_run_home(&material.environment)?;
        }
        Ok(material)
    }
    fn record_sign_in_refused(&self) -> bool {
        let Some(binding) = &self.account_binding else { return false };
        let Some(observed) = binding.login.as_deref() else { return false };
        match binding.provider {
            Provider::Claude => accounts::record_claude_refusal(&self.snapshot.context, &self.environment, &binding.home, observed),
            Provider::Codex if self.facts.choice.driver_id == "codex" => {
                let mut context = self.snapshot.context.clone();
                context.now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                    .map_or(context.now_ms, |time| time.as_millis() as i64);
                fn2::accounts::codex::record_run_refusal(&context, &binding.home, observed)
            }
            _ => false,
        }
    }
    fn observe_transport_frame(&self, frame: &Value) { self.engine.iter().for_each(|engine| engine.observe(frame)); }
    fn record_subscription_usage(&self, row: &Value) {
        // Only the official Claude sign-in this run launched with, still current;
        // never a local engine or a gateway route.
        let choice = &self.facts.choice;
        if choice.driver_id != "anthropic-cli" || self.engine.is_some()
            || crate::provider_routes::launch::route_of(&choice.harness_id, &choice.driver_id).is_some()
        {
            return;
        }
        // The login file's metadata changes whenever Claude Code refreshes its
        // login, mid-run included: the row is bound to the account instead.
        if !self.account_binding.as_ref().is_some_and(|binding| binding.provider == Provider::Claude)
            || self.launch_generation().is_none() || !self.snapshot.context.secret_authority_current()
        {
            return;
        }
        let _ = usage::record_claude(&self.snapshot.context, &self.environment, &choice.connection_id, row);
    }
    fn codex_round(&self) -> Option<crate::ports::CodexRound> { self.engine.as_ref()?.codex_round() }
    fn holds_local_engine(&self) -> bool { self.engine.is_some() }
    fn release_local_engine(&self) { self.engine.iter().for_each(|engine| engine.release_round()); }
    fn yield_local_turn(&self) { self.engine.iter().filter_map(|engine| engine.turn.as_ref()).for_each(|turn| turn.yield_place()); }
    fn rejoin_local_turn(&self) { self.engine.iter().filter_map(|engine| engine.turn.as_ref()).for_each(|turn| turn.rejoin()); }
    fn settle_transport_verdict(&self) { self.engine.iter().for_each(|engine| engine.settle()); }
    fn local_engine_context(&self) -> Option<LocalEngineContext> { self.engine.as_ref()?.context.clone() }
    fn classify_transport_failure(&self, message: &str, active_context_tokens: Option<u64>) { self.engine.iter().for_each(|engine| engine.classify_failure(message, active_context_tokens)); }
    fn transport_envelope(&self, error: &Value) -> Option<(String, bool)> { self.engine.as_ref()?.transport_envelope(error) }
    fn trace(&self, step: &str, details: Value) { self.engine.iter().for_each(|engine| engine.trace(step, details.clone())); }
    fn generation_poll(&self) -> Option<Arc<dyn Fn() -> Option<Value> + Send + Sync>> { self.engine.as_ref()?.generation_poll() }
    fn assert_instance_current(&self) -> AgentResult<()> { self.engine.as_ref().map_or(Ok(()), |engine| engine.assert_instance()).map_err(refusal) }
    fn failure_message(&self, code: &str) -> Option<String> {
        if self.default_lease.is_some() && code == crate::provider_routes::native_default::UNAVAILABLE {
            return Some(crate::provider_routes::managed::NEW_RUN_UNAVAILABLE_MESSAGE.into());
        }
        self.connection.as_ref().and_then(|run| run.message(code)).or_else(|| self.engine.as_ref()?.verdict().filter(|(ended, _)| ended == code).map(|(_, message)| message))
    }
    fn admit_turn(&self) -> AgentResult<()> { self.assert_default()?; self.connection.as_ref().map_or(Ok(()), |run| run.admit_turn()) }
    fn hold_prompt(&self) -> AgentResult<PromptHold> { self.assert_default()?; self.connection.as_ref().map_or(Ok(PromptHold::none()), |run| run.hold_prompt()) }
    fn managed_run(&self) -> Option<&crate::provider_routes::managed::ConnectionRun> { self.connection.as_ref() }
}

/// A configured native slot may resolve to an account-derived id in the feed.
/// That fallback establishes listing only, never an exact account match.
fn verify_metadata_connection(
    metadata: &fn2::json::Value,
    driver: &str,
    connection: &str,
    expected: Option<&str>,
    configured_resolves: impl FnOnce() -> bool,
) -> AgentResult<()> {
    let expected = expected.filter(|s| !s.is_empty());
    let mut listed = connection.is_empty();
    if listed && expected.is_none() {
        return Ok(());
    }
    let direct = metadata["connections"].as_array().into_iter().flatten()
        .filter(|row| row["driverId"] == driver);
    let nested = metadata["models"].as_array().into_iter().flatten()
        .filter(|model| model["modelChoice"]["driverId"] == driver)
        .flat_map(|model| model["connections"].as_array().into_iter().flatten());
    for row in direct.chain(nested).filter(|row| row["connectionId"] == connection) {
        listed = true;
        if expected.is_none_or(|account| row["accountRef"] == account) {
            return Ok(());
        }
    }
    if !listed && !(connection.starts_with("cvconn_") && configured_resolves()) {
        return Err(refusal("native_connection_unavailable"));
    }
    if expected.is_some() {
        return Err(refusal("exact_native_account_unavailable"));
    }
    Ok(())
}
