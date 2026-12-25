//! FN-3: the agent runtime composed from the app's live owners, and every
//! seam other compositions left for it.
//!
//! Two tiers, each all-or-nothing:
//!
//! - Workspace and attachment routes that need only FN-1's registry and the
//!   admitted session: `agent-tools` (+ `/history`, `/manifest`),
//!   `agent-coordination`, `agent-undo`, `ai-review-decisions` and the phone
//!   `agent/chat-attachments` route. Composed at startup.
//! - The run runtime (`NativeRuntime`): it opens the canonical run journal
//!   for writing, so exactly one runtime may hold it. It composes only when
//!   every owner in [`RunRuntimeOwners`] is live; then the run, metadata and
//!   owner-backed workspace routes answer natively, the sidecar is told the
//!   runtime is Rust's (`OWNER_ENV`), and the seams below are filled from it.
//!   Until then Node keeps the journal, every run route relays, and each seam
//!   keeps its current refusal.
//!
//! Seams filled from a composed runtime: PROJ's
//! `projects::supply_agent_runtime_owners` (recovery and lifecycle from
//! `LifecycleRuntime`, checkpoint sources and run preparation from their
//! owners), FN-4's `RuntimeQuiescence` (through [`runtime_quiescence`], a
//! late binding that refuses exactly as `None` did while no runtime holds),
//! and FN-2's `attach_cli_activity` (the runtime's live CLI census).
use super::projects::{AgentRuntimeOwners, CheckpointRuntimeOwner, RunPreparationOwner};
use super::agents_owners as production;
use super::agents_queue as queue;
use super::projects_owners::LocalDevWorkspaceAuthorization;
use crate::native_route_extensions::agents::{self as adapter, AgentServices, WorkspaceRoutes};
use codevalanche_agent_runtime::{
    http::{
        metadata::dispatcher::MetadataService, prediction_service::PredictionService,
        runs::{recover::NativeRecoveryChoicePorts, service::RunsService, start::StartOwners},
    },
    ports::NativeAiPort,
    runtime::{
        accepted_material::AcceptedMaterialProducer, ActorFactory,
        lifecycle::{LifecycleNativeHost, LifecycleRuntime},
        queue_tick_ports::NativeQueueTickPorts,
        quota::QuotaService,
        ActorPlanOwner, ConversationOwner, NativeEffectOwner, NativeRunArtifacts, NativeRunHost,
        NativeRuntime, RunQueue, RuntimeServices, SharedReceipts,
    },
    workspace::{
        ports::{self as workspace_ports, WorkspaceServices},
        queue_authority::NativeQueueRunBinding,
        queue_transport::RouteTransport,
        WorkspaceRuntime,
    },
    JournalConfig, RealClock, RuntimeStore,
};
use codevalanche_projects::{
    registry::{ProjectLifecycleScope, ProjectLifecycleService, ProjectQuiescence},
    ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, RwLock},
};

/// Which runtime holds the run journal, as the sidecar is told: `rust` only
/// while the native runtime composed; Node then neither prepares the journal
/// nor starts, recovers or reconciles runs.
pub const OWNER_ENV: &str = "CODEVALANCHE_NATIVE_AGENT_RUNTIME_OWNER";

fn flag(values: &BTreeMap<String, String>, key: &str) -> bool {
    values.get(key).map(String::as_str) == Some("1")
}
fn absolute(values: &BTreeMap<String, String>, key: &str) -> Option<PathBuf> {
    let value = values.get(key)?.trim();
    let path = PathBuf::from(value);
    (!value.is_empty() && path.is_absolute()).then_some(path)
}

fn unbound() -> ProjectsError {
    ProjectsError::new(503, "native_owner_unavailable", "Native agent owner is unavailable.")
}

