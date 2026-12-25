//! L2: the person's plugins in native runs — the MCP servers and plugin
//! directories of the plugin registry, with each connected service's
//! sign-in (`Authorization`), exactly as the incumbent's
//! `prepareCodevalancheDesktopPluginLaunchArgs` hands them to Claude Code
//! (`claudeCliExternalAgentProvider.ts:598`) and Codex
//! (`codexCliExternalAgentProvider.ts:921`).
//!
//! FN-2 owns the registry, its secrets at rest, the connectors' tokens and
//! the projection (`Services::launch_plan`); `runtime::plugin_launch` turns
//! the plan into the run's files and arguments; this module binds the two to
//! the run: the profile's private directory, the run's workspace and folder
//! trust, the Codex home the run launches with (audit B, D3), and the broker
//! a Codex secret row is started through — the shipped bridge executable in
//! broker mode (`--codevalanche-mcp-private-broker`), not Node.
//!
//! Fail open as the incumbent is: no registry owner, or a registry that
//! cannot be read for any reason other than its policy, adds nothing to the
//! launch; a policy that cannot be read authorizes nothing (FN-2's refused
//! plan). Only a Codex secret row with no private channel refuses the run.
//! Not ported: the counts-only `plugin_launch.*` run-trace lines (native runs
//! keep no run-trace), and the managed-local revalidation (`assertCurrent`),
//! which only the local-model Codex route uses.
use codevalanche_agent_runtime::{
    ports::ModelReservation,
    runtime::{
        plugin_launch::{self, BrokerCommand, PluginRun, BROKER_FLAG},
        RunScope,
    },
    AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::PathBuf,
    sync::Arc,
};

/// The registry side of a launch: FN-2's plan (host JSON `{plan, connectors}`),
/// `Ok(None)` when there is no registry to read (nothing is added), or an
/// error code when the registry exists but could not be read.
pub trait PluginRegistry: Send + Sync {
    fn launch_plan(&self, harness: &str, workspace_id: &str, root: Option<&str>, home_keys: Option<&BTreeSet<String>>, private_channel: bool) -> Result<Option<Value>, String>;
}

/// The code a registry that could not be read travels as: never the
/// underlying message, which may name a path.
pub(crate) const REGISTRY_UNAVAILABLE: &str = "plugin_registry_unavailable";

/// Astra 3 Dec 2026, Z7 P2: what the registry gave a launch. An empty
/// configuration, a refused policy and an unreadable registry all add no
/// servers, but they are different problems, so each run says which one it
/// was. Codes only: no server, path or value from the registry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginRegistryState {
    /// No registry owner for this profile: nothing to add.
    NoRegistry,
    /// The registry was read and names no server or plugin directory.
    Empty,
    /// The registry was read and the launch carries its servers.
    Configured,
    /// The stored policy could not be trusted, so it authorizes nothing.
    PolicyRefused(String),
    /// The registry exists but could not be read.
    Unavailable,
}
impl PluginRegistryState {
    fn of(launch: &Result<Option<Value>, String>) -> Self {
        let plan = match launch {
            Err(_) => return Self::Unavailable,
            Ok(None) => return Self::NoRegistry,
            Ok(Some(launch)) => &launch["plan"],
        };
        if let Some(refusal) = plan.get("refusal").and_then(Value::as_str) {
            let code = if refusal.starts_with("plugin_policy_") && refusal.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
                refusal.to_owned()
            } else {
                "plugin_policy_refused".to_owned()
            };
            return Self::PolicyRefused(code);
        }
        let servers = plan["mcpServers"].as_object().is_some_and(|m| !m.is_empty());
        let directories = plan["pluginDirs"].as_array().is_some_and(|d| !d.is_empty());
        if servers || directories { Self::Configured } else { Self::Empty }
    }
    /// One line a diagnostic can show: the state, and for a refusal its code.
    pub fn diagnostic(&self) -> String {
        match self {
            Self::NoRegistry => "plugins_no_registry".into(),
            Self::Empty => "plugins_empty".into(),
            Self::Configured => "plugins_configured".into(),
            Self::PolicyRefused(code) => format!("plugins_policy_refused:{code}"),
            Self::Unavailable => format!("plugins_unavailable:{REGISTRY_UNAVAILABLE}"),
        }
    }
    /// A refused or unreadable registry is reported where the shell logs, so
    /// a missing server is not mistaken for an agent or sign-in problem.
    fn report(&self, harness: &str) {
        if matches!(self, Self::PolicyRefused(_) | Self::Unavailable) {
            eprintln!("[codevalanche] plugins for {harness}: {}", self.diagnostic());
        }
    }
}

