//! FN-7 production assembly. No GUI, subprocess bridge or implicit profile.
pub mod cleanup;
mod config;
mod ports;
use codevalanche_desktop_domain_api::{
    self as api, computer_use, settings, updates, Domain, Router,
};
use codevalanche_desktop_host_domain::{
    cleanup::{CleanupService, CleanupSignals, CleanupWorker},
    feature_flags::{FeatureFlagSignals, FeatureFlagsOwner},
    terminal_command::TerminalCommandOwner,
    terminal_installation::TerminalInstallation,
};
pub use config::Configuration;
pub use ports::*;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
};

/// One update authority per explicit profile in this process. Shell install
/// handoff continues to read this authority's existing `updates` wire records.
static UPDATES: OnceLock<
    Mutex<HashMap<PathBuf, (Configuration, Weak<updates::NativeUpdateService>)>>,
> = OnceLock::new();
static LIVE_RUNTIMES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
/// The Computer Use runtime of each profile, with the lifecycle lease it
/// holds: a route table built again (a probe table, a rebuilt ingress) binds
/// the same runtime, so the app rules keep exactly one owner.
type ComputerUseSlot = (Weak<computer_use::ComputerUseRuntime>, Weak<LifecycleLease>);
static COMPUTER_USE: OnceLock<Mutex<HashMap<PathBuf, ComputerUseSlot>>> = OnceLock::new();

/// The live Computer Use runtime of `profile`, when a router holds one.
/// Never creates one: a reader must not become a second owner.
pub fn live_computer_use(profile: &std::path::Path) -> Option<Arc<computer_use::ComputerUseRuntime>> {
    COMPUTER_USE.get()?.lock().ok()?.get(profile).and_then(|(runtime, _)| runtime.upgrade())
}
fn reusable_computer_use(
    profile: &PathBuf,
) -> Option<(Arc<computer_use::ComputerUseRuntime>, Arc<LifecycleLease>)> {
    let slots = COMPUTER_USE.get()?.lock().ok()?;
    let (runtime, lease) = slots.get(profile)?;
    Some((runtime.upgrade()?, lease.upgrade()?))
}

struct LifecycleLease(PathBuf);
impl LifecycleLease {
    fn acquire(profile: &PathBuf) -> Result<Arc<Self>, &'static str> {
        if !LIVE_RUNTIMES
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| "fn7_runtime_owner_unavailable")?
            .insert(profile.clone())
        {
            return Err("fn7_runtime_already_owned");
        }
        Ok(Arc::new(Self(profile.clone())))
    }
}
impl Drop for LifecycleLease {
    fn drop(&mut self) {
        if let Ok(mut profiles) = LIVE_RUNTIMES.get_or_init(Default::default).lock() {
            profiles.remove(&self.0);
        }
    }
}
struct LeasedCleanupSignals {
    inner: api::NativeCleanupSignals,
    _lease: Option<Arc<LifecycleLease>>,
}
// Construct immediately after starting a worker. Field order applies on every
// exit path, including a later constructor error before Services is built.
struct WorkerOwnership<T> {
    _worker: Option<T>,
    _claim: Box<dyn Send + Sync>,
}
impl CleanupSignals for LeasedCleanupSignals {
    fn enabled(&self) -> bool {
        self.inner.enabled()
    }
    fn interactive(&self) -> bool {
        self.inner.interactive()
    }
    fn requests_in_flight(&self) -> u64 {
        self.inner.requests_in_flight()
    }
}