/// A workspace owner slot without a live owner. The adapter never routes a
/// tail to it (`adapter::OWNER_TAILS`); reaching it anyway is a refusal.
pub(crate) struct Unbound;
impl workspace_ports::ConversationOwner for Unbound {
    fn canonical_id(&self, _: &ProjectsContext, _: &Value, _: &str, _: bool) -> ProjectsResult<String> {
        Err(unbound())
    }
    fn assert_not_purged(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        Err(unbound())
    }
}
impl workspace_ports::BrowserOwner for Unbound {
    fn wait_commands(&self, _: &ProjectsContext, _: &Value, _: &str, _: u64, _: &AtomicBool) -> ProjectsResult<Option<Vec<Value>>> {
        Err(unbound())
    }
    fn register(&self, _: &ProjectsContext, _: &Value, _: &str, _: bool) -> ProjectsResult<()> {
        Err(unbound())
    }
    fn unregister(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        Err(unbound())
    }
    fn hold(&self, _: &ProjectsContext, _: &Value, _: &str, _: &str, _: bool) -> ProjectsResult<bool> {
        Err(unbound())
    }
    fn begin(&self, _: &ProjectsContext, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Err(unbound())
    }
    fn complete(&self, _: &ProjectsContext, _: &Value, _: &str, _: &str, _: &Value) -> ProjectsResult<bool> {
        Err(unbound())
    }
}
impl workspace_ports::ComputerUseOwner for Unbound {
    fn session(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Option<Value>> {
        Err(unbound())
    }
    fn stop(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<Value> {
        Err(unbound())
    }
    fn decide(&self, _: &ProjectsContext, _: &Value, _: &str, _: workspace_ports::ComputerDecision) -> ProjectsResult<Value> {
        Err(unbound())
    }
}
impl workspace_ports::HarnessTurnOwner for Unbound {
    fn retained(&self, _: &workspace_ports::Scope<'_>) -> ProjectsResult<workspace_ports::HarnessTurn> {
        Err(unbound())
    }
    fn dropped(&self, _: &workspace_ports::Scope<'_>) -> ProjectsResult<Option<workspace_ports::DroppedWork>> {
        Err(unbound())
    }
}
impl workspace_ports::TurnMutationOwner for Unbound {
    fn reserve_recovery<'a>(&'a self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Box<dyn workspace_ports::TurnRecoveryGuard + 'a>> {
        Err(unbound())
    }
    fn prepare_mutation(&self, _: &ProjectsContext, _: &Value, _: &codevalanche_fs_journal::turn::TurnStore, _: &str) -> ProjectsResult<()> {
        Err(unbound())
    }
}
impl workspace_ports::QueueRunOwner for Unbound {
    fn admission_guard<'a>(&'a self, _: &workspace_ports::Scope<'_>) -> ProjectsResult<Box<dyn workspace_ports::QueueAdmissionGuard + 'a>> {
        Err(unbound())
    }
    fn occupied(&self, _: &workspace_ports::Scope<'_>) -> ProjectsResult<bool> {
        Err(unbound())
    }
    fn run_status(&self, _: &workspace_ports::Scope<'_>, _: &str, _: &str) -> ProjectsResult<workspace_ports::QueueRunStatus> {
        Err(unbound())
    }
    fn recovery_evidence(&self, _: &workspace_ports::Scope<'_>, _: &Value) -> ProjectsResult<workspace_ports::ClaimRecoveryEvidence> {
        Err(unbound())
    }
    fn verify_start_binding(&self, _: &workspace_ports::Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Err(unbound())
    }
    fn wake(&self, _: &workspace_ports::Scope<'_>) {}
}

/// The workspace owners the run runtime does not provide itself.
#[derive(Clone, Default)]
pub struct WorkspaceOwners {
    pub conversations: Option<Arc<dyn workspace_ports::ConversationOwner>>,
    pub browser: Option<Arc<dyn workspace_ports::BrowserOwner>>,
    pub computer: Option<Arc<dyn workspace_ports::ComputerUseOwner>>,
    pub turns: Option<Arc<dyn workspace_ports::TurnMutationOwner>>,
}

/// Every owner the run runtime needs; `None` keeps it uncomposed.
#[derive(Default)]
pub struct RunRuntimeOwners {
    pub journal: Option<JournalConfig>,
    pub ai: Option<Arc<dyn NativeAiPort>>,
    pub host: Option<Arc<dyn NativeRunHost>>,
    pub conversations: Option<Arc<dyn ConversationOwner>>,
    pub queue: Option<Arc<dyn RunQueue>>,
    pub plans: Option<Arc<dyn ActorPlanOwner>>,
    pub actors: Option<Arc<dyn ActorFactory>>,
    pub receipts: Option<Box<dyn FnOnce() -> Option<SharedReceipts> + Send>>,
    pub effects: Option<Arc<dyn NativeEffectOwner>>,
    pub artifacts: Option<Arc<dyn NativeRunArtifacts>>,
    pub quota: Option<Arc<QuotaService>>,
    pub materials: Option<Arc<AcceptedMaterialProducer>>,
    pub lifecycle: Option<Arc<dyn LifecycleNativeHost>>,
    pub checkpoint: Option<Arc<dyn CheckpointRuntimeOwner>>,
    pub run_preparation: Option<Arc<dyn RunPreparationOwner>>,
    pub metadata: Option<Arc<MetadataService>>,
    pub prediction: Option<Arc<PredictionService>>,
    /// Whether `metadata` also owns the permissions route (its harness facts
    /// are live: FN-2's owner composed); false keeps that route with Node.
    pub permissions: bool,
    pub workspace: WorkspaceOwners,
    /// The shell's session jar, for the prompt-queue wakeup's session checks
    /// (not an owner slot: without it the wakeup refuses to dispatch).
    pub session_jar: Option<Arc<crate::proxy::cookies::SessionCookieJar>>,
}
impl RunRuntimeOwners {
    /// The slots still empty, by name, for the boot log and the report.
    pub fn missing(&self) -> Vec<&'static str> {
        let slots = [
            ("journal", self.journal.is_some()),
            ("ai", self.ai.is_some()),
            ("host", self.host.is_some()),
            ("conversations", self.conversations.is_some()),
            ("queue", self.queue.is_some()),
            ("plans", self.plans.is_some()),
            ("actors", self.actors.is_some()),
            ("receipts", self.receipts.is_some()),
            ("effects", self.effects.is_some()),
            ("artifacts", self.artifacts.is_some()),
            ("quota", self.quota.is_some()),
            ("materials", self.materials.is_some()),
            ("lifecycle", self.lifecycle.is_some()),
            ("checkpoint", self.checkpoint.is_some()),
            ("run_preparation", self.run_preparation.is_some()),
            ("workspace.conversations", self.workspace.conversations.is_some()),
            ("workspace.browser", self.workspace.browser.is_some()),
            ("workspace.computer", self.workspace.computer.is_some()),
            ("workspace.turns", self.workspace.turns.is_some()),
        ];
        slots
            .into_iter()
            .filter(|(_, present)| !present)
            .map(|(name, _)| name)
            .collect()
    }
    /// Route-only owners that do not hold the run journal: without them the
    /// runtime still composes and only their routes (permissions,
    /// harness-commands; composer-prediction) stay with Node.
    pub fn relayed(&self) -> Vec<&'static str> {
        [
            ("metadata", self.metadata.is_some()),
            ("permissions", self.metadata.is_some() && self.permissions),
            ("prediction", self.prediction.is_some()),
        ]
            .into_iter()
            .filter(|(_, present)| !present)
            .map(|(name, _)| name)
            .collect()
    }
}