/// FN-2's live owner for this profile (the one the plugins and connectors
/// routes answer from), only while FN-2's native routes own AI connections
/// (`agents_owners_ai::connections`), as the run runtime itself.
pub struct Fn2Plugins {
    values: BTreeMap<String, String>,
}
impl PluginRegistry for Fn2Plugins {
    fn launch_plan(&self, harness: &str, workspace_id: &str, root: Option<&str>, home_keys: Option<&BTreeSet<String>>, private_channel: bool) -> Result<Option<Value>, String> {
        let Some((owner, context)) = super::agents_owners_ai::connections(&self.values) else {
            return Ok(None);
        };
        fn2_launch_plan(&owner, &context, harness, workspace_id, root, home_keys, private_channel).map(Some)
    }
}
/// `Services::launch_plan` over the owner's current credential generation;
/// a failure (an unreadable registry) adds nothing and is reported as
/// `REGISTRY_UNAVAILABLE`.
pub(crate) fn fn2_launch_plan(
    owner: &codevalanche_ai_connections::domain::AiConnections,
    context: &codevalanche_ai_connections::Context,
    harness: &str,
    workspace_id: &str,
    root: Option<&str>,
    home_keys: Option<&BTreeSet<String>>,
    private_channel: bool,
) -> Result<Value, String> {
    fn unavailable<E>(_: E) -> String {
        REGISTRY_UNAVAILABLE.to_owned()
    }
    let snapshot = owner.snapshot(context).map_err(unavailable)?;
    let workspace = (!workspace_id.is_empty()).then_some(workspace_id);
    let plan = owner.services().launch_plan(&snapshot.context, harness, workspace, root, home_keys, private_channel).map_err(unavailable)?;
    Ok(codevalanche_ai_connections::json_compat::to_host(&plan))
}

/// What a run's plugin launch is built from.
#[derive(Clone)]
pub struct PluginSources {
    pub registry: Arc<dyn PluginRegistry>,
    /// The profile (`CODEVALANCHE_DESKTOP_USER_DATA_DIR`): its `harness-private`
    /// holds the per-run files.
    pub user_data: Option<PathBuf>,
    /// The program a Codex secret row is started through.
    pub broker: Option<BrokerCommand>,
}
impl PluginSources {
    /// The composed app's sources: FN-2's owner and the shipped bridge.
    pub fn from_values(values: &BTreeMap<String, String>) -> Self {
        Self {
            registry: Arc::new(Fn2Plugins { values: values.clone() }),
            user_data: super::agents_tools::ToolEnv::from_values(values).user_data,
            broker: super::agents_tools::bridge_path()
                .filter(|path| path.is_file())
                .map(|path| BrokerCommand { command: path.to_string_lossy().into_owned(), args: vec![BROKER_FLAG.into()] }),
        }
    }
    /// `ensureCodevalancheDesktopHarnessPrivateRoot`: the profile's
    /// `harness-private`, made owner-only; `None` without a profile.
    fn private_root(&self) -> Option<PathBuf> {
        let profile = self.user_data.as_ref()?.to_string_lossy().into_owned();
        let environment = HashMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile)]);
        codevalanche_claude_permission_bridge::host::ensure_private_root(&environment)
    }
}

/// A Claude Code run's plugin launch.
pub struct ClaudePlugins {
    pub extra_args: Vec<String>,
    /// What the registry gave this launch (Z7 P2).
    pub registry: PluginRegistryState,
    /// Carries `fingerprintClaudeCliSessionLaunch`'s `plugin` (retained
    /// sessions) and removes the run's files when the run ends.
    pub run: Option<PluginRun>,
}

/// Claude Code: a project-scoped server reaches the run only when the
/// folder's own settings are trusted (`workspaceRoot: repositorySettingsTrusted
/// ? realWorkspaceRoot : null`); connected-service sign-ins only when the
/// `mcp.json` goes to the private directory.
pub fn claude(sources: Option<&PluginSources>, scope: &RunScope, repository_settings_trusted: bool) -> ClaudePlugins {
    let Some(sources) = sources else {
        return ClaudePlugins { extra_args: vec![], registry: PluginRegistryState::NoRegistry, run: None };
    };
    let private_root = sources.private_root();
    let root = repository_settings_trusted.then(|| real_root(&scope.workspace_root));
    let launch = sources.registry.launch_plan("claude-code", &scope.workspace_id, root.as_deref(), None, private_root.is_some());
    let registry = PluginRegistryState::of(&launch);
    registry.report("claude-code");
    let Ok(Some(launch)) = launch else {
        return ClaudePlugins { extra_args: vec![], registry, run: None };
    };
    let plan = plugin_launch::node_order(&launch["plan"]);
    let prepared = plugin_launch::prepare_claude(&plan, private_root.as_deref());
    // A profile whose private directory could not be made owner-only: the
    // plan above left the connected-service sign-ins out, so say so.
    let lost_private_root = sources.user_data.is_some() && private_root.is_none() && plan["mcpServers"].as_object().is_some_and(|servers| !servers.is_empty());
    let run = prepared.run.with_notice(lost_private_root.then_some(plugin_launch::CONNECTORS_UNAVAILABLE));
    ClaudePlugins { extra_args: prepared.extra_args, registry, run: Some(run) }
}

