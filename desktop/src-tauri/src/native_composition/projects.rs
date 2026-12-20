//! FN-1 Projects: the native host composed from the app's live owners and
//! installed with `install_host_factory` before the ingress is built.
//!
//! Owners per `NativeProjectsHost` method (audit/FN-1.md, "Blocajul concret"):
//! - workspace_authorization, admit, check_project_root: the shell's native
//!   session authority (131 admits only LocalDev entitlements) plus FN-4's
//!   permanently-deleted conversation door;
//! - readiness_facts: the sidecar environment, read as Node reads it;
//! - onboarding_model: FN-2 Local AI (catalogue + model store volume);
//! - notifications: FN-4's canonical conversation summaries;
//! - settings: the FN-7 Settings domain store;
//! - automations: the scheduler's automation-delivery authority store;
//! - preview_session, git_external_operation: FN-6's mounted owner (pull
//!   request read over FN-2's governed transport, commit text over FN-6's
//!   FN-2 generation port); local Git stays FN-1;
//! - recovery, lifecycle, checkpoint_runtime_sources, prepare_projects: FN-3,
//!   through [`AgentRuntimeOwners`]. Until FN-3 supplies every one of them the
//!   factory returns `None`: no partial host is registered and Node answers.
pub use super::projects_owners::ProjectsWebOwner;
use super::projects_owners::{self as owners};
use crate::native_route_extensions::projects::{install_host_factory, SharedHost};
use codevalanche_desktop_domain_api::settings::{NoRuntimeEvidence, SettingsProjection};
use codevalanche_projects::{
    http::{NativeProjectsHost, NativeResponse, ProjectsRequest, ReadinessFacts, RouteMatch, TrustedRequestFacts},
    notifications::NotificationSources,
    preferences::ProjectsSettingsService,
    recovery::RecoveryHost,
    registry::{ProjectAutomationService, ProjectLifecycleService},
    snapshots::CheckpointRuntimeSources,
    ProjectsContext, ProjectsError, ProjectsResult, WorkspaceAuthorization,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

/// FN-3's capture of the runtime evidence a checkpoint bundle records.
pub trait CheckpointRuntimeOwner: Send + Sync {
    fn checkpoint_runtime_sources(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<CheckpointRuntimeSources>;
}
/// FN-3's run preparation before Projects reads or mutates a workspace
/// ("pregătirea rulărilor", audit/FN-1.md).
pub trait RunPreparationOwner: Send + Sync {
    fn prepare_projects(&self, ctx: &ProjectsContext, workspace_id: Option<&str>) -> ProjectsResult<()>;
}

/// The FN-3 seam. FN-3's startup composition calls
/// [`supply_agent_runtime_owners`] before the ingress is built; every slot is
/// required, and an empty one keeps the Projects row unregistered.
#[derive(Clone, Default)]
pub struct AgentRuntimeOwners {
    pub recovery: Option<Arc<dyn RecoveryHost + Send + Sync>>,
    pub lifecycle: Option<Arc<dyn ProjectLifecycleService + Send + Sync>>,
    pub checkpoint: Option<Arc<dyn CheckpointRuntimeOwner>>,
    pub run_preparation: Option<Arc<dyn RunPreparationOwner>>,
}
struct RuntimeOwners {
    recovery: Arc<dyn RecoveryHost + Send + Sync>,
    lifecycle: Arc<dyn ProjectLifecycleService + Send + Sync>,
    checkpoint: Arc<dyn CheckpointRuntimeOwner>,
    run_preparation: Arc<dyn RunPreparationOwner>,
}
impl AgentRuntimeOwners {
    fn complete(&self) -> Option<RuntimeOwners> {
        Some(RuntimeOwners {
            recovery: self.recovery.clone()?,
            lifecycle: self.lifecycle.clone()?,
            checkpoint: self.checkpoint.clone()?,
            run_preparation: self.run_preparation.clone()?,
        })
    }
}
fn supplied() -> &'static Mutex<AgentRuntimeOwners> {
    static SUPPLIED: OnceLock<Mutex<AgentRuntimeOwners>> = OnceLock::new();
    SUPPLIED.get_or_init(Default::default)
}
/// Startup only, before the native ingress is built.
pub fn supply_agent_runtime_owners(owners: AgentRuntimeOwners) {
    *supplied().lock().unwrap_or_else(|p| p.into_inner()) = owners;
}

/// What the startup composition hands the host besides the environment.
pub struct ProjectsOwnerInputs {
    pub web: Option<Arc<dyn ProjectsWebOwner>>,
    pub settings_evidence: Arc<dyn SettingsProjection>,
    pub runtime: AgentRuntimeOwners,
}

pub struct ComposedProjectsHost {
    admission: owners::SessionAdmission,
    readiness: ReadinessFacts,
    onboarding: owners::LocalAiOnboarding,
    notifications: owners::CanonicalNotifications,
    settings: owners::SettingsDomainProjects,
    automations: owners::SchedulerRetirement,
    web: Arc<dyn ProjectsWebOwner>,
    runtime: RuntimeOwners,
}

fn absolute(env: &HashMap<&str, &str>, key: &str) -> Option<PathBuf> {
    let value = env.get(key)?.trim();
    let path = PathBuf::from(value);
    (!value.is_empty() && path.is_absolute()).then_some(path)
}

/// The host, or `None` when any live owner is missing. Never partial.
pub fn compose(env: &HashMap<&str, &str>, inputs: &ProjectsOwnerInputs) -> Option<ComposedProjectsHost> {
    let profile = absolute(env, "CODEVALANCHE_DESKTOP_USER_DATA_DIR")?;
    let storage = absolute(env, "CODEVALANCHE_WORKSPACE_ROOT")?;
    let runtime = inputs.runtime.complete()?;
    let web = inputs.web.clone()?;
    let values: BTreeMap<String, String> = env.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
    let registry_roots = registry_roots(&profile, &storage);
    let working_directory = absolute(env, "CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY")
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| profile.clone());
    Some(ComposedProjectsHost {
        admission: owners::SessionAdmission::from_environment(&values),
        readiness: owners::readiness_facts(&values),
        onboarding: owners::LocalAiOnboarding {
            user_data: profile.clone(),
            env: values.clone(),
            working_directory,
        },
        notifications: owners::CanonicalNotifications,
        settings: owners::SettingsDomainProjects::new(&values, inputs.settings_evidence.clone()),
        automations: owners::SchedulerRetirement { profile, registry_roots },
        web,
        runtime,
    })
}
/// The configured registry, then the profile's default one when distinct.
fn registry_roots(profile: &Path, storage: &Path) -> Vec<PathBuf> {
    let mut roots = vec![storage.to_path_buf()];
    let default_registry = profile.join(".creator-workspaces");
    if !roots.iter().any(|root| same_path(root, &default_registry)) {
        roots.push(default_registry);
    }
    roots
}
/// The automation retirement Projects composes, for FN-4's removed-project
/// deletion (same profile store, same registry roots).
pub(crate) fn scheduler_retirement(values: &BTreeMap<String, String>) -> Option<owners::SchedulerRetirement> {
    let env: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let profile = absolute(&env, "CODEVALANCHE_DESKTOP_USER_DATA_DIR")?;
    let storage = absolute(&env, "CODEVALANCHE_WORKSPACE_ROOT")?;
    let registry_roots = registry_roots(&profile, &storage);
    Some(owners::SchedulerRetirement { profile, registry_roots })
}
fn same_path(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    } else {
        a == b
    }
}