pub struct Services {
    pub configuration: Configuration,
    pub updates: Arc<updates::NativeUpdateService>,
    pub settings: settings::SettingsStore,
    pub computer_use: Option<Arc<computer_use::ComputerUseRuntime>>,
    pub automations: Option<Arc<api::automations::AutomationDomain>>,
    pub cleanup: Option<Arc<CleanupService>>,
    _remote_subscription: Option<updates::Subscription>,
    /// CU-PRESENCE-26n: the light and the Stop pill on the desktop follow the
    /// runtime's authority while these services live.
    _presence_subscription: Option<computer_use::AuthoritySubscription>,
    _cleanup_ownership: Option<WorkerOwnership<CleanupWorker>>,
    _automation_ownership: Option<WorkerOwnership<api::automations::AutomationBeatService>>,
    _runtime_lease: Option<Arc<LifecycleLease>>,
}
pub struct BuiltHost {
    pub router: Router,
    pub services: Arc<Services>,
    pub bound_domains: Vec<Domain>,
}
struct FeatureSignals(Arc<Services>);
impl FeatureFlagSignals for FeatureSignals {
    fn remotely_disabled(&self) -> bool {
        self.0.updates.is_feature_disabled("phoneCompanion")
    }
}

pub fn build(environment: &HashMap<&str, &str>) -> Result<Router, &'static str> {
    Ok(build_with_collaborators(environment, Collaborators::default())?.router)
}

