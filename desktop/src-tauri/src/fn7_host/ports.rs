//! Production collaborators belong to their existing native owners. An absent
//! port leaves the corresponding domain unbound; it cannot authorize a replay.
use codevalanche_desktop_domain_api::{
    self as api, computer_use,
    local_host::{local_servers, sandbox},
    settings,
};
use codevalanche_desktop_host_domain::{
    accounts::AccountProvider, adoption::AdoptionAuthority, cleanup::CleanupService,
    terminal_installation::UserPath,
};
use std::{path::PathBuf, sync::Arc};

pub struct AutomationPorts {
    pub projects: Arc<dyn api::automations::ProjectsAuthority>,
    pub agent: Arc<dyn api::automations::AgentExecution>,
    pub beat: Arc<dyn api::automations::BeatCollaborator>,
    pub scheduler_context: Arc<dyn api::automations::SchedulerContextProvider>,
    pub interval: std::time::Duration,
    /// Refuse until Node's ledger writer and scheduler are both disarmed.
    pub claim_exclusive_writer:
        Arc<dyn Fn() -> Result<Box<dyn Send + Sync>, &'static str> + Send + Sync>,
}

pub struct SettingsPorts {
    pub projection: Arc<dyn settings::SettingsProjection>,
    pub warm_catalog: Arc<dyn Fn() + Send + Sync>,
}
pub struct ComputerUsePorts {
    pub activity: Arc<dyn computer_use::WorkspaceActivity>,
    pub journal: Arc<dyn computer_use::RunJournal>,
}
pub struct LocalServersPorts {
    pub preview_pids: Arc<dyn local_servers::PreviewPidSource + Send>,
    pub workspaces: Arc<dyn local_servers::WorkspaceRegistry + Send>,
}
pub struct SandboxPorts {
    pub binding: Arc<dyn sandbox::PersonalCodexBinding + Send>,
    pub sessions: Arc<dyn sandbox::MetadataSessionFactory + Send>,
    pub cache: Arc<dyn sandbox::SandboxCacheInvalidator + Send>,
}
pub struct TerminalCommandPorts {
    /// The launcher staged and verified by FN-8, never a request-selected path.
    pub executable: PathBuf,
    pub user_path: Arc<dyn UserPath>,
}
/// The returned guard must keep both the manual binding and the disarmed Node
/// scheduler in force. Dropping it releases that exclusive ownership.
pub type CleanupClaim =
    Arc<dyn Fn(Arc<CleanupService>) -> Result<Box<dyn Send + Sync>, &'static str> + Send + Sync>;
pub struct CleanupPorts {
    pub studio_interactive: Arc<dyn Fn() -> bool + Send + Sync>,
    pub requests_in_flight: Arc<dyn Fn() -> u64 + Send + Sync>,
    pub claim_manual_and_scheduled_owner: CleanupClaim,
}
#[derive(Default)]
pub struct Collaborators {
    pub settings: Option<SettingsPorts>,
    pub computer_use: Option<ComputerUsePorts>,
    pub local_servers: Option<LocalServersPorts>,
    pub sandbox: Option<SandboxPorts>,
    pub automations: Option<AutomationPorts>,
    /// FN-7 L7a: the process's one automation domain, composed and driven by
    /// the shell's beat (`native_composition::agents_automations`). Bound as
    /// is: a route table built again never opens a second writer.
    pub automations_bound: Option<Arc<api::automations::AutomationDomain>>,
    pub terminal: Option<api::NativeHandler>,
    pub terminal_command: Option<TerminalCommandPorts>,
    pub account_provider: Option<Arc<dyn AccountProvider>>,
    pub account_v2: bool,
    pub adoption: Option<Arc<dyn AdoptionAuthority>>,
    pub update_idle: Option<Arc<dyn api::updates::IdleCollaborator>>,
    pub cleanup: Option<CleanupPorts>,
}

impl Collaborators {
    /// Every port by name, and whether it is bound.
    ///
    /// The struct is taken apart WITHOUT `..`, so a port added to it does not
    /// compile until it is named here; the boot line (`native_route_fn7::build`)
    /// and the composition's test read this list. Until 26 Nov 2026 `update_idle`
    /// was left empty by a `..Collaborators::default()` and nothing said so: the
    /// installed app refused every restart to update for two versions.
    pub fn census(&self) -> [(&'static str, bool); 12] {
        let Self {
            settings,
            computer_use,
            local_servers,
            sandbox,
            automations,
            automations_bound,
            terminal,
            terminal_command,
            account_provider,
            account_v2: _,
            adoption,
            update_idle,
            cleanup,
        } = self;
        [
            ("settings", settings.is_some()),
            ("computer_use", computer_use.is_some()),
            ("local_servers", local_servers.is_some()),
            ("sandbox", sandbox.is_some()),
            ("automations", automations.is_some()),
            ("automations_bound", automations_bound.is_some()),
            ("terminal", terminal.is_some()),
            ("terminal_command", terminal_command.is_some()),
            ("account_provider", account_provider.is_some()),
            ("adoption", adoption.is_some()),
            ("update_idle", update_idle.is_some()),
            ("cleanup", cleanup.is_some()),
        ]
    }
}