/// FN-6's owner is live only when its row is enabled and its runtime has
/// mounted this profile; otherwise Projects cannot read preview sessions.
fn mounted_web(env: &HashMap<&str, &str>) -> Option<Arc<dyn ProjectsWebOwner>> {
    let profile = absolute(env, "CODEVALANCHE_DESKTOP_USER_DATA_DIR")?;
    if env.get(codevalanche_workspace_web::ingress::ROUTES_FLAG) != Some(&"1")
        || !codevalanche_workspace_web::ingress::is_mounted(&profile)
    {
        return None;
    }
    let values = env.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
    let transport = codevalanche_ai_connections::transport::NativeTransport::from_environment(&values).ok()?;
    Some(Arc::new(owners::MountedWorkspaceWeb {
        profile,
        transport: Arc::new(transport),
    }))
}

/// The factory `native_route_extensions::projects::build` calls once, under
/// the Projects flag, while the ingress is built.
pub fn factory(env: &HashMap<&str, &str>) -> Option<SharedHost> {
    let runtime = supplied().lock().unwrap_or_else(|p| p.into_inner()).clone();
    host_with(env, runtime)
}
/// The host over the given FN-3 owners (the factory's body; the census asks
/// it with a runtime it composed itself, without the startup global).
pub fn host_with(env: &HashMap<&str, &str>, runtime: AgentRuntimeOwners) -> Option<SharedHost> {
    let inputs = ProjectsOwnerInputs {
        // Astra 1.1.70.7 (clean Windows, no GitHub session): FN-6 mounts only
        // with a signed-in GitHub CLI, and without its owner Projects built no
        // host, so local folders could neither load nor be added. Previews and
        // pull requests answer "unavailable" instead; Projects itself works.
        web: Some(mounted_web(env).unwrap_or_else(|| Arc::new(owners::WorkspaceWebUnavailable))),
        settings_evidence: Arc::new(NoRuntimeEvidence),
        runtime,
    };
    let host = compose(env, &inputs);
    if host.is_none() {
        crate::logging::warn("projects_native_owners_incomplete", None);
    }
    host.map(|host| Arc::new(host) as SharedHost)
}

