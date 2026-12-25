//! Native composition of the existing domain services. Runtime, entitlement,
//! feature-feed and scheduler authorities are supplied by their owners.
use crate::{
    archive, dispatch, goals,
    http::{Request, Response},
    imports::{ImportService, SourceRoots},
    messages, projection,
    services::{ConversationMutation, NativeServices},
    voice::{self, VoiceAuthorization, VoiceConfig, VoiceHost},
    Context, Error, Result,
};
use codevalanche_projects::{
    registry::{ProjectAutomationService, ProjectLifecycleService},
    WorkspaceAuthorization,
};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

pub trait HistoryPagingOwner: Send + Sync {
    fn enabled(&self, ctx: &Context) -> Result<bool>;
}
pub struct OwnerBindings {
    pub authorization: Arc<dyn VoiceAuthorization>,
    pub upload_admission: Arc<dyn crate::services::UploadAdmissionOwner>,
    pub workspace_authorization: Arc<dyn WorkspaceAuthorization>,
    pub history_paging: Arc<dyn HistoryPagingOwner>,
    pub projection: Arc<dyn projection::ProjectionOwner>,
    pub message_evidence: Arc<dyn messages::RuntimeMessageEvidence>,
    pub goal_evidence: Option<Arc<dyn goals::GoalEvidence>>,
    pub conversation_mutation: Arc<dyn ConversationMutation>,
    pub archive_evidence: Arc<dyn archive::ArchiveEvidence>,
    pub archive_policy: Arc<dyn archive::ArchivePolicy>,
    pub project_automation: Arc<dyn ProjectAutomationService + Send + Sync>,
    pub project_lifecycle: Arc<dyn ProjectLifecycleService + Send + Sync>,
    pub cloud: Option<Arc<dyn voice::CloudTargetOwner>>,
    pub dialogue: Option<Arc<dyn voice::DialogueOwner>>,
}
pub struct HostConfig {
    pub voice: VoiceConfig,
    pub import_roots: SourceRoots,
}
pub struct NativeHost {
    config: HostConfig,
    owners: OwnerBindings,
    voice: VoiceHost,
    imports: Mutex<BTreeMap<(String, String), Arc<ImportService>>>,
    autosync_guard: crate::imports::AutosyncGuard,
    stopped: Arc<AtomicBool>,
}
impl NativeHost {
    pub fn new(config: HostConfig, owners: OwnerBindings) -> Result<Self> {
        if config
            .import_roots
            .working_directory
            .as_ref()
            .is_some_and(|cwd| !cwd.is_absolute())
            || (config.import_roots.working_directory.is_none()
                && ![
                    &config.import_roots.claude,
                    &config.import_roots.codex,
                    &config.import_roots.cursor_user,
                    &config.import_roots.temporary,
                ]
                .iter()
                .all(|p| p.is_absolute()))
        {
            return Err(Error::new(
                500,
                "native_import_roots_invalid",
                "Native import source paths must be absolute.",
            ));
        }
        let voice = VoiceHost::new(config.voice.clone())?;
        let authorization = owners.authorization.clone();
        Ok(Self {
            config,
            owners,
            voice,
            imports: Mutex::new(BTreeMap::new()),
            autosync_guard: Arc::new(move |ctx| {
                Some(authorization.authorize(ctx, "desktop.settings_read").is_ok())
            }),
            stopped: Arc::new(AtomicBool::new(false)),
        })
    }
    /// The shell also owns the current partition. Never replace the host check.
    pub fn with_autosync_guard(mut self, current: crate::imports::AutosyncGuard) -> Self {
        let authorized = self.autosync_guard.clone();
        self.autosync_guard = Arc::new(move |ctx| if authorized(ctx)? { current(ctx) } else { Some(false) });
        self
    }
    fn profile(&self, ctx: &Context) -> Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(Error::new(
                503,
                "native_host_stopped",
                "Native conversation services have stopped.",
            ));
        }
        if ctx.projects.profile_dir != self.config.voice.profile_root {
            return Err(Error::new(
                503,
                "native_profile_mismatch",
                "Native conversation services belong to a different profile.",
            ));
        }
        Ok(())
    }
    pub fn handle(
        &self,
        ctx: &Context,
        request: &Request<'_>,
        cancelled: &AtomicBool,
    ) -> Result<Response> {
        self.profile(ctx)?;
        let mut admitted = ctx.clone();
        admitted.projects.authorization = Some(self.workspace_authorization());
        dispatch::handle(&admitted, request, self, cancelled)
    }
    /// The profile/session owner calls this after admitting the actor at boot.
    /// The same Studio-interactivity signal used by desktop readiness is passed in.
    pub fn schedule_at_boot(&self, ctx: &Context, interactive: Arc<AtomicBool>) -> Result<bool> {
        NativeServices::authorize(self, ctx, "desktop.settings_read")?;
        Ok(self.import_service(ctx)?.schedule_at_boot(interactive))
    }
    pub fn resident_voice_sessions(&self) -> usize {
        self.voice.resident_sessions()
    }
    pub fn sweep_idle_voice(&self, idle_ms: i64) -> Result<&'static str> {
        self.voice.sweep_idle();
        self.voice
            .stop_engine_if_idle(idle_ms, (self.config.voice.clock)())
    }
    pub fn shutdown(&self) -> Result<()> {
        self.stopped.store(true, Ordering::Release);
        for service in self
            .imports
            .lock()
            .map_err(|_| {
                Error::new(
                    503,
                    "native_import_unavailable",
                    "Native import services are unavailable.",
                )
            })?
            .values()
        {
            service.runtime().stop();
        }
        self.voice.dispose()
    }
}
impl NativeServices for NativeHost {
    fn voice_idle_sweep(&self, profile: &std::path::Path, idle_ms: i64) -> Result<&'static str> {
        if profile != self.config.voice.profile_root {
            return Err(Error::new(
                503,
                "native_profile_mismatch",
                "Native voice services belong to a different profile.",
            ));
        }
        self.sweep_idle_voice(idle_ms)
    }
    fn workspace_authorization(&self) -> Arc<dyn WorkspaceAuthorization> {
        self.owners.workspace_authorization.clone()
    }
    fn authorize(&self, ctx: &Context, action: &str) -> Result<()> {
        self.profile(ctx)?;
        self.owners.authorization.authorize(ctx, action)
    }
    fn upload_admission(&self, ctx: &Context) -> Result<Option<Response>> {
        self.profile(ctx)?;
        self.owners.upload_admission.admit(ctx)
    }
    fn conversation_history_paging_enabled(&self, ctx: &Context) -> Result<bool> {
        self.profile(ctx)?;
        self.owners.history_paging.enabled(ctx)
    }
    fn projection(&self) -> &dyn projection::ProjectionOwner {
        self.owners.projection.as_ref()
    }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence {
        self.owners.message_evidence.as_ref()
    }
    fn goal_evidence(&self) -> Option<&dyn goals::GoalEvidence> {
        self.owners.goal_evidence.as_deref()
    }
    fn conversation_mutation(&self) -> &dyn ConversationMutation {
        self.owners.conversation_mutation.as_ref()
    }
    fn import_service(&self, ctx: &Context) -> Result<Arc<ImportService>> {
        self.profile(ctx)?;
        let key = (
            ctx.projects.tenant_id.clone(),
            ctx.projects.owner_id.clone(),
        );
        let mut services = self.imports.lock().map_err(|_| {
            Error::new(
                503,
                "native_import_unavailable",
                "Native import services are unavailable.",
            )
        })?;
        Ok(services
            .entry(key)
            .or_insert_with(|| {
                let mut admitted = ctx.clone();
                admitted.projects.authorization = Some(self.workspace_authorization());
                let mut service = ImportService::new_live(admitted, self.config.import_roots.clone())
                    .with_stop_flag(self.stopped.clone());
                service.autosync_guard = Some(self.autosync_guard.clone());
                Arc::new(service)
            })
            .clone())
    }
    fn archive_services(&self) -> archive::http::ArchiveServices<'_> {
        archive::http::ArchiveServices {
            evidence: self.owners.archive_evidence.as_ref(),
            policy: self.owners.archive_policy.as_ref(),
            automation: self.owners.project_automation.as_ref(),
            lifecycle: self.owners.project_lifecycle.as_ref(),
        }
    }
    fn voice(
        &self,
        ctx: &Context,
        request: &Request<'_>,
        cancelled: &AtomicBool,
    ) -> Result<Response> {
        self.profile(ctx)?;
        self.voice.handle(
            ctx,
            request,
            cancelled,
            &voice::VoiceOwners {
                authorization: self,
                cloud: self.owners.cloud.as_deref(),
                dialogue: self.owners.dialogue.as_deref(),
            },
        )
    }
}
impl VoiceAuthorization for NativeHost {
    fn authorize(&self, ctx: &Context, action: &str) -> Result<()> {
        NativeServices::authorize(self, ctx, action)
    }
}
impl Drop for NativeHost {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}
