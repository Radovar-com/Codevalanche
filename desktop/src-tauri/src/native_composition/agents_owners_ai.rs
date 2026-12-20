//! FN-3's `ai` owner: FN-2's own live `AiConnections` behind the run
//! runtime's typed port (`Fn2AiPort`), with the incumbent CLI update gate as
//! its invocation authority and the npm-qualified programs as its
//! third-party port (`codevalanche_agent_runtime::invocation`).
//!
//! The port is built from the same owner the AI connection routes serve, so
//! a run reads the same profile, credential generation and model offer the
//! Studio was shown. Without FN-2's native owner (its flag off, or no
//! profile) there is no `ai` owner and Node keeps the run journal.
use codevalanche_agent_runtime::{
    fn2_adapter::Fn2AiPort,
    provider_routes::engine::{
        control::{ControlConfig, EngineControl},
        one_engine::OneEngine,
    },
    invocation::{NpmThirdPartyPrograms, StopProbe, UpdateGateInvocation},
    ports::NativeAiPort,
    runtime::NativeRuntime,
};
use codevalanche_ai_connections::{domain::AiConnections, Context};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock, Weak},
};

/// The FN-2 owner this process composed with, kept alive so the routes'
/// later `prepare` finds the same instance (one owner per profile).
static CONNECTIONS: Mutex<Option<Arc<crate::native_route_extensions::ai_connections::NativeAiConnections>>> =
    Mutex::new(None);
/// The composed run runtime, for the gate's Stop question.
static RUNTIME: RwLock<Option<Weak<NativeRuntime>>> = RwLock::new(None);

/// The shell's FN-2 owner and its profile context, only while FN-2's native
/// routes own AI connections.
pub fn connections(values: &BTreeMap<String, String>) -> Option<(Arc<AiConnections>, Context)> {
    if values.get(crate::native_route_extensions::ai_connections::FLAG).map(String::as_str) != Some("1") {
        return None;
    }
    let borrowed: HashMap<&str, &str> = values
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    let native = crate::native_route_extensions::ai_connections::prepare(&borrowed)?;
    let parts = native.agent_parts();
    *CONNECTIONS.lock().unwrap_or_else(|p| p.into_inner()) = Some(native);
    Some(parts)
}

/// The FN-2 owner this process composed with, for a run's own tools (the
/// Supabase tools reach the folder binding, the connector record, the official
/// MCP client and the action history through it).
pub fn composed_connections() -> Option<Arc<crate::native_route_extensions::ai_connections::NativeAiConnections>> {
    CONNECTIONS.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

fn absolute(context: &Context, key: &str) -> Option<PathBuf> {
    context
        .env(key)
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).is_absolute())
        .map(PathBuf::from)
}
/// The explicit homes `Fn2AiPort` requires (it never reads them from the
/// process): the person's home under both spellings, and Claude's default
/// home under it when the desktop did not name one. An unnamed CODEX_HOME
/// stays unnamed: each Codex program chooses it (separate history).
pub fn explicit_homes(mut context: Context) -> Option<Context> {
    let home = if cfg!(windows) {
        absolute(&context, "USERPROFILE").or_else(|| absolute(&context, "HOME"))
    } else {
        absolute(&context, "HOME").or_else(|| absolute(&context, "USERPROFILE"))
    }?;
    for (key, path) in [
        ("HOME", home.clone()),
        ("USERPROFILE", home.clone()),
        ("CLAUDE_CONFIG_DIR", home.join(".claude")),
    ] {
        if absolute(&context, key).is_none() {
            context.env.insert(key.into(), path.to_str()?.into());
        }
    }
    Some(context)
}

fn stop_probe() -> StopProbe {
    Arc::new(|run| {
        RUNTIME
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .and_then(Weak::upgrade)
            .is_some_and(|runtime| runtime.stop_requested(run))
    })
}
/// Called once the run runtime holds the journal.
pub fn bind_runtime(runtime: &Arc<NativeRuntime>) {
    *RUNTIME.write().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(runtime));
}

/// L5c: the one engine-control starter this process owns, kept so the app's
/// exit can stop the control plane it started.
static ENGINE_CONTROL: Mutex<Option<Arc<EngineControl>>> = Mutex::new(None);

/// The starter over the profile the runs read: the sidecar's environment (the
/// packaged projection included), the profile's user data root, the loopback
/// transport, and the shell log for its lines.
pub fn engine_control(context: &Context) -> Arc<EngineControl> {
    let mut slot = ENGINE_CONTROL.lock().unwrap_or_else(|p| p.into_inner());
    let env = engine_env(context);
    let engine_root = codevalanche_agent_runtime::provider_routes::engine::engine_root(&env);
    if let Some(existing) = slot.as_ref().filter(|existing| existing.engine_root() == engine_root) {
        return Arc::clone(existing);
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| context.user_data.clone());
    let mut config = ControlConfig::new(env, cwd, Arc::clone(&context.transport));
    config.profile = Some(context.clone());
    config.log = Arc::new(|line: &str| crate::logging::warn("engine-control starter", Some(serde_json::json!({ "line": line }))));
    let control = Arc::new(EngineControl::new(config));
    *slot = Some(Arc::clone(&control));
    control
}

/// The environment the engine runs with: the sidecar's, with this profile's
/// user data root.
fn engine_env(context: &Context) -> BTreeMap<String, String> {
    let mut env = context.env.clone();
    env.entry("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into())
        .or_insert_with(|| context.user_data.to_string_lossy().into_owned());
    env
}

/// One local engine (check of 1.1.56, 11 Nov 2026): Settings › Your AIs
/// drives the same engine-control conversations run on, never a second engine
/// of its own in this process.
pub fn compose_one_engine(context: &Context, control: &Arc<EngineControl>) {
    codevalanche_ai_connections::local_ai::engine::EngineRuntime::shared()
        .set_owner(Arc::new(OneEngine::new(Arc::clone(control), engine_env(context), context.clone())));
}

/// App exit: stop the control plane this process started (and only that one).
pub fn stop_engine_control() {
    let control = ENGINE_CONTROL.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let Some(control) = control {
        control.shutdown();
    }
}

/// The port over a given FN-2 owner (the composition and its tests).
pub fn port(owner: Arc<AiConnections>, context: Context) -> Option<Arc<Fn2AiPort>> {
    let context = explicit_homes(context)?;
    let invocation = Arc::new(UpdateGateInvocation::new(context.clone(), stop_probe()));
    let starter = engine_control(&context);
    compose_one_engine(&context, &starter);
    Fn2AiPort::new(owner, context, invocation, Arc::new(NpmThirdPartyPrograms))
        .ok()
        .map(|port| Arc::new(port.with_codex_prepare(Arc::new(codex_prepares)).with_engine_starter(starter).with_project_environment(Arc::new(super::missions_worktrees::for_run))))
}

/// Separate history's continuation home is kept only when the run prepares
/// there: the home's subscription identity derives (the renewal Node then
/// attempts is not ported, so a refusal) and names its account.
pub fn codex_prepares(home: &Path) -> Option<String> {
    use super::agents_owners_codex_identity::{now_ms, subscription_identity};
    subscription_identity(home.to_str()?, "", now_ms()).ok()?.account.account_ref
}

/// The live `ai` owner, or `None` (and the runtime stays uncomposed).
pub fn ai_owner(values: &BTreeMap<String, String>) -> Option<Arc<dyn NativeAiPort>> {
    let (owner, context) = connections(values)?;
    port(owner, context).map(|port| port as Arc<dyn NativeAiPort>)
}

#[cfg(test)]
#[path = "agents_owners_ai_tests.rs"]
pub(crate) mod tests;