/// The run runtime and everything filled from it.
pub struct ComposedRuntime {
    pub runtime: Arc<NativeRuntime>,
    /// The runs routes: start owners and the prompt-queue wakeup mounted.
    pub runs: Arc<RunsService>,
    pub lifecycle: Arc<LifecycleRuntime>,
    pub projects: AgentRuntimeOwners,
    pub workspace: Arc<WorkspaceRuntime>,
    pub metadata: Option<Arc<MetadataService>>,
    pub prediction: Option<Arc<PredictionService>>,
    pub permissions: bool,
    pub cli_activity: Arc<dyn codevalanche_ai_connections::qualification::CliActivity>,
}

/// The runtime, or `None` when any owner is missing or the journal cannot be
/// held. Never partial: no journal is opened unless every owner is present.
pub fn compose_runtime(owners: RunRuntimeOwners) -> Option<ComposedRuntime> {
    compose_runtime_with_store(owners, |config| RuntimeStore::open(config).ok())
}

fn compose_runtime_with_store(
    owners: RunRuntimeOwners,
    open_store: impl FnOnce(JournalConfig) -> Option<Arc<RuntimeStore>>,
) -> Option<ComposedRuntime> {
    if !owners.missing().is_empty() {
        return None;
    }
    // The receipt key is the journal's own audit secret: read once the
    // journal is held (a first boot creates it), never before.
    let store = open_store(owners.journal?)?;
    let receipts = (owners.receipts?)()?;
    let runtime = NativeRuntime::new(
        store,
        RuntimeServices {
            ai: owners.ai?,
            host: owners.host?,
            conversations: owners.conversations?,
            queue: owners.queue?,
            plans: owners.plans?,
            actors: owners.actors?,
            receipts,
            effects: owners.effects?,
            artifacts: owners.artifacts?,
            quota: owners.quota?,
            materials: owners.materials?,
        },
        Arc::new(RealClock),
    );
    runtime.set_automatic_hold(Box::new(super::missions::veto_automatic_turn));
    super::agents_owners_ai::bind_runtime(&runtime);
    super::agents_owners_lifecycle::bind_runtime(&runtime);
    super::agents_tools_approvals::register(&runtime);
    let lifecycle = Arc::new(LifecycleRuntime {
        runtime: runtime.clone(),
        host: owners.lifecycle?,
    });
    let workspace = owners.workspace;
    let workspace = Arc::new(WorkspaceRuntime::new(WorkspaceServices {
        conversations: workspace.conversations?,
        browser: workspace.browser?,
        computer: workspace.computer?,
        harness: runtime.clone(),
        turns: workspace.turns?,
        queue: runtime.clone(),
    }).with_queue_session(Arc::new(queue::JarDispatchSession { jar: owners.session_jar.clone() })));
    let runs = runs_service(&runtime, owners.session_jar);
    // The live CLI census is the runtime's own (`runtime::cli_activity`).
    let cli_activity: Arc<dyn codevalanche_ai_connections::qualification::CliActivity> = runtime.clone();
    Some(ComposedRuntime {
        projects: AgentRuntimeOwners {
            recovery: Some(lifecycle.clone()),
            lifecycle: Some(lifecycle.clone()),
            checkpoint: owners.checkpoint,
            run_preparation: owners.run_preparation,
        },
        runtime,
        runs,
        lifecycle,
        workspace,
        metadata: owners.metadata,
        prediction: owners.prediction,
        permissions: owners.permissions,
        cli_activity,
    })
}