pub fn build_with_collaborators(
    environment: &HashMap<&str, &str>,
    mut ports: Collaborators,
) -> Result<BuiltHost, &'static str> {
    let configuration = Configuration::parse(environment)?;
    // Validate optional launch assets before constructing any live authority.
    if let Some(terminal) = &ports.terminal_command {
        config::validate_path(&terminal.executable).map_err(|_| "fn7_terminal_launcher_invalid")?;
        if !terminal.executable.is_file() || configuration.launch_token.is_empty() {
            return Err("fn7_terminal_launcher_invalid");
        }
    }
    if ports.computer_use.is_some() && ports.settings.is_none() {
        return Err("fn7_computer_use_settings_required");
    }
    if ports
        .automations
        .as_ref()
        .is_some_and(|ports| ports.interval.is_zero())
    {
        return Err("fn7_automation_interval_invalid");
    }
    let reused = ports
        .computer_use
        .as_ref()
        .and_then(|_| reusable_computer_use(&configuration.profile));
    let runtime_lease = if let Some((_, lease)) = &reused {
        Some(lease.clone())
    } else if ports.computer_use.is_some() || ports.cleanup.is_some() || ports.automations.is_some() {
        Some(LifecycleLease::acquire(&configuration.profile)?)
    } else {
        None
    };
    let updates = update_service(&configuration, ports.update_idle.take())?;
    let store = settings::SettingsStore::new(if configuration.explicit_settings_path {
        settings::SettingsEnvironment::explicit(&configuration.settings_path)
    } else {
        settings::SettingsEnvironment::user_data(&configuration.profile)
    });
    let fresh_computer_use = reused.is_none();
    let computer_use = ports.computer_use.take().map(|ports| {
        if let Some((runtime, _)) = &reused {
            return runtime.clone();
        }
        let preferences = store.clone();
        let remote = updates.clone();
        let lease = runtime_lease.clone();
        computer_use::ComputerUseRuntime::new(
            computer_use::NativeHost::windows(
                configuration.computer_use_state_root.join("app-rules.json"),
                configuration.computer_use_state_root.clone(),
            ),
            Arc::new(move || {
                let _lease = &lease;
                Ok(preferences
                    .get_api(&settings::NoRuntimeEvidence)
                    .ok()
                    .is_some_and(|value| {
                        value["settings"]["computerUse"]["enabled"] == true
                            && value["settingsAuthority"]["ready"] == true
                    }))
            }),
            Arc::new(move || Ok(remote.is_feature_disabled("computerUse"))),
            computer_use::Collaborators {
                activity: Some(ports.activity),
                journal: Some(ports.journal),
            },
        )
    });
    if let (Some(runtime), Some(lease), true) = (&computer_use, &runtime_lease, fresh_computer_use) {
        if let Ok(mut slots) = COMPUTER_USE.get_or_init(Default::default).lock() {
            slots.insert(configuration.profile.clone(), (Arc::downgrade(runtime), Arc::downgrade(lease)));
        }
    }
    let subscription = computer_use
        .as_ref()
        .map(|runtime| api::connect_updates_to_computer_use(&updates, runtime));
    let presence_subscription = computer_use
        .as_ref()
        .filter(|_| fresh_computer_use)
        .map(|runtime| runtime.subscribe_authority(0, crate::window::computer_use_presence::listener()));
    let (automations, automation_ownership) = if let Some(ports) = ports.automations.take() {
        let claim = (ports.claim_exclusive_writer)()?;
        let projects = Arc::new(LeasedProjects {
            inner: ports.projects,
            _lease: runtime_lease.clone(),
        });
        let domain = Arc::new(
            api::automations::AutomationDomain::open(
                configuration.profile.clone(),
                projects,
                ports.agent,
                ports.beat,
            )
            .map_err(|_| "fn7_automation_store_unavailable")?,
        );
        let worker = api::automations::AutomationBeatService::start(
            domain.clone(),
            ports.scheduler_context,
            ports.interval,
        )
        .map_err(|_| "fn7_automation_worker_unavailable")?;
        (
            Some(domain),
            Some(WorkerOwnership {
                _worker: Some(worker),
                _claim: claim,
            }),
        )
    } else {
        (ports.automations_bound.take(), None)
    };
    let (cleanup, cleanup_ownership) = if let Some(ports) = ports.cleanup.take() {
        let signals = Arc::new(LeasedCleanupSignals {
            inner: api::NativeCleanupSignals::new(
                configuration.cleanup_override.as_deref(),
                updates.clone(),
                ports.studio_interactive,
                ports.requests_in_flight,
            ),
            _lease: runtime_lease.clone(),
        });
        let enabled = signals.enabled();
        let service = Arc::new(CleanupService::new(configuration.profile.clone(), signals)?);
        // Claim installs this exact service in the manual owner and disarms
        // Node before a worker can run. Failure leaves scheduling untouched.
        let claim = (ports.claim_manual_and_scheduled_owner)(service.clone())?;
        let worker = if enabled {
            Some(service.start()?)
        } else {
            None
        };
        (
            Some(service),
            Some(WorkerOwnership {
                _worker: worker,
                _claim: claim,
            }),
        )
    } else {
        (None, None)
    };
    let services = Arc::new(Services {
        configuration: configuration.clone(),
        updates: updates.clone(),
        settings: store.clone(),
        computer_use: computer_use.clone(),
        automations: automations.clone(),
        cleanup,
        _remote_subscription: subscription,
        _presence_subscription: presence_subscription,
        _cleanup_ownership: cleanup_ownership,
        _automation_ownership: automation_ownership,
        _runtime_lease: runtime_lease,
    });
    let mut router = Router::new();
    let mut bound_domains = vec![Domain::FeatureFlags, Domain::Updates];
    // This Arc also retains subscriptions and lifecycle guards when `build`
    // returns only a Router to the ingress registration.
    router.bind_feature_flags(Arc::new(FeatureFlagsOwner::new(
        Some(configuration.profile.join("feature-flags.json")),
        configuration.phone_companion_override.clone(),
        Arc::new(FeatureSignals(services.clone())),
    )));
    router.bind_updates(updates);
    if let Some(ports) = ports.settings {
        let projection: Arc<dyn settings::SettingsProjection> = if let Some(runtime) = &computer_use
        {
            Arc::new(api::SharedSettingsProjection::new(
                ports.projection,
                runtime.clone(),
            ))
        } else {
            ports.projection
        };
        router.bind_settings(store, projection, ports.warm_catalog);
        bound_domains.push(Domain::Settings);
    }
    if let Some(runtime) = computer_use {
        router.bind_computer_use(runtime);
        bound_domains.push(Domain::ComputerUse);
    }
    if let Some(ports) = ports.local_servers {
        router.bind_local_servers(
            ports.preview_pids,
            ports.workspaces,
            Arc::new(api::local_host::local_servers::NativeCollectors),
        );
        bound_domains.push(Domain::LocalServers);
    }
    if let Some(ports) = ports.sandbox {
        router.bind_sandbox(
            ports.binding,
            ports.sessions,
            ports.cache,
            configuration.version.clone(),
        );
        bound_domains.push(Domain::Sandbox);
    }
    if let Some(automations) = automations {
        router.bind_automations(automations);
        bound_domains.push(Domain::Automations);
    }
    if let Some(terminal) = ports.terminal {
        router.bind_terminal(terminal);
        bound_domains.push(Domain::Terminal);
    }
    if let Some(ports) = ports.terminal_command {
        let installation = TerminalInstallation::new(
            configuration.profile.clone(),
            ports.executable,
            ports.user_path,
        )
        .map_err(|_| "fn7_terminal_launcher_invalid")?;
        router.bind_terminal_command(Arc::new(TerminalCommandOwner::new(
            installation,
            configuration.launch_token.clone(),
        )));
        bound_domains.push(Domain::TerminalCommand);
    }
    if let Some(accounts) = ports.account_provider {
        router.bind_accounts(accounts, ports.account_v2);
        bound_domains.push(Domain::Accounts);
    }
    if let Some(adoption) = ports.adoption {
        router.bind_adoption(adoption);
        bound_domains.push(Domain::Adoption);
    }
    Ok(BuiltHost {
        router,
        services,
        bound_domains,
    })
}

