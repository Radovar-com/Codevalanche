//! Profile-local domain composition. Shared runtime authorities bind through
//! the native service registry; missing authorities refuse their own operations.
use codevalanche_conversations::{
    self as domain, archive,
    host::{HistoryPagingOwner, HostConfig, NativeHost, OwnerBindings},
    imports::SourceRoots,
    messages,
    services::{ConversationMutation, NativeServices, UploadAdmissionOwner},
    voice::{self, VoiceAuthorization, VoiceConfig},
    Context, Error, Result,
};
use domain::archive::{Admission, ArchiveEvidence, ArchivePolicy, ArchiveSettings, AutomationRun};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

/// Foreign owners bound by the startup composition, never by HTTP. An absent
/// owner keeps `OtherOwners`' explicit refusal for its operations.
#[derive(Clone, Default)]
pub struct ForeignOwners {
    pub autosync_guard: Option<domain::imports::AutosyncGuard>,
    pub run_evidence: Option<Arc<crate::native_composition::fn4_run_evidence::EvidenceFactory>>,
    pub archive_policy: Option<Arc<dyn ArchivePolicy>>,
    pub cloud: Option<Arc<dyn voice::CloudTargetOwner>>,
    pub project_lifecycle:
        Option<Arc<dyn codevalanche_projects::registry::ProjectLifecycleService + Send + Sync>>,
    pub archive_evidence: Option<Arc<dyn ArchiveEvidence>>,
    pub upload_admission: Option<Arc<dyn UploadAdmissionOwner>>,
    pub history_paging: Option<Arc<dyn HistoryPagingOwner>>,
    pub conversation_mutation: Option<Arc<dyn ConversationMutation>>,
    pub project_automation:
        Option<Arc<dyn codevalanche_projects::registry::ProjectAutomationService + Send + Sync>>,
}
static FOREIGN: std::sync::OnceLock<ForeignOwners> = std::sync::OnceLock::new();
/// Once per process, before the ingress builds the FN-4 row.
pub fn bind_foreign_owners(owners: ForeignOwners) -> std::result::Result<(), &'static str> {
    FOREIGN.set(owners).map_err(|_| "fn4_foreign_owners_already_bound")
}
pub(crate) fn foreign() -> ForeignOwners {
    FOREIGN.get().cloned().unwrap_or_default()
}

/// The owners a standalone host lacks given the bound foreign owners.
pub fn missing_with(bound: &ForeignOwners) -> super::owner_relay::Missing {
    super::owner_relay::Missing {
        upload_admission: bound.upload_admission.is_none(),
        history_paging: bound.history_paging.is_none(),
        message_evidence: bound.run_evidence.is_none(),
        goal_evidence: bound.run_evidence.is_none(),
        conversation_mutation: bound.conversation_mutation.is_none(),
        archive_evidence: bound.archive_evidence.is_none(),
        archive_policy: bound.archive_policy.is_none(),
        project_automation: bound.project_automation.is_none(),
        project_lifecycle: bound.project_lifecycle.is_none(),
        dialogue: true,
    }
}