/// POST /runs with its start owners (FN-4 conversations, the native queue
/// binding, the runtime as queue owner) and the prompt-queue wakeup over
/// FN-4, the session jar and the runs routes in process, and the interrupted
/// run choice over the same routes.
fn runs_service(
    runtime: &Arc<NativeRuntime>,
    jar: Option<Arc<crate::proxy::cookies::SessionCookieJar>>,
) -> Arc<RunsService> {
    let routes = queue::InProcessRunRoutes::new(jar.clone());
    let service = Arc::new(
        RunsService::new(runtime.clone())
            .with_start(Arc::new(StartOwners {
                conversations: Some(Arc::new(production::Fn4RunConversations)),
                queue_binding: Some(Arc::new(NativeQueueRunBinding)),
                queue_owner: Some(runtime.clone()),
            }))
            .with_queue_tick(Arc::new(NativeQueueTickPorts {
                runtime: runtime.clone(),
                conversations: Arc::new(queue::Fn4ConversationLister),
                drafts: Arc::new(queue::Fn4QueueDrafts),
                session: Arc::new(queue::JarDispatchSession { jar }),
                transport: RouteTransport::new(routes.clone()),
            }))
            // An interrupted run's choice starts its successor through the
            // same runs routes, then hands the old run over.
            .with_recovery(Arc::new(NativeRecoveryChoicePorts {
                runtime: runtime.clone(),
                transport: RouteTransport::new(routes.clone()),
            })),
    );
    routes.bind(&service);
    service
}

