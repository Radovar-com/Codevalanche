//! Cross-lot owners bound into FN-4 (`audit/FN-4/owner-contracts.md`):
//! FN-7's persisted archive settings and automation run ledger, FN-2's
//! credential snapshot for cloud speech targets, and the project quiescence
//! gate that needs FN-6's preview stop together with FN-3's runtime
//! reservation. Each is built from the shell's existing owner; a missing one
//! stays an explicit refusal.
use codevalanche_ai_connections::secrets::CredentialSnapshot;
use codevalanche_conversations::{
    archive::{ArchivePolicy, ArchiveSettings, AutomationRun},
    host::HistoryPagingOwner,
    voice::{CloudKeys, CloudResolution, CloudTargetOwner},
    Context, Error, Result,
};
use codevalanche_desktop_domain_api::{automations, settings};
use codevalanche_projects::{
    registry::{ProjectLifecycleScope, ProjectLifecycleService, ProjectQuiescence},
    ProjectsContext, ProjectsError, ProjectsResult,
};
use codevalanche_voice::transcription::Target;
use serde_json::Value;
use std::sync::Arc;

fn unavailable(message: &str) -> Error {
    Error::new(503, "native_owner_unavailable", message)
}

/// Node reads the same `settings.archive` section and the newest 120 runs of
/// each project's automation ledger (`codevalancheDesktopAutomationBeatService.ts`).
pub struct Fn7ArchivePolicy {
    pub store: settings::SettingsStore,
}
pub const AUTOMATION_RUN_LIMIT: usize = 120;
impl ArchivePolicy for Fn7ArchivePolicy {
    fn settings(&self, _: &Context) -> Result<ArchiveSettings> {
        let value = self
            .store
            .get_api(&settings::NoRuntimeEvidence)
            .map_err(|_| unavailable("Native archive settings are unavailable."))?;
        let archive = &value["settings"]["archive"];
        if !archive.is_object() {
            return Err(unavailable("Native archive settings are unavailable."));
        }
        Ok(ArchiveSettings {
            auto_archive_inactive_conversations: archive["autoArchiveInactiveConversations"]
                == true,
            archive_after_days: archive["archiveAfterDays"]
                .as_f64()
                .map(|days| days.trunc().clamp(1.0, 3650.0) as u32)
                .unwrap_or(7),
        })
    }
    fn automation_runs(&self, ctx: &Context, manifest: &Value) -> Result<Vec<AutomationRun>> {
        // L7a: Node's ledger is `<metadata root>/.creator/automations/runs.json`
        // (`resolveCodevalancheWorkspaceInternalMetadataPath`), the folder the
        // automation domain's own workspaces name.
        let metadata_root = codevalanche_projects::registry::metadata_root(&ctx.projects, manifest)?.join(".creator");
        let store = automations::WorkspaceStore::open(&automations::Workspace {
            id: manifest["id"].as_str().unwrap_or_default().into(),
            root: manifest["rootDir"].as_str().unwrap_or_default().into(),
            metadata_root,
            time_zone: String::new(),
        })
        .map_err(|_| unavailable("Native automation evidence is unavailable."))?;
        let runs = store
            .lock()
            .and_then(|guard| guard.runs())
            .map_err(|_| unavailable("Native automation evidence is unavailable."))?;
        Ok(runs
            .iter()
            .take(AUTOMATION_RUN_LIMIT)
            .map(|run| {
                let text = |value: &Value| {
                    value
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                };
                AutomationRun {
                    automation_id: text(&run["automationId"]).unwrap_or_default(),
                    conversation_id: text(&run["conversationId"]),
                    kind: text(&run["definition"]["kind"]),
                    waiting_review: run["outcome"] == "waiting_review",
                    pending_diff_approval: text(&run["pendingDiffApprovalId"]).is_some(),
                }
            })
            .collect())
    }
}

/// Where the current credentials come from: FN-2's generation-bound snapshot.
pub trait CredentialSource: Send + Sync {
    fn snapshot(&self) -> CredentialSnapshot;
}
impl CredentialSource for crate::native_route_extensions::ai_connections::NativeAiConnections {
    fn snapshot(&self) -> CredentialSnapshot {
        crate::native_route_extensions::ai_connections::NativeAiConnections::snapshot(self)
    }
}