pub struct Factory {
    profile: PathBuf,
    home: PathBuf,
    environment: BTreeMap<String, String>,
    hosts: Mutex<BTreeMap<(String, String), Arc<NativeHost>>>,
}
impl Factory {
    pub fn sweep_idle(&self, idle_ms: i64) -> Result<Vec<&'static str>> {
        let hosts = self
            .hosts
            .lock()
            .map_err(|_| unavailable("Native profile services are unavailable."))?
            .values()
            .cloned()
            .collect::<Vec<_>>();
        hosts
            .into_iter()
            .map(|host| host.sweep_idle_voice(idle_ms))
            .collect()
    }
    pub fn new(
        profile: PathBuf,
        home: PathBuf,
        values: &std::collections::HashMap<&str, &str>,
    ) -> Self {
        let keys = [
            "APPDATA",
            "CODEVALANCHE_IMPORT_CLAUDE_PROJECTS_DIR",
            "CODEVALANCHE_IMPORT_CODEX_SESSIONS_DIR",
            "CODEX_HOME",
            "CODEVALANCHE_IMPORT_CURSOR_USER_DIR",
            "CODEVALANCHE_IMPORT_MAX_SESSION_FILE_BYTES",
            "CODEVALANCHE_VOICE_ORT_LIBRARY",
            "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH",
            "CODEVALANCHE_VOICE_WHISPER_SERVER",
            "CODEVALANCHE_VOICE_WHISPER_PACKAGE_MANIFEST",
            "CODEVALANCHE_VOICE_MODEL_STORE",
            "CODEVALANCHE_NATURAL_VOICE_STORE",
            "CODEVALANCHE_VOICE_LOCAL_ENDPOINT",
            "CODEVALANCHE_VOICE_LOCAL_MODEL",
            "CODEVALANCHE_VOICE_LOCAL_TOKEN",
            "CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY",
            "COMPUTERNAME",
            "HOSTNAME",
            "SystemRoot",
            "SYSTEMROOT",
            "windir",
        ];
        let environment = keys
            .iter()
            .filter_map(|key| {
                values
                    .get(key)
                    .map(|value| ((*key).to_owned(), (*value).to_owned()))
            })
            .collect();
        Self {
            profile,
            home,
            environment,
            hosts: Mutex::new(BTreeMap::new()),
        }
    }
    /// What `for_actor` binds to `OtherOwners` (or leaves `None`): every
    /// operation that needs one of these relays (`owner_relay`).
    pub fn missing(&self) -> super::owner_relay::Missing {
        let mut missing = missing_with(&foreign());
        // FN-3's evidence, queue holds and run quiescence: absent until the
        // runtime composed (the bound owners would only refuse).
        let composed = crate::native_composition::agents::runtime_composed();
        missing.archive_evidence |= !composed;
        missing.message_evidence |= !composed;
        missing.goal_evidence |= !composed;
        missing.conversation_mutation |= !composed;
        missing.project_lifecycle |= !composed;
        missing
    }
    pub fn for_actor(&self, ctx: &Context) -> Result<Arc<dyn NativeServices>> {
        let key = (
            ctx.projects.tenant_id.clone(),
            ctx.projects.owner_id.clone(),
        );
        let mut hosts = self
            .hosts
            .lock()
            .map_err(|_| unavailable("Native profile services are unavailable."))?;
        if let Some(host) = hosts.get(&key) {
            return Ok(host.clone());
        }
        let scope = Arc::new(LocalDesktopScope {
            tenant: key.0.clone(),
            owner: key.1.clone(),
        });
        let others = Arc::new(OtherOwners);
        let bound = foreign();
        let mut evidence_context = ctx.clone();
        evidence_context.projects.authorization = Some(scope.clone());
        let run_evidence = bound.run_evidence.as_ref().map(|factory| factory(&evidence_context)).transpose()?;
        let config = self.config();
        let host = Arc::new(NativeHost::new(
            config,
            OwnerBindings {
                authorization: scope.clone(),
                workspace_authorization: scope,
                upload_admission: bound.upload_admission.unwrap_or_else(|| others.clone()),
                history_paging: bound.history_paging.unwrap_or_else(|| others.clone()),
                projection: Arc::new(domain::projection_sources::NativeConversationSources::new(
                    None, None,
                )),
                message_evidence: run_evidence.as_ref().map(|owners| owners.0.clone()).unwrap_or_else(|| others.clone()),
                goal_evidence: run_evidence.map(|owners| owners.1),
                conversation_mutation: bound.conversation_mutation.unwrap_or_else(|| others.clone()),
                archive_evidence: bound.archive_evidence.unwrap_or_else(|| others.clone()),
                archive_policy: bound.archive_policy.unwrap_or_else(|| others.clone()),
                project_automation: bound.project_automation.unwrap_or_else(|| others.clone()),
                project_lifecycle: bound.project_lifecycle.unwrap_or(others),
                cloud: bound.cloud,
                dialogue: None,
            },
        )?.with_autosync_guard(bound.autosync_guard.unwrap_or_else(|| Arc::new(|_| Some(false)))));
        hosts.insert(key, host.clone());
        Ok(host)
    }
    fn config(&self) -> HostConfig {
        let value = |key: &str| self.environment.get(key).map(String::as_str);
        let cwd = value("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY")
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| self.profile.clone());
        let absolute = |key: &str| {
            value(key)
                .map(SourceRoots::trim_setting)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .map(|p| if p.is_absolute() { p } else { cwd.join(p) })
        };
        let target = if codevalanche_platform::WINDOWS_ARM64 {
            "aarch64-pc-windows-msvc"
        } else if codevalanche_platform::WINDOWS {
            "x86_64-pc-windows-msvc"
        } else if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
            "aarch64-apple-darwin"
        } else if cfg!(target_os = "macos") {
            "x86_64-apple-darwin"
        } else {
            "x86_64-unknown-linux-gnu"
        };
        let library = if codevalanche_platform::WINDOWS {
            "onnxruntime.dll"
        } else if cfg!(target_os = "macos") {
            "libonnxruntime.1.30.0.dylib"
        } else {
            "libonnxruntime.so.1.30.0"
        };
        let ort = absolute("CODEVALANCHE_VOICE_ORT_LIBRARY").unwrap_or_else(|| {
            let resources = absolute("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
                .unwrap_or_else(|| self.profile.clone());
            let pinned = resources
                .join("runtime/onnxruntime")
                .join(target)
                .join("lib")
                .join(library);
            if pinned.is_file() {
                return pinned;
            }
            bundled_node_onnxruntime(&resources, library).unwrap_or(pinned)
        });
        let mut voice = VoiceConfig::for_profile(self.profile.clone(), ort);
        let legacy = self.profile.join("creator-speech-models");
        if let Some(root) = absolute("CODEVALANCHE_VOICE_MODEL_STORE") {
            voice.model_root = root;
        } else if !voice.model_root.exists() && legacy.exists() {
            voice.model_root = legacy;
        }
        // The voice that came with the installer is the one read (11 Nov 2026);
        // an explicit store, as the test harnesses set, still wins.
        if let Some(resources) = absolute("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH") {
            voice = voice.with_bundled_natural_voice(&resources);
        }
        if let Some(root) = absolute("CODEVALANCHE_NATURAL_VOICE_STORE") {
            voice.natural_root = root.join(voice::catalog::REVISION);
            voice.natural_assets = voice::catalog::assets();
        }
        if let (Some(executable), Some(manifest)) = (
            absolute("CODEVALANCHE_VOICE_WHISPER_SERVER"),
            absolute("CODEVALANCHE_VOICE_WHISPER_PACKAGE_MANIFEST"),
        ) {
            let gpu = executable.parent().unwrap().join("whisper-gpu-vulkan.dll");
            if gpu.is_file() {
                voice.engine_options.gpu_backend = Some(gpu);
            }
            voice.whisper_package = Some(voice::WhisperPackage {
                executable,
                manifest,
            });
        }
        if let Some(endpoint) = value("CODEVALANCHE_VOICE_LOCAL_ENDPOINT")
            .map(SourceRoots::trim_setting)
            .filter(|s| !s.is_empty())
        {
            voice.operator_target = Some(codevalanche_voice::transcription::Target {
                base_url: endpoint.trim_end_matches('/').into(),
                model: value("CODEVALANCHE_VOICE_LOCAL_MODEL")
                    .map(SourceRoots::trim_setting)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("whisper-1")
                    .into(),
                api_key: value("CODEVALANCHE_VOICE_LOCAL_TOKEN")
                    .map(SourceRoots::trim_setting)
                    .filter(|s| !s.is_empty())
                    .map(String::from),
                label: "Local · Whisper".into(),
                timeout_ms: None,
            });
        }
        if let Some(machine) = value("COMPUTERNAME").or_else(|| value("HOSTNAME")) {
            use sha2::{Digest, Sha256};
            voice.engine_options.machine_id =
                format!("{:x}", Sha256::digest(machine.as_bytes()))[..16].into();
        }
        for key in ["SystemRoot", "SYSTEMROOT", "windir"] {
            if let Some(value) = value(key) {
                voice
                    .engine_options
                    .base_environment
                    .insert(key.into(), value.into());
            }
        }
        let root =
            |key: &str, default: PathBuf| SourceRoots::root_override(value(key)).unwrap_or(default);
        let cursor = if codevalanche_platform::WINDOWS {
            PathBuf::from(value("APPDATA").unwrap_or(""))
                .join("Cursor")
                .join("User")
        } else if cfg!(target_os = "macos") {
            self.home.join("Library/Application Support/Cursor/User")
        } else {
            self.home.join(".config/Cursor/User")
        };
        let import_roots = SourceRoots {
            claude: root(
                "CODEVALANCHE_IMPORT_CLAUDE_PROJECTS_DIR",
                self.home.join(".claude").join("projects"),
            ),
            codex: SourceRoots::codex_sessions(
                &self.home,
                &self.profile,
                value("CODEX_HOME").map(Path::new),
                value("CODEVALANCHE_IMPORT_CODEX_SESSIONS_DIR").map(Path::new),
            ),
            cursor_user: root("CODEVALANCHE_IMPORT_CURSOR_USER_DIR", cursor),
            temporary: self.profile.join("import-tmp"),
            working_directory: Some(cwd),
            max_session_file_bytes: SourceRoots::resolve_max_session_file_bytes(value(
                "CODEVALANCHE_IMPORT_MAX_SESSION_FILE_BYTES",
            )),
        };
        HostConfig {
            voice,
            import_roots,
        }
    }
}
/// The installer carries ONNX Runtime 1.30.0 once, beside the Node binding, in
/// the folder the Next build names with a hash. Without it the natural voice
/// and the speech detector cannot load (installed EXE, 31 Oct 2026).
fn bundled_node_onnxruntime(resources: &Path, library: &str) -> Option<PathBuf> {
    let platform = if codevalanche_platform::WINDOWS {
        "win32/x64"
    } else if cfg!(target_os = "macos") {
        "darwin/arm64"
    } else {
        "linux/x64"
    };
    std::fs::read_dir(resources.join("app/.next/standalone/.next/node_modules"))
        .ok()?
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("onnxruntime-node-")
        })
        .map(|entry| {
            entry
                .path()
                .join("bin/napi-v6")
                .join(platform)
                .join(library)
        })
        .find(|library| library.is_file())
}