/// The startup tier: routes that need only FN-1's registry and the session.
fn registry_tier() -> AgentServices {
    AgentServices {
        authorization: Arc::new(LocalDevWorkspaceAuthorization),
        runs: None,
        metadata: None,
        companion: Some(companion::service()),
        attachments: true,
        workspace: Some(WorkspaceRoutes {
            runtime: Arc::new(WorkspaceRuntime::new(WorkspaceServices {
                conversations: Arc::new(Unbound),
                browser: Arc::new(Unbound),
                computer: Arc::new(Unbound),
                harness: Arc::new(Unbound),
                turns: Arc::new(Unbound),
                queue: Arc::new(Unbound),
            })),
            owned: BTreeSet::new(),
        }),
        prediction: None,
        permissions: false,
    }
}

/// Every family, from a composed runtime.
pub(crate) fn runtime_tier(composed: &ComposedRuntime) -> AgentServices {
    AgentServices {
        authorization: Arc::new(LocalDevWorkspaceAuthorization),
        runs: Some(composed.runs.clone()),
        metadata: composed.metadata.clone(),
        // Without the metadata owner the companion catalog keeps its
        // registry-tier owner.
        companion: composed.metadata.is_none().then(companion::service),
        attachments: true,
        workspace: Some(WorkspaceRoutes {
            runtime: composed.workspace.clone(),
            owned: adapter::OWNER_TAILS.iter().copied().collect(),
        }),
        prediction: composed.prediction.clone(),
        permissions: composed.permissions && composed.metadata.is_some(),
    }
}

/// Check of 1.1.58: a deleted or archived conversation's running turns stop
/// (no-op while no runtime is bound).
pub fn stop_conversation_runs(ctx: &codevalanche_conversations::Context, workspace_id: &str, conversation_id: &str) {
    let runtime = RUNTIME.read().unwrap_or_else(|p| p.into_inner()).clone();
    if let Some(lifecycle) = runtime {
        let agent = codevalanche_agent_runtime::AgentContext {
            projects: ctx.projects.clone(),
            request_id: format!("conversation-closed-{conversation_id}"),
            now: ctx.projects.now.clone(),
        };
        lifecycle.runtime.cancel_conversation_runs(&agent, workspace_id, conversation_id, "user");
    }
}

/// Before a Safe Reset deletes anything: no agent starts and every running one
/// is stopped. A failure lets agents start again; nothing was deleted.
pub fn stop_every_run_for_reset(mut projects: ProjectsContext) -> Result<(), String> {
    super::agents_owners_host::hold_new_runs(true);
    let runtime = RUNTIME.read().unwrap_or_else(|p| p.into_inner()).clone();
    let Some(lifecycle) = runtime else { return Ok(()) };
    projects.now = iso_now();
    // The host lets go of a project only for the account it belongs to: checked
    // for each agent, as the account that started it.
    projects.authorization = Some(Arc::new(LocalDevWorkspaceAuthorization));
    let ctx = codevalanche_agent_runtime::AgentContext {
        request_id: "safe-reset".into(),
        now: projects.now.clone(),
        projects,
    };
    lifecycle.runtime.stop_every_run(&ctx).map_err(|error| {
        super::agents_owners_host::hold_new_runs(false);
        error.code.to_string()
    })
}