/// Cloud speech targets resolved from FN-2's snapshot, with Node's routing
/// (`codevalancheVoiceTranscriptionTarget.ts`): Groq with the user's Groq key;
/// OpenAI only while an OpenAI model is selected and with the user's key.
pub struct Fn2CloudTargets {
    pub credentials: Arc<dyn CredentialSource>,
}
const GROQ_KEY: &str = "GROQ_API_KEY";
const OPENAI_KEY: &str = "OPENAI_API_KEY";
impl Fn2CloudTargets {
    fn key(&self, name: &str) -> Result<Option<String>> {
        let snapshot = self.credentials.snapshot();
        if !snapshot.is_current() {
            return Err(unavailable("Native credentials changed; try again."));
        }
        Ok(snapshot
            .context
            .env
            .get(name)
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty()))
    }
}
/// `resolveTextModelProviderId(model) === "openai"`: a qualified `openai:`
/// selection, or a bare GPT/o-series id (never `auto`).
pub fn selects_openai(model: &str) -> bool {
    let lowered = model.trim().to_lowercase();
    if ["auto", "codevalanche-auto"].contains(&lowered.as_str()) {
        return false;
    }
    match lowered.split_once(':') {
        Some((prefix, rest)) => prefix == "openai" && !rest.is_empty(),
        None => ["gpt-", "chatgpt-", "o1", "o3", "o4"]
            .iter()
            .any(|p| lowered.starts_with(p)),
    }
}
fn target(base_url: &str, model: &str, label: &str, key: String) -> Target {
    Target {
        base_url: base_url.into(),
        model: model.into(),
        api_key: Some(key),
        label: label.into(),
        timeout_ms: None,
    }
}
impl CloudTargetOwner for Fn2CloudTargets {
    fn keys(&self, _: &Context) -> Result<CloudKeys> {
        Ok(CloudKeys {
            groq: self.key(GROQ_KEY)?.is_some(),
            openai: self.key(OPENAI_KEY)?.is_some(),
        })
    }
    fn resolve(&self, _: &Context, route: &str, chat_model: &str) -> Result<CloudResolution> {
        Ok(match route {
            "groq" => match self.key(GROQ_KEY)? {
                Some(key) => CloudResolution::Available {
                    target: target(
                        "https://api.groq.com/openai/v1",
                        "whisper-large-v3-turbo",
                        "Groq · whisper-large-v3-turbo",
                        key,
                    ),
                    provider_id: "groq".into(),
                },
                None => CloudResolution::Unavailable {
                    code: "no-groq-key".into(),
                    message: "Add your Groq key in Settings, under Voice, to transcribe through Groq."
                        .into(),
                },
            },
            "openai" if !selects_openai(chat_model) => CloudResolution::Unavailable {
                code: "openai-needs-openai-model".into(),
                message: "OpenAI transcription works only while an OpenAI model is selected."
                    .into(),
            },
            "openai" => match self.key(OPENAI_KEY)? {
                Some(key) => CloudResolution::Available {
                    target: target(
                        "https://api.openai.com/v1",
                        "gpt-4o-transcribe",
                        "OpenAI · gpt-4o-transcribe",
                        key,
                    ),
                    provider_id: "openai".into(),
                },
                None => CloudResolution::Unavailable {
                    code: "no-openai-key".into(),
                    message: "Add your OpenAI API key in Settings to dictate through OpenAI."
                        .into(),
                },
            },
            _ => return Err(unavailable("The native cloud transcription owner is unavailable.")),
        })
    }
}