/// Startup composition: call once, before the native ingress is built.
pub fn install_at_startup() {
    let _ = install_host_factory(factory);
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

impl NativeProjectsHost for ComposedProjectsHost {
    fn workspace_authorization(&self) -> Arc<dyn WorkspaceAuthorization> {
        Arc::new(owners::LocalDevWorkspaceAuthorization)
    }
    fn admit(&self, ctx: &ProjectsContext, request: &ProjectsRequest, route: &RouteMatch<'_>) -> ProjectsResult<TrustedRequestFacts> {
        self.admission.admit(ctx, request, route, now_ms())
    }
    fn check_project_root(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> ProjectsResult<()> {
        owners::check_project_root(root)
    }
    fn readiness_facts(&self) -> ReadinessFacts {
        self.readiness.clone()
    }
    fn onboarding_model(&self, _: &ProjectsContext) -> ProjectsResult<(PathBuf, Value)> {
        self.onboarding.model()
    }
    fn recovery(&self) -> &dyn RecoveryHost {
        self.runtime.recovery.as_ref()
    }
    fn notifications(&self) -> &dyn NotificationSources {
        &self.notifications
    }
    fn settings(&self) -> &dyn ProjectsSettingsService {
        &self.settings
    }
    fn automations(&self) -> &dyn ProjectAutomationService {
        &self.automations
    }
    fn lifecycle(&self) -> &dyn ProjectLifecycleService {
        self.runtime.lifecycle.as_ref()
    }
    fn prepare_projects(&self, ctx: &ProjectsContext, workspace_id: Option<&str>) -> ProjectsResult<()> {
        self.runtime.run_preparation.prepare_projects(ctx, workspace_id)
    }
    fn checkpoint_runtime_sources(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<CheckpointRuntimeSources> {
        self.runtime.checkpoint.checkpoint_runtime_sources(ctx, manifest)
    }
    fn preview_session(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value> {
        self.web.preview_session(ctx, manifest)
    }
    fn git_external_operation(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        method: &str,
        query: &BTreeMap<String, String>,
        body: &Value,
    ) -> ProjectsResult<NativeResponse> {
        if method == "GET" && query.get("view").map(String::as_str) == Some("pull-request") {
            return self.web.pull_request(ctx, manifest, query);
        }
        if method == "POST" && body["action"] == "suggest-commit-message" {
            return self.web.suggest_commit_message(ctx, manifest, body);
        }
        // Activity Git's remote actions are FN-1's local Git owner now; only
        // the two operations above reach this port.
        Err(ProjectsError::new(
            503,
            "git_external_owner_unavailable",
            "This Git operation requires its native GitHub or AI owner.",
        ))
    }
}
const _: fn() = || {
    fn shared<T: Send + Sync>() {}
    shared::<ComposedProjectsHost>();
};

#[cfg(test)]
#[path = "projects_tests.rs"]
mod tests;