fn unavailable(message: &str) -> Error {
    Error::new(503, "native_owner_unavailable", message)
}
struct LocalDesktopScope {
    tenant: String,
    owner: String,
}
impl VoiceAuthorization for LocalDesktopScope {
    fn authorize(&self, ctx: &Context, _: &str) -> Result<()> {
        if ctx.projects.tenant_id == self.tenant && ctx.projects.owner_id == self.owner {
            Ok(())
        } else {
            Err(Error::new(
                403,
                "",
                "Current session does not own this native profile scope.",
            ))
        }
    }
}
impl codevalanche_projects::WorkspaceAuthorization for LocalDesktopScope {
    fn authorize(
        &self,
        ctx: &domain::ProjectsContext,
        manifest: &serde_json::Value,
        _: &str,
    ) -> Result<()> {
        if ctx.tenant_id == self.tenant
            && ctx.owner_id == self.owner
            && manifest["tenantId"] == self.tenant
        {
            Ok(())
        } else {
            Err(Error::new(404, "", "Workspace not found."))
        }
    }
}
struct OtherOwners;
impl UploadAdmissionOwner for OtherOwners {
    fn admit(&self, _: &Context) -> Result<Option<domain::http::Response>> {
        Err(unavailable(
            "Native upload security services are unavailable.",
        ))
    }
}
impl HistoryPagingOwner for OtherOwners {
    fn enabled(&self, _: &Context) -> Result<bool> {
        Err(unavailable(
            "The verified native feature feed is unavailable.",
        ))
    }
}
impl messages::RuntimeMessageEvidence for OtherOwners {
    fn run_status(&self, _: &str, _: &str) -> Result<Option<String>> {
        Err(unavailable("Native run evidence is unavailable."))
    }
    fn terminal_settlement(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Option<messages::NativeSettlement>> {
        Err(unavailable("Native run evidence is unavailable."))
    }
}
impl ConversationMutation for OtherOwners {
    fn reserve(
        &self,
        _: &Context,
        _: &str,
        _: &str,
        _: &str,
        _: bool,
    ) -> Result<Box<dyn Admission>> {
        Err(unavailable("Native conversation admission is unavailable."))
    }
    fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, _: &str) -> Result<()> {
        Err(unavailable(
            "Native conversation runtime services are unavailable.",
        ))
    }
}
impl ArchiveEvidence for OtherOwners {
    fn reserve(&self, _: &Context, _: &str, _: &str) -> Result<Box<dyn Admission>> {
        Err(unavailable("Native archive admission is unavailable."))
    }
    fn active_conversation_ids(&self, _: &Context, _: &serde_json::Value) -> Result<Vec<String>> {
        Err(unavailable("Native run evidence is unavailable."))
    }
    fn queued_conversation_ids(
        &self,
        _: &Context,
        _: &serde_json::Value,
        _: &[String],
    ) -> Result<Vec<String>> {
        Err(unavailable("Native prompt queues are unavailable."))
    }
    fn remove_purged_queue(&self, _: &Context, _: &serde_json::Value, _: &str) -> Result<()> {
        Err(unavailable("Native prompt queues are unavailable."))
    }
}
impl ArchivePolicy for OtherOwners {
    fn settings(&self, _: &Context) -> Result<ArchiveSettings> {
        Err(unavailable("Native archive settings are unavailable."))
    }
    fn automation_runs(&self, _: &Context, _: &serde_json::Value) -> Result<Vec<AutomationRun>> {
        Err(unavailable("Native automation evidence is unavailable."))
    }
}
impl codevalanche_projects::registry::ProjectAutomationService for OtherOwners {
    fn prepare_project_deletion(&self, _: &domain::ProjectsContext, _: &[PathBuf]) -> Result<()> {
        Err(unavailable("Native automation retirement is unavailable."))
    }
    fn retire_project_authorities(
        &self,
        _: &domain::ProjectsContext,
        _: &[PathBuf],
    ) -> Result<Vec<String>> {
        Err(unavailable("Native automation retirement is unavailable."))
    }
}
impl codevalanche_projects::registry::ProjectLifecycleService for OtherOwners {
    fn quiesce_project(
        &self,
        _: &domain::ProjectsContext,
        _: &codevalanche_projects::registry::ProjectLifecycleScope,
    ) -> Result<Box<dyn codevalanche_projects::registry::ProjectQuiescence>> {
        Err(unavailable("Native project quiescence is unavailable."))
    }
}