struct LeasedProjects {
    inner: Arc<dyn api::automations::ProjectsAuthority>,
    _lease: Option<Arc<LifecycleLease>>,
}
impl api::automations::ProjectsAuthority for LeasedProjects {
    fn resolve(
        &self,
        context: &api::automations::AdmittedContext,
        root: &str,
    ) -> api::automations::Result<api::automations::Workspace> {
        self.inner.resolve(context, root)
    }
    fn enumerate(
        &self,
        context: &api::automations::AdmittedContext,
    ) -> api::automations::Result<Vec<api::automations::Workspace>> {
        self.inner.enumerate(context)
    }
}

/// Whether `build_with_collaborators` accepts `path` as the terminal
/// launcher, so a composer can leave the port empty instead of failing the row.
pub fn valid_terminal_launcher(path: &std::path::Path) -> bool {
    config::validate_path(path).is_ok() && path.is_file()
}

/// The live update authority of `profile`, when a router holds one. Never
/// creates one: a reader must not become a second owner.
pub fn live_update_service(profile: &std::path::Path) -> Option<Arc<updates::NativeUpdateService>> {
    UPDATES
        .get()?
        .lock()
        .ok()?
        .get(profile)
        .and_then(|(_, owner)| owner.upgrade())
}

fn update_service(
    configuration: &Configuration,
    idle: Option<Arc<dyn updates::IdleCollaborator>>,
) -> Result<Arc<updates::NativeUpdateService>, &'static str> {
    let mut owners = UPDATES
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| "fn7_update_owner_unavailable")?;
    if let Some((prior, owner)) = owners.get(&configuration.profile) {
        if let Some(owner) = owner.upgrade() {
            // A table built again carries the same process-wide census; only
            // adding one to an owner that was built without it is a conflict.
            if prior != configuration || (idle.is_some() && !owner.has_idle()) {
                return Err("fn7_update_owner_configuration_conflict");
            }
            return Ok(owner);
        }
    }
    let mut config = updates::UpdateConfig::new(
        configuration.profile.join("updates"),
        &configuration.version,
    );
    config.app_name = configuration.app_name.clone();
    config.current_commit = configuration.commit.clone();
    config.build_label = configuration.build_label.clone();
    config.release_manifest_path = configuration.release_manifest_path.clone();
    config.releases_url = configuration.releases_url.clone();
    config.idle = idle;
    config.small_updates = configuration.small_updates;
    if let Some(url) = &configuration.feed_url {
        let pins = crate::update_publisher::embedded_publisher_pins()?.map(|pins| serde_json::json!({"subjectSha256":pins.subject_sha256,"thumbprintSha256":pins.thumbprint_sha256}));
        let mut authority = updates::FeedAuthority::new(url, &configuration.channel, pins);
        authority.authorization = configuration.feed_authorization.clone();
        authority.cohort = configuration.cohort.clone();
        config.feed = Some(authority);
    }
    let owner = updates::NativeUpdateService::new(config);
    owners.insert(
        configuration.profile.clone(),
        (configuration.clone(), Arc::downgrade(&owner)),
    );
    Ok(owner)
}