/// FN-3's half of project quiescence: reserve against new admission, prove no
/// live or nonterminal work, retire retained CLI work and release watchers.
/// Typed seam; no implementation exists until FN-3 is merged.
pub trait RuntimeQuiescence: Send + Sync {
    fn reserve(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>>;
    /// Ends this project's runs no process owns any more, before deletion locks.
    fn settle_stranded_runs(&self, _ctx: &ProjectsContext, _workspace_id: &str, _code_roots: &[std::path::PathBuf]) {}
    /// Bug 10: a deletion asked for stops this project's runs instead of waiting for them.
    fn stop_project_runs(&self, _ctx: &ProjectsContext, _workspace_id: &str) {}
}
/// FN-6's half: stop the project's preview through the live preview owner.
pub trait PreviewStop: Send + Sync {
    fn stop_workspace(&self, ctx: &ProjectsContext, workspace_id: &str) -> ProjectsResult<()>;
}
/// FN-1's deletion gate. Both halves are required: without FN-3 the runtime's
/// occupancy is unknown, and without FN-6 a preview could outlive its project.
pub struct ProjectQuiescenceOwner {
    pub runtime: Option<Arc<dyn RuntimeQuiescence>>,
    pub preview: Option<Arc<dyn PreviewStop>>,
}
impl ProjectLifecycleService for ProjectQuiescenceOwner {
    fn settle_stranded_runs(&self, ctx: &ProjectsContext, workspace_id: &str, code_roots: &[std::path::PathBuf]) {
        if let Some(runtime) = &self.runtime {
            runtime.settle_stranded_runs(ctx, workspace_id, code_roots);
        }
    }
    fn stop_project_runs(&self, ctx: &ProjectsContext, workspace_id: &str) {
        if let Some(runtime) = &self.runtime {
            runtime.stop_project_runs(ctx, workspace_id);
        }
    }
    fn project_deleted(&self, ctx: &ProjectsContext, workspace_id: &str) {
        // On its own thread: the Files guard is still held here.
        super::agents_upkeep::forget_deleted_chats_soon(ctx.clone(), super::fn4_conversation_mutation::FORGET_DELAY);
        // Bug 12: its mission is archived too, so no tick touches it again (also off this thread:
        // a tick holding the engine may be waiting for this project's Files guard).
        if let Some(engine) = super::missions::engine() {
            let id = workspace_id.to_owned();
            let _ = std::thread::Builder::new().name("missions-retire-project".into()).spawn(move || {
                let _ = engine.retire_deleted_project(&id);
            });
        }
    }
    fn quiesce_project(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        let (Some(runtime), Some(preview)) = (&self.runtime, &self.preview) else {
            return Err(ProjectsError::new(
                503,
                "native_owner_unavailable",
                "Native project quiescence is unavailable.",
            ));
        };
        // DRUM-ZI-28n: the slow-answer line splits quiesce_project into the
        // runs' reservation and the preview's stop (which names its own waits).
        let mut laps = codevalanche_projects::answer_steps::Laps::start();
        let reservation = runtime.reserve(ctx, scope)?;
        laps.lap("quiesce_runs");
        preview.stop_workspace(ctx, &scope.workspace_id)?;
        let mut laps = codevalanche_projects::answer_steps::Laps::start();
        reservation.check_current()?;
        laps.lap("quiesce_recheck");
        codevalanche_agent_runtime::workspace::turns::forget_copies(&scope.code_roots, &ctx.profile_dir);
        Ok(reservation)
    }
}

/// FN-2's owner, held for the app's lifetime once a native consumer needs it.
/// `compose_reloader` then finds it, so a saved key reaches this snapshot and
/// the one legacy Node reload together (either failing stays restart_required).
static AI: std::sync::OnceLock<Arc<crate::native_route_extensions::ai_connections::NativeAiConnections>> =
    std::sync::OnceLock::new();
fn refs(
    values: &std::collections::BTreeMap<String, String>,
) -> std::collections::HashMap<&str, &str> {
    values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect()
}
fn flag(values: &std::collections::BTreeMap<String, String>, key: &str) -> bool {
    values.get(key).map(String::as_str) == Some("1")
}
pub fn credentials_at_boot(
    values: &std::collections::BTreeMap<String, String>,
) -> Option<Arc<crate::native_route_extensions::ai_connections::NativeAiConnections>> {
    if let Some(ai) = AI.get() {
        return Some(ai.clone());
    }
    let ai = crate::native_route_extensions::ai_connections::prepare(&refs(values))?;
    Some(AI.get_or_init(|| ai).clone())
}

/// FN-7's archive policy over the settings file the sidecar was told about,
/// resolved by the settings domain's own rule (explicit path first, then the
/// profile's file). `None` without one.
pub fn archive_policy(values: &std::collections::BTreeMap<String, String>) -> Option<Fn7ArchivePolicy> {
    let environment = settings::SettingsEnvironment {
        values: values
            .iter()
            .filter(|(k, _)| {
                ["CODEVALANCHE_DESKTOP_SETTINGS_PATH", "CODEVALANCHE_DESKTOP_USER_DATA_DIR"]
                    .contains(&k.as_str())
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        ..settings::SettingsEnvironment::user_data("")
    };
    environment.settings_path()?;
    Some(Fn7ArchivePolicy { store: settings::SettingsStore::new(environment) })
}

/// FN-4's owners from FN-7 settings/automations, FN-2 credentials and the
/// FN-6 + FN-3 quiescence gate. Only under FN-4's own flag.
pub fn foreign_owners(
    values: &std::collections::BTreeMap<String, String>,
    preview: Option<Arc<dyn PreviewStop>>,
    runtime: Option<Arc<dyn RuntimeQuiescence>>,
) -> crate::native_route_extensions::Fn4ForeignOwners {
    // The settings file the sidecar was told about, resolved by the settings
    // domain's own rule (explicit path first, then the profile's file).
    let archive_policy = archive_policy(values).map(|policy| Arc::new(policy) as Arc<dyn ArchivePolicy>);
    let cloud = credentials_at_boot(values)
        .map(|ai| Arc::new(Fn2CloudTargets { credentials: ai }) as Arc<dyn CloudTargetOwner>);
    crate::native_route_extensions::Fn4ForeignOwners {
        autosync_guard: None,
        run_evidence: Some(Arc::new(super::fn4_run_evidence::for_actor)),
        archive_policy,
        cloud,
        // FN-3's journal, prompt queues and admission lock; refuses until the
        // run runtime composed (the factory also relays until then).
        archive_evidence: Some(Arc::new(super::fn4_archive_evidence::RuntimeArchiveEvidence)
            as Arc<dyn codevalanche_conversations::archive::ArchiveEvidence>),
        // The signed remote kill switch as the sidecar persisted it.
        history_paging: values
            .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .map(std::path::PathBuf::from)
            .filter(|profile| profile.is_absolute())
            .map(|profile| Arc::new(RemotePagingSwitch { profile }) as Arc<dyn HistoryPagingOwner>),
        // The process's shared upload-heavy bucket (Projects drains it too).
        upload_admission: Some(Arc::new(super::upload_heavy::UploadHeavyAdmission {
            capacity: super::upload_heavy::capacity(
                values.get("CODEVALANCHE_RATE_LIMIT_UPLOAD_HEAVY_PER_MINUTE").map(String::as_str),
            ),
        }) as Arc<dyn codevalanche_conversations::services::UploadAdmissionOwner>),
        // FN-3's prompt-queue authority holds a conversation's queue first.
        conversation_mutation: Some(Arc::new(super::fn4_conversation_mutation::RuntimeConversationMutation {
            wake_store: super::agents_owners_quota::user_data(values),
        })
            as Arc<dyn codevalanche_conversations::services::ConversationMutation>),
        // The scheduler store Projects' own deletion retires through.
        project_automation: super::projects::scheduler_retirement(values).map(|owner| {
            Arc::new(owner) as Arc<dyn codevalanche_projects::registry::ProjectAutomationService + Send + Sync>
        }),
        // Both halves or none: a half-bound gate would only ever refuse, and
        // FN-4 relays project deletion to Node while this owner is absent.
        project_lifecycle: match (runtime, preview) {
            (Some(runtime), Some(preview)) => Some(Arc::new(ProjectQuiescenceOwner {
                runtime: Some(runtime),
                preview: Some(preview),
            })
                as Arc<dyn ProjectLifecycleService + Send + Sync>),
            _ => None,
        },
    }
}
/// `isCodevalancheFeatureRemotelyDisabled("conversationHistoryPaging")`: the
/// verified signed feed's last applied statement, which only the sidecar
/// writes (`remote_features`); paging is on unless that feed switched it off.
pub struct RemotePagingSwitch {
    pub profile: std::path::PathBuf,
}
impl HistoryPagingOwner for RemotePagingSwitch {
    fn enabled(&self, _: &Context) -> Result<bool> {
        Ok(!crate::remote_features::is_codevalanche_feature_remotely_disabled(
            &self.profile,
            "conversationHistoryPaging",
        ))
    }
}
fn autosync_guard(
    values: &std::collections::BTreeMap<String, String>,
    jar: &Arc<crate::proxy::cookies::SessionCookieJar>,
) -> codevalanche_conversations::imports::AutosyncGuard {
    use crate::proxy::{cookies::now_ms, http_ingress::session};
    let config = session::SessionConfig::from_values(&refs(values));
    let jar = Arc::downgrade(jar);
    Arc::new(move |ctx| {
        let Some(jar) = jar.upgrade() else { return Some(false) };
        let Some((cookie, generation, false)) = jar.native_snapshot(now_ms()) else { return Some(false) };
        let session::Admission::Admit(actor) = session::admit(&config, &cookie, now_ms()) else {
            return Some(false);
        };
        if actor.source == session::SessionSource::LocalDev {
            let settled = jar.guest_autosync.get()?;
            if !settled()? { return Some(false); }
        }
        Some(config.user_data_dir.as_ref() == Some(&ctx.projects.profile_dir)
            && actor.tenant_id == ctx.projects.tenant_id
            && actor.user_id == ctx.projects.owner_id
            && matches!(jar.native_snapshot(now_ms()), Some((_, current, false)) if current == generation))
    })
}

pub fn compose_at_boot(
    values: &std::collections::BTreeMap<String, String>,
    jar: &Arc<crate::proxy::cookies::SessionCookieJar>,
) {
    if flag(values, crate::native_route_extensions::ai_connections::FLAG) {
        let _ = credentials_at_boot(values);
    }
    if !flag(values, "CODEVALANCHE_NATIVE_ROUTES_FN4") {
        return;
    }
    // FN-3's runtime reservation, bound late: it refuses until the native
    // runtime composes (`agents::compose_at_boot`), as an absent owner did.
    let mut owners = foreign_owners(
        values,
        super::web::preview_stop(),
        Some(super::agents::runtime_quiescence()),
    );
    owners.autosync_guard = Some(autosync_guard(values, jar));
    let outcome = crate::native_route_extensions::bind_fn4_foreign_owners(owners);
    crate::logging::boot_event(
        "native.fn4-owners",
        if outcome.is_ok() { "ok" } else { "unavailable" },
        None,
    );
}

#[cfg(test)]
#[path = "owners_tests.rs"]
mod tests;