/// FN-4's project quiescence half, bound late: while no runtime holds it
/// refuses exactly as the absent owner did.
pub struct LateQuiescence;
static RUNTIME: RwLock<Option<Arc<LifecycleRuntime>>> = RwLock::new(None);
impl super::owners::RuntimeQuiescence for LateQuiescence {
    fn settle_stranded_runs(&self, ctx: &ProjectsContext, workspace_id: &str, code_roots: &[std::path::PathBuf]) {
        let runtime = RUNTIME.read().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(runtime) = runtime {
            runtime.settle_stranded_runs(ctx, workspace_id, code_roots);
        }
    }
    fn stop_project_runs(&self, ctx: &ProjectsContext, workspace_id: &str) {
        let runtime = RUNTIME.read().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(runtime) = runtime {
            runtime.stop_project_runs(ctx, workspace_id);
        }
    }
    fn reserve(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        let runtime = RUNTIME.read().unwrap_or_else(|p| p.into_inner()).clone();
        match runtime {
            Some(runtime) => runtime.quiesce_project(ctx, scope),
            None => Err(ProjectsError::new(
                503,
                "native_owner_unavailable",
                "Native project quiescence is unavailable.",
            )),
        }
    }
}
pub fn runtime_quiescence() -> Arc<dyn super::owners::RuntimeQuiescence> {
    Arc::new(LateQuiescence)
}

/// `new Date().toISOString()`.
fn iso_now() -> String {
    let t = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

/// The run journal Node writes (`resolveCodevalancheDesktopAgentEventLogRoot`
/// and its audit key), held by the native owner when it composes.
pub fn journal_config(values: &BTreeMap<String, String>) -> Option<JournalConfig> {
    Some(JournalConfig {
        root_dir: absolute(values, "CODEVALANCHE_AGENT_EVENT_LOG_ROOT")?,
        owner_id: "codevalanche-desktop-native-runtime".into(),
        external_key: absolute(values, "CODEVALANCHE_AGENT_EVENT_LOG_AUDIT_KEY_PATH"),
        created_at: iso_now(),
    })
}

/// The live owners this process has at startup. Slots without a production
/// owner stay `None` and are logged by name.
pub fn live_owners(values: &BTreeMap<String, String>) -> RunRuntimeOwners {
    let journal = journal_config(values);
    let receipts_root = journal.as_ref().map(|journal| journal.root_dir.clone());
    let mission_fixture = crate::playlist_mode::mission_fixture_active();
    let metadata = if mission_fixture { None } else {
        super::agents_owners_commands::metadata(
            values,
            codevalanche_agent_runtime::http::metadata::companion::CompanionService::new(Arc::new(companion::ShellCompanion)),
        )
    };
    RunRuntimeOwners {
        journal,
        ai: crate::playlist_mode::mission_ai_port().or_else(|| super::agents_owners_ai::ai_owner(values)),
        quota: crate::playlist_mode::mission_quota_port().or_else(|| super::agents_owners_quota::quota_owner(values)),
        receipts: receipts_root.map(|root| {
            Box::new(move || production::journal_receipts(&root))
                as Box<dyn FnOnce() -> Option<SharedReceipts> + Send>
        }),
        conversations: Some(Arc::new(production::Fn4RunConversations)),
        queue: Some(Arc::new(production::PromptQueueRunQueue)),
        materials: Some(Arc::new(AcceptedMaterialProducer::new(Arc::new(production::ModelImageSupport)))),
        actors: Some(Arc::new(codevalanche_agent_runtime::runtime::NativeActors)),
        plans: Some(super::agents_owners_plans::plans(values)),
        effects: Some(Arc::new(super::agents_owners_plans::ShellEffects {
            tools: super::agents_tools::ToolEnv::from_values(values),
        })),
        lifecycle: Some(super::agents_owners_lifecycle::lifecycle_owner()),
        checkpoint: Some(Arc::new(super::agents_owners_lifecycle::RuntimeCheckpointSources)),
        run_preparation: Some(Arc::new(super::agents_owners_lifecycle::RuntimeRunPreparation)),
        // Bound late: `register_all` creates the update authority after boot.
        host: Some(super::agents_owners_host::late_run_host()),
        artifacts: Some(Arc::new(super::agents_owners_artifacts::NativeTurnArtifacts)),
        // `harness-commands` and `permissions` over FN-2's live owner.
        metadata: metadata.clone(),
        permissions: metadata.is_some(),
        // `composerPredictionService`'s read-only facts over the profile.
        prediction: if mission_fixture { None } else { super::agents_owners_prediction::prediction(values) },
        workspace: WorkspaceOwners {
            conversations: Some(Arc::new(production::Fn4RunConversations)),
            browser: Some(super::agents_owners_browser::browser_owner()),
            computer: Some(super::agents_owners_computer::computer_owner(values)),
            turns: Some(super::agents_owners_turns::turns_owner()),
        },
        ..RunRuntimeOwners::default()
    }
}

/// Fills every seam from a composed runtime; returns what the sidecar is told.
pub fn supply_seams(composed: &ComposedRuntime, values: &BTreeMap<String, String>) -> &'static str {
    super::projects::supply_agent_runtime_owners(composed.projects.clone());
    super::agents_owners_host::bind_store(composed.runtime.store.clone());
    super::agents_owners_mutation_audit::bind_runtime(&composed.runtime);
    *RUNTIME.write().unwrap_or_else(|p| p.into_inner()) = Some(composed.lifecycle.clone());
    if let (Some(profile), Some(token)) = (
        absolute(values, "CODEVALANCHE_DESKTOP_USER_DATA_DIR"),
        values.get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"),
    ) {
        crate::native_route_extensions::ai_connections::attach_cli_activity(
            &profile,
            token,
            &composed.cli_activity,
        );
    }
    adapter::install_services(Arc::new(runtime_tier(composed)));
    "rust"
}

