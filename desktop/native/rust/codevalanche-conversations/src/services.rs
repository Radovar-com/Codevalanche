//! Native composition boundaries. Implementations are supplied by the authority
//! that owns the state; no request can install or impersonate one.
use crate::{archive, goals, http, imports, messages, projection, Context, Result};
use std::sync::{atomic::AtomicBool, Arc};

pub trait ConversationMutation: Send + Sync {
    /// Holds the same admission reservation consulted by agent/queue dispatch.
    fn reserve(
        &self,
        ctx: &Context,
        workspace_id: &str,
        conversation_id: &str,
        actor: &str,
        refuse_held_work: bool,
    ) -> Result<Box<dyn archive::Admission>>;
    fn retire_retained_and_cancel_wakes(
        &self,
        ctx: &Context,
        workspace_id: &str,
        conversation_id: &str,
    ) -> Result<()>;
    /// After a permanent delete erased the conversation: its queued prompts go,
    /// and a project's Coordinator record follows (Maintainer, 13 Nov 2026). Best effort.
    fn conversation_erased(&self, _ctx: &Context, _workspace_id: &str, _conversation_id: &str) {}
}

pub trait NativeServices: Send + Sync {
    fn voice_idle_sweep(&self, _profile: &std::path::Path, _idle_ms: i64) -> Result<&'static str> {
        Err(crate::Error::new(
            503,
            "native_voice_idle_unavailable",
            "Native voice idle services are unavailable.",
        ))
    }
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization>;
    fn authorize(&self, ctx: &Context, action: &str) -> Result<()>;
    fn upload_admission(&self, ctx: &Context) -> Result<Option<http::Response>>;
    fn conversation_history_paging_enabled(&self, ctx: &Context) -> Result<bool>;
    fn projection(&self) -> &dyn projection::ProjectionOwner;
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence;
    fn goal_evidence(&self) -> Option<&dyn goals::GoalEvidence>;
    fn conversation_mutation(&self) -> &dyn ConversationMutation;
    fn import_service(&self, ctx: &Context) -> Result<Arc<imports::ImportService>>;
    fn archive_services(&self) -> archive::http::ArchiveServices<'_>;
    fn voice(
        &self,
        ctx: &Context,
        request: &http::Request<'_>,
        cancelled: &AtomicBool,
    ) -> Result<http::Response>;
}
pub trait UploadAdmissionOwner: Send + Sync {
    fn admit(&self, ctx: &Context) -> Result<Option<http::Response>>;
}

static NATIVE_SERVICES: std::sync::RwLock<Option<Arc<dyn NativeServices>>> =
    std::sync::RwLock::new(None);
/// Called by native composition, never by an HTTP endpoint. Every service is a
/// live authority; an absent installation is an explicit refusal.
pub fn install(services: Arc<dyn NativeServices>) -> Result<()> {
    let mut slot = NATIVE_SERVICES.write().map_err(|_| {
        crate::Error::new(
            503,
            "native_services_unavailable",
            "Native conversation services are unavailable.",
        )
    })?;
    if slot.is_some() {
        return Err(crate::Error::new(
            409,
            "native_services_already_installed",
            "Native conversation services are already installed.",
        ));
    }
    *slot = Some(services);
    Ok(())
}
pub fn installed() -> Result<Arc<dyn NativeServices>> {
    NATIVE_SERVICES
        .read()
        .map_err(|_| {
            crate::Error::new(
                503,
                "native_services_unavailable",
                "Native conversation services are unavailable.",
            )
        })?
        .clone()
        .ok_or_else(|| {
            crate::Error::new(
                503,
                "native_services_unbound",
                "Native conversation owners are not connected.",
            )
        })
}