/// f97: an ACP agent's share of the person's servers: the ones Claude Code
/// would get from an untrusted folder (no project-scoped rows) and without a
/// private directory (no connected-service sign-ins), in the registry's order.
/// `{}` when there is no registry.
pub fn acp(sources: Option<&PluginSources>, scope: &RunScope) -> Value {
    let Some(launch) = sources.and_then(|s| s.registry.launch_plan("claude-code", &scope.workspace_id, None, None, false).ok().flatten()) else {
        return json!({});
    };
    plugin_launch::node_order(&launch["plan"])["mcpServers"].as_object().cloned().map(Value::Object).unwrap_or_else(|| json!({}))
}

/// A Codex run's plugin launch.
pub struct CodexPlugins {
    pub thread_config: Value,
    /// What the registry gave this launch (Z7 P2).
    pub registry: PluginRegistryState,
    pub app_server_args: Vec<String>,
    pub run: Option<PluginRun>,
}

/// Codex: overrides only for servers the home this run launches with
/// defines, the definitions as thread config, secrets through the broker.
/// Return only the explicit run home alongside the plan, never the environment
/// or the plugin registry's fallback to the user's home.
pub fn codex(sources: Option<&PluginSources>, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<(CodexPlugins, Option<PathBuf>)> {
    let Some(sources) = sources else { return Ok((no_codex_plugins(PluginRegistryState::NoRegistry), None)) };
    let env = model.planned_launch(&[])?.environment;
    let home = codevalanche_ai_connections::accounts::codex_home::env_home(&env).map(PathBuf::from);
    Ok((codex_with_environment(sources, scope, &env)?, home))
}
fn no_codex_plugins(registry: PluginRegistryState) -> CodexPlugins {
    CodexPlugins { thread_config: json!({}), registry, app_server_args: vec![], run: None }
}
/// `codex` over the run's launch environment (`CODEX_HOME`, `HOME`).
pub(crate) fn codex_with_environment(sources: &PluginSources, scope: &RunScope, environment: &BTreeMap<String, String>) -> AgentResult<CodexPlugins> {
    let none = no_codex_plugins;
    let home = codex_home(environment);
    let home_keys = codevalanche_ai_connections::services::codex_home_mcp_server_keys(&home);
    let root = real_root(&scope.workspace_root);
    let launch = sources.registry.launch_plan("codex", &scope.workspace_id, Some(&root), Some(&home_keys), true);
    let registry = PluginRegistryState::of(&launch);
    registry.report("codex");
    let Ok(Some(launch)) = launch else {
        return Ok(none(registry));
    };
    let plan = plugin_launch::node_order(&launch["plan"]);
    let needs_broker = plan["codexSecretEnv"].as_object().is_some_and(|m| !m.is_empty());
    let prepared = match (&sources.broker, needs_broker) {
        (Some(broker), true) => {
            let private = sources.private_root().unwrap_or_else(std::env::temp_dir);
            let process_env: Vec<(String, String)> = crate::bootstrap::inherited_environment().into_iter().collect();
            plugin_launch::prepare_codex(&plan, &private, broker, &process_env, cfg!(windows)).map_err(|code| AgentError::new(409, &code, &code))?
        }
        (_, false) => plugin_launch::CodexLaunch { plan: plan.clone(), run: PluginRun::new(plugin_launch::server_names(&plan), None) },
        (None, true) => return Err(AgentError::new(409, "codex_mcp_private_broker_unavailable", "codex_mcp_private_broker_unavailable")),
    };
    Ok(CodexPlugins {
        thread_config: plugin_launch::codex_thread_config(&prepared.plan),
        registry,
        app_server_args: plugin_launch::codex_app_server_args(&prepared.plan),
        run: Some(prepared.run),
    })
}

/// `resolveCodevalancheDesktopCodexHome(runEnv)`: the run's `CODEX_HOME`,
/// else the shared `~/.codex`.
fn codex_home(environment: &BTreeMap<String, String>) -> PathBuf {
    if let Some(home) = environment.get("CODEX_HOME").filter(|v| !v.trim().is_empty()) {
        return PathBuf::from(home);
    }
    let base = environment
        .get(codevalanche_platform::HOME_KEY)
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
        .unwrap_or_default();
    base.join(".codex")
}

/// The run's folder: the scope already carries the registered (real) root.
fn real_root(root: &std::path::Path) -> String {
    root.to_string_lossy().into_owned()
}

#[cfg(test)]
#[path = "agents_owners_plugins_tests.rs"]
mod tests;