static COMPOSED: std::sync::OnceLock<ComposedRuntime> = std::sync::OnceLock::new();

pub(crate) fn publish_verified_journal_marker(signals: &std::path::Path, revision: uuid::Uuid) -> codevalanche_fs_journal::FsResult<()> {
    let marker = serde_json::json!({"source": "running", "revision": revision.to_string()});
    codevalanche_fs_journal::atomic::replace_private_file(&signals.join("running.json"), marker.to_string().as_bytes())
}

/// The bootstrap call: before the Projects factory is installed and before
/// any route table is built. Under FN-3's flag only.
pub fn compose_at_boot(
    values: &mut BTreeMap<String, String>,
    jar: Option<&Arc<crate::proxy::cookies::SessionCookieJar>>,
    journal_verified: Arc<dyn Fn(uuid::Uuid) + Send + Sync>,
) {
    values.insert(OWNER_ENV.into(), "node".into());
    if !flag(values, adapter::FLAG) {
        return;
    }
    adapter::install_services(Arc::new(registry_tier()));
    let mut owners = live_owners(values);
    owners.session_jar = jar.cloned();
    let missing = owners.missing();
    let relayed = owners.relayed();
    // The desktop bootstrap has already observed first-frame visibility. Only
    // this path opts into a provisional snapshot and registers its verifier;
    // public/headless composition retains the verified-open contract.
    let composed = compose_runtime_with_store(owners, |config| {
        RuntimeStore::open_for_desktop(config).ok()
    });
    let owner = match composed {
        Some(composed) => {
            // Speed audit item 4: what each step of opening the agents' store
            // cost (fixed numbers only), so a slow start names its step.
            crate::logging::boot_event(
                "native.fn3-journal-open",
                "ok",
                Some(composed.runtime.store.opening_cost()),
            );
            let verifying = composed.runtime.store.clone();
            let cancelling = composed.runtime.store.clone();
            // 28 Nov 2026: the boot timeline had no line for the full verification, so a start that
            // waited on it (25 s on a 485 MB journal) named no step. It now says how long it took,
            // and the open conversation is told to read again: a read answered while it ran leaves
            // out a prompt that was accepted but had not reached the transcript yet.
            let signals = absolute(values, "CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(|profile| profile.join(".state-notifications"));
            crate::bootstrap::startup_verification::register(
                Arc::new(move || {
                    let started = std::time::Instant::now();
                    let signals = signals.clone();
                    let journal_verified = journal_verified.clone();
                    verifying.on_background_verification_settled(move |verified| {
                        crate::logging::boot_event("native.journal-verification", if verified { "ok" } else { "unavailable" },
                            // `durationMs`, not `elapsedMs`: that name is the line's own time since the process started.
                            Some(serde_json::json!({"durationMs": started.elapsed().as_millis() as u64})));
                        if verified {
                            let revision = uuid::Uuid::new_v4();
                            journal_verified(revision);
                            if let Some(signals) = signals {
                                let _ = publish_verified_journal_marker(&signals, revision);
                            }
                        }
                    });
                    if let Err(reason) = verifying.start_background_verification() {
                        crate::logging::boot_event("native.journal-verification", "unavailable",
                            Some(serde_json::json!({"reason":reason})));
                    }
                }),
                Arc::new(move || cancelling.cancel_background_verification()),
            );
            let owner = supply_seams(&composed, values);
            // L4b: one owner of the Computer Use app rules (FN-7's runtime).
            super::agents_tools_computer::claim_at_boot(values);
            // The wakeup is mounted here: Node's tick route stands down.
            values.extend(composed.runs.sidecar_environment());
            // L3: the journal housekeeping Node stands down from.
            super::agents_upkeep::start(values);
            super::agents_upkeep::start_journal(values, &composed);
            // FN-7 L7a: automation runs are this runtime's runs.
            super::agents_automations::compose(values, &composed);
            // Missions v2 (Projects): its own flag, over this runtime.
            super::missions::compose(values, &composed);
            let _ = COMPOSED.set(composed);
            owner
        }
        None => "node",
    };
    values.insert(OWNER_ENV.into(), owner.into());
    crate::logging::boot_event(
        "native.fn3-runtime",
        if owner == "rust" { "ok" } else { "unavailable" },
        Some(serde_json::json!({ "owner": owner, "missing": missing, "relayed": relayed })),
    );
}

/// Whether this process composed the run runtime (and so owns the journal
/// and the prompt-queue wakeup).
pub fn runtime_composed() -> bool {
    COMPOSED.get().is_some()
}
/// The composed runtime's journal, for FN-7's readers of it.
pub fn composed_journal() -> Option<Arc<codevalanche_agent_runtime::RuntimeStore>> {
    COMPOSED.get().map(|composed| composed.runtime.store.clone())
}
/// Tests: makes `composed` the process's composed runtime, as boot does.
#[cfg(test)]
pub(crate) fn publish_composed_for_test(composed: ComposedRuntime) -> bool {
    COMPOSED.set(composed).is_ok()
}
/// The composed run runtime (its journal and queue owner), for the tools a
/// run calls back into (`agents_tools_peer`).
pub fn composed_runtime() -> Option<Arc<NativeRuntime>> {
    COMPOSED.get().map(|composed| composed.runtime.clone())
}
/// The shell's prompt-queue wake, installed as the wakeup's settle-wake
/// requester only while the native runtime owns the wakeup.
pub fn install_queue_waker(waker: Arc<dyn Fn() + Send + Sync>) -> bool {
    if !runtime_composed() {
        return false;
    }
    codevalanche_agent_runtime::workspace::queue_tick::set_settle_wake_requester(waker);
    true
}
/// The shell reported `studio.interactive`: the runtime's startup
/// reconciliation latch.
pub fn mark_studio_interactive() {
    if let Some(composed) = COMPOSED.get() {
        composed.runtime.mark_studio_interactive();
    }
}

#[path = "agents_companion.rs"]
mod companion;
pub(crate) use companion::ShellCompanion;
#[cfg(test)]
#[path = "agents_tests.rs"]
pub(crate) mod tests;
// The one end-to-end run drives a POSIX fake CLI.
#[cfg(all(test, feature = "native-route-test-hooks"))]
#[path = "agents_pressure_tests.rs"]
mod pressure_tests;
#[cfg(all(test, unix))]
#[path = "agents_e2e_tests.rs"]
mod e2e_tests;
