use super::{config::Config, paths};
use codevalanche_agent_runtime::{
    ports::{
        AcquireModel, BoundUsage, LaunchMaterial, MetadataQuery, ModelAdmission, ModelChoice,
        ModelFacts, ModelReservation, NativeAiPort,
    },
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

pub const IDENTITY: &str = "CODEVALANCHE_PLAYLIST_MISSION_CLI_V1";
pub const CONNECTION_ID: &str = "cvconn_00000401-0000-4000-8000-000000000401";
const MODEL_ID: &str = "playlist-missions";
const OFFER_ID: &str = "codex:playlist-missions";
const LABEL: &str = "QA Missions Codex";
const FILE_NAME: &str = "codevalanche-playlist-mission-cli.exe";
const SCENARIO_SCHEMA: &str = "CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1";
const MAX_HELPER_BYTES: u64 = 32 * 1024 * 1024;

/// A rehearsal built for an explicit laboratory keeps its fixtures and profiles in that laboratory.
pub(super) const LAB_PROFILES: Option<&str> = option_env!("CODEVALANCHE_MISSION_LAB_PROFILES");

#[derive(Clone)]
pub(crate) struct MissionAi {
    helper: PathBuf,
    _image_lease: Arc<File>,
    profile: PathBuf,
    root: PathBuf,
    scenario: String,
    scenario_directory: PathBuf,
    system_root: String,
}

fn choice() -> ModelChoice {
    ModelChoice {
        connection_id: CONNECTION_ID.into(),
        driver_id: "codex".into(),
        model_id: MODEL_ID.into(),
        harness_id: "codex".into(),
    }
}

pub(crate) fn matches_choice(requested: &ModelChoice) -> bool {
    *requested == choice()
}

fn image_matches(bytes: &[u8], expected: &str) -> bool {
    expected.len() == 64
        && expected.bytes().all(|byte| byte.is_ascii_hexdigit())
        && bytes
            .windows(IDENTITY.len())
            .any(|slice| slice == IDENTITY.as_bytes())
        && format!("{:x}", Sha256::digest(bytes)).eq_ignore_ascii_case(expected)
}

fn scenario_directory(mode: &Config) -> Result<PathBuf, String> {
    let invalid = || "playlist_mission_scenario_invalid".to_owned();
    let scenario = mode.simulated_scenario().ok_or_else(invalid)?;
    let directory = mode
        .root
        .join("control/missions-cli")
        .join(&mode.run_id)
        .join(scenario);
    let file = directory.join("scenario.json");
    paths::inspect(&file, false)?;
    let mut bytes = Vec::new();
    File::open(&file)
        .map_err(|_| invalid())?
        .take(16 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() > 16 * 1024 {
        return Err(invalid());
    }
    let document: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if document["schema"] != SCENARIO_SCHEMA
        || document["runId"] != mode.run_id
        || document["scenarioId"] != scenario
    {
        return Err(invalid());
    }
    Ok(directory)
}

#[cfg(windows)]
fn system_root() -> Option<String> {
    use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
    let mut buffer = [0; 260];
    // The launcher clears inherited variables. Winsock requires the OS
    // directory, which we obtain without copying the host environment.
    let count =
        unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if count == 0 || count >= buffer.len() {
        return None;
    }
    let directory = String::from_utf16(&buffer[..count]).ok()?;
    Path::new(&directory).is_absolute().then_some(directory)
}

#[cfg(windows)]
fn user_app_data() -> Option<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    use windows_sys::Win32::{
        System::Com::CoTaskMemFree,
        UI::Shell::{FOLDERID_Profile, SHGetKnownFolderPath},
    };
    let mut value = ptr::null_mut();
    let result = unsafe { SHGetKnownFolderPath(&FOLDERID_Profile, 0, ptr::null_mut(), &mut value) };
    if result < 0 || value.is_null() {
        return None;
    }
    let mut len = 0;
    let home = unsafe {
        while *value.add(len) != 0 {
            len += 1;
        }
        let home = OsString::from_wide(std::slice::from_raw_parts(value, len));
        CoTaskMemFree(value.cast());
        home
    };
    dunce::canonicalize(PathBuf::from(home).join("AppData")).ok()
}

impl MissionAi {
    pub(crate) fn load(mode: &Config) -> Result<Self, String> {
        #[cfg(not(windows))]
        {
            let _ = mode;
            Err("playlist_mission_windows_required".into())
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
            let refused = || "playlist_mission_helper_unverified".to_owned();
            let parent = mode
                .root
                .parent()
                .ok_or_else(|| "playlist_mission_profile_invalid".to_owned())?;
            let valid_parent = if let Some(lab) = LAB_PROFILES {
                let expected = Path::new(lab).join(&mode.run_id);
                paths::inspect(&expected, false)?;
                dunce::canonicalize(parent).ok().zip(dunce::canonicalize(expected).ok())
                    .is_some_and(|(candidate, expected)| candidate == expected)
            } else {
                dunce::canonicalize(parent).ok().zip(user_app_data())
                    .is_some_and(|(candidate, app_data)| candidate.starts_with(app_data))
            };
            if !valid_parent {
                return Err("playlist_mission_profile_invalid".into());
            }
            let executable = std::env::current_exe().map_err(|_| refused())?;
            let resources =
                crate::bootstrap::packaged_payload_root(executable.parent().ok_or_else(refused)?);
            let helper = resources.join(FILE_NAME);
            paths::inspect(&helper, false)?;
            let expected =
                option_env!("CODEVALANCHE_PLAYLIST_MISSION_CLI_SHA256").ok_or_else(refused)?;
            // Keep a deny-write/delete handle alive through launch, after checking the embedded
            // build pin. A mutable manifest beside the EXE is not an authority.
            let mut image = OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .open(&helper)
                .map_err(|_| refused())?;
            let mut bytes = Vec::new();
            (&mut image)
                .take(MAX_HELPER_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| refused())?;
            if bytes.len() as u64 > MAX_HELPER_BYTES || !image_matches(&bytes, expected) {
                return Err(refused());
            }
            Ok(Self {
                helper,
                _image_lease: Arc::new(image),
                root: mode.root.clone(),
                profile: mode.profile.clone(),
                scenario: mode.simulated_scenario().ok_or_else(refused)?.to_owned(),
                scenario_directory: scenario_directory(mode)?,
                system_root: system_root().ok_or("playlist_mission_system_root_unavailable")?,
            })
        }
    }

    fn facts(&self, ctx: &AgentContext, requested: &ModelChoice) -> AgentResult<ModelFacts> {
        if !matches_choice(requested) || !same_path(&ctx.projects.profile_dir, &self.profile) {
            return Err(refused());
        }
        Ok(ModelFacts {
            choice: choice(),
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({"id": MODEL_ID, "label": LABEL}),
            connection: json!({"connectionId": CONNECTION_ID, "driverId": "codex", "signedIn": false}),
            credential_generation: IDENTITY.into(),
        })
    }
}

pub(crate) fn models_response(observed_at: &str) -> Value {
    let selection = json!({
        "connectionId": CONNECTION_ID, "driverId": "codex", "modelId": MODEL_ID,
        "harnessId": "codex", "options": {"nativeSourceRef": "playlist-missions"}
    });
    let model = json!({
        "id": OFFER_ID, "label": LABEL, "provider": "codex", "tier": "general",
        "isDefault": true, "providerStatus": "ready", "modelChoice": selection,
        "harnessAvailability": [{"harnessId": "codex", "executable": true, "reason": null}]
    });
    let axis =
        |state| json!({"state": state, "freshness": "current", "reason": "owner_observation"});
    let entry = json!({
        "kind": "native_account", "method": "official_login", "connectionId": CONNECTION_ID,
        "driverId": "codex", "harnessId": "codex", "label": LABEL, "profileId": null,
        "legacyConnectionId": null, "configurationRevision": null,
        "modelReferences": [{"modelId": OFFER_ID, "label": LABEL, "source": "custom",
            "scope": "connection", "choice": selection}],
        "modelSelection": {"kind": "agent_default", "availability": "unqualified",
            "effectiveModelId": null, "reason": "native_default_transport_unqualified"},
        "stateVector": {
            "connectionId": CONNECTION_ID, "providerId": "codex", "configRevision": null,
            "activationId": null, "credentialRef": null, "runtimeRevision": null,
            "mutationState": "idle", "revision": 0, "observedAt": observed_at, "freshness": "current",
            "configuration": axis("saved"), "install": axis("installed"), "auth": axis("not_required"),
            "catalog": axis("user_declared"), "probe": axis("untested"), "policy": axis("allowed"),
            "role": axis("qualified"), "credential": {"saved": axis("missing"), "loaded": axis("not_loaded")}
        }
    });
    json!({
        "source": "live", "degraded": false, "fallbackReason": null, "defaultModelId": OFFER_ID,
        "models": [model], "catalogModels": [model], "selectedModelChoice": selection,
        "configuredConnectionInventory": {"schemaVersion": 1, "generation": IDENTITY,
            "observedAt": observed_at, "sources": {"apiKeys": "current", "accounts": "current", "local": "current"},
            "entries": [entry]}
    })
}

// The simulated Codex account: signed in with ChatGPT, and its usage
// window full until the scenario's `quota-released` marker appears (the
// same marker the fixture CLI reads), so a paused run resumes only after
// the release, exactly as it would after a real reset.
struct FixtureReadiness {
    released: PathBuf,
}
impl FixtureReadiness {
    fn released(&self) -> bool {
        paths::inspect(&self.released, false).is_ok()
            && std::fs::symlink_metadata(&self.released).is_ok_and(|m| m.is_file())
    }
}
impl codevalanche_agent_runtime::runtime::quota_owner::ReadinessFacts for FixtureReadiness {
    fn runtime(&self, provider: &str) -> Option<Value> {
        if provider != "codex" {
            return None;
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        let windows = if self.released() {
            json!([])
        } else {
            json!([{"observedAt": now_ms, "usedPercent": 100}])
        };
        Some(json!({"status": "ready", "authMode": "chatgpt", "message": LABEL,
            "capabilities": null, "rateLimitWindows": windows}))
    }
    fn claude(&self) -> Option<codevalanche_agent_runtime::runtime::quota_owner::ClaudeSignIn> {
        None
    }
    fn authority_epoch(&self) -> Option<String> {
        None
    }
}

pub(crate) fn quota(
    owner: &MissionAi,
) -> Arc<codevalanche_agent_runtime::runtime::quota::QuotaService> {
    use codevalanche_agent_runtime::runtime::{
        quota::QuotaService,
        quota_owner::NativeQuotaOwner,
    };
    Arc::new(QuotaService::new(Arc::new(NativeQuotaOwner {
        user_data: Some(owner.profile.clone()),
        facts: Arc::new(FixtureReadiness { released: owner.scenario_directory.join("quota-released") }),
    })))
}

fn same_path(left: &Path, right: &Path) -> bool {
    dunce::canonicalize(left)
        .ok()
        .zip(dunce::canonicalize(right).ok())
        .is_some_and(|(left, right)| left == right)
}

/// A project folder under the QA profile's `projects`, or a worker's own Git
/// copy the app made for it (`<profile>/worktrees/<project>/<agent>`,
/// `codevalanche_projects::git::owned_worktree_path`): nothing else.
fn contained_workspace(workspace: &Path, profile: &Path) -> Option<PathBuf> {
    paths::inspect(workspace, false).ok()?;
    let canonical = dunce::canonicalize(workspace).ok()?;
    if !canonical.is_dir() {
        return None;
    }
    let under = |leaf: &str, depth: Option<usize>| {
        let root = profile.join(leaf);
        paths::inspect(&root, false).ok()?;
        let root = dunce::canonicalize(root).ok()?;
        let relative = canonical.strip_prefix(&root).ok()?;
        let count = relative.components().count();
        (count > 0 && depth.is_none_or(|depth| count == depth)).then_some(())
    };
    under("projects", None).or_else(|| under("worktrees", Some(2)))?;
    Some(canonical)
}

fn refused() -> AgentError {
    AgentError::new(
        403,
        "playlist_mission_model_refused",
        "The QA mission model is confined to its verified playlist profile.",
    )
}

impl NativeAiPort for MissionAi {
    fn metadata(&self, ctx: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts> {
        self.facts(ctx, &query.choice)
    }

    fn acquire(&self, ctx: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        let facts = self.facts(ctx, &request.choice)?;
        let workspace =
            contained_workspace(&request.workspace, &self.profile).ok_or_else(refused)?;
        Ok(ModelAdmission::Ready(Arc::new(Reservation {
            owner: self.clone(),
            facts,
            workspace,
        })))
    }
}

struct Reservation {
    owner: MissionAi,
    facts: ModelFacts,
    workspace: PathBuf,
}

impl ModelReservation for Reservation {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }

    fn assert_current(&self) -> AgentResult<()> {
        if contained_workspace(&self.workspace, &self.owner.profile).as_ref()
            != Some(&self.workspace)
        {
            return Err(refused());
        }
        Ok(())
    }

    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.assert_current()?;
        if !launch_args_admitted(args) {
            return Err(refused());
        }
        Ok(LaunchMaterial {
            executable: self.owner.helper.clone(),
            args: args.to_vec(),
            cwd: self.workspace.clone(),
            environment: child_environment(
                &self.owner.scenario,
                &self.owner.root,
                &self.owner.scenario_directory,
                &self.owner.system_root,
            ),
        })
    }
}

/// What the native Codex actor may pass to the simulated CLI. Empty is the
/// plan's environment-only query; then the exact stdio protocol, alone or, on
/// Full (every Coordinator worker), followed by exactly the deletion guard's
/// session hook (`codex_delete_guard::launch_args`). No plugin flags, other
/// configuration or shell commands.
fn launch_args_admitted(args: &[String]) -> bool {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        [] | ["app-server", "--stdio"] => true,
        ["app-server", "--stdio", "-c", "features.hooks=true", "-c", hook, "-c", state] => {
            deletion_guard_hook(hook, state)
        }
        _ => false,
    }
}

/// The guard's `hooks.PreToolUse` and `hooks.state` values, exactly as the
/// native actor writes them: the one shell and patch handler running the agent-process
/// helper's `--codex-delete-guard`, trusted by a sha256, nothing else.
fn deletion_guard_hook(hook: &str, state: &str) -> bool {
    codevalanche_agent_runtime::actors::codex_is_session_hook(hook, state)
}

fn child_environment(
    scenario: &str,
    root: &Path,
    directory: &Path,
    system_root: &str,
) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("SystemRoot".into(), system_root.into()),
        ("PLAYLIST_MISSION_SCENARIO".into(), scenario.into()),
        (
            "PLAYLIST_MISSION_ROOT".into(),
            root.to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_DIR".into(),
            directory.to_string_lossy().into_owned(),
        ),
    ])
}

/// T10 (COR-H): a rehearsal probe loses the app's reply to one owner action:
/// the action is applied, then the screen gets an error instead of its answer,
/// as when the response is lost on the way. The probe arms it by putting a
/// plain file `lose-reply-<action>` (for example `lose-reply-task-reopen`) in
/// the scenario's directory; each file loses one reply and is consumed.
pub(crate) fn take_lost_reply(action: &str) -> bool {
    super::MISSION_AI.get().is_some_and(|owner| take_marker(&owner.scenario_directory, action))
}

fn take_marker(directory: &Path, action: &str) -> bool {
    if action.is_empty() || action.len() > 64 || !action.bytes().all(|b| b.is_ascii_lowercase() || b == b'-') {
        return false;
    }
    let marker = directory.join(format!("lose-reply-{action}"));
    paths::inspect(&marker, false).is_ok()
        && std::fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file())
        && std::fs::remove_file(&marker).is_ok()
}

pub(crate) fn tool_allowed(name: &str) -> bool {
    if super::current().is_some_and(|mode| mode.chaos_scenario.is_some()) {
        return false;
    }
    matches!(
        name,
        "missions_start_agents"
            | "missions_message_agent"
            | "missions_list_agents"
            | "missions_read_agent"
            | "missions_stop_agent"
            | "missions_remember"
            | "missions_close_agents"
            | "missions_reopen_agent"
            | "missions_rename_agent"
            | "missions_finish"
            // COR-H: the simulated Coordinator verifies (read check) and corrects.
            | "missions_verify_agent"
            | "missions_correct"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_requires_the_exact_pinned_image_and_identity_marker() {
        let bytes = [b"MZ".as_slice(), IDENTITY.as_bytes()].concat();
        let hash = format!("{:x}", Sha256::digest(&bytes));
        assert!(image_matches(&bytes, &hash));
        assert!(!image_matches(&bytes, &"0".repeat(64)));
        assert!(!image_matches(
            b"MZ",
            &format!("{:x}", Sha256::digest(b"MZ"))
        ));
    }

    #[test]
    fn the_child_receives_only_system_root_and_fixture_identity() {
        let root = Path::new(r"C:\QA\creator-desktop-test-3");
        let directory = root.join("control/missions-cli/run/T401");
        assert_eq!(
            child_environment("T401", root, &directory, r"C:\Windows"),
            BTreeMap::from([
                ("SystemRoot".into(), r"C:\Windows".into()),
                ("PLAYLIST_MISSION_SCENARIO".into(), "T401".into()),
                (
                    "PLAYLIST_MISSION_ROOT".into(),
                    root.to_string_lossy().into_owned()
                ),
                (
                    "CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_DIR".into(),
                    directory.to_string_lossy().into_owned()
                ),
            ])
        );
        assert!(tool_allowed("missions_start_agents"));
        assert!(!tool_allowed("codevalanche_browser_open"));
    }

    #[test]
    fn offered_model_matches_the_only_native_reservation() {
        let result = models_response("2026-11-07T00:00:00Z");
        let option = &result["models"][0];
        assert_eq!(option["id"], OFFER_ID);
        assert!(choice().matches(&option["modelChoice"]));
        assert_eq!(
            result["configuredConnectionInventory"]["entries"][0]["modelReferences"][0]["choice"],
            option["modelChoice"]
        );
        assert_eq!(
            result["configuredConnectionInventory"]["entries"][0]["stateVector"]["auth"]["state"],
            "not_required"
        );
        let mut foreign = choice();
        foreign.connection_id = "personal".into();
        assert!(!matches_choice(&foreign));
    }

    fn guard_args(workspace: &Path) -> Vec<String> {
        let helper = workspace.join("codevalanche-agent-process.exe");
        std::fs::write(&helper, b"MZ").unwrap();
        codevalanche_agent_runtime::actors::codex_session_hook_args(&helper, &workspace.display().to_string()).unwrap()
    }

    /// Execuție 36 (COR-H): every simulated worker of 1.1.78.4/.5 failed in
    /// 1.8 s with playlist_mission_model_refused. Workers run on Full, and a
    /// Full Codex launch carries the deletion guard's session hook after
    /// `app-server --stdio` (5a8540efd6); only the bare protocol was admitted.
    #[test]
    fn a_full_mode_launch_with_the_deletion_guard_hook_is_admitted() {
        let fixture = tempfile::tempdir().unwrap();
        let protocol = ["app-server".to_owned(), "--stdio".to_owned()];
        let full: Vec<String> = protocol.iter().cloned().chain(guard_args(fixture.path())).collect();
        assert!(launch_args_admitted(&[]));
        assert!(launch_args_admitted(&protocol));
        assert!(launch_args_admitted(&full), "{full:?}");
        // Without the refusal on a failed hook it is not the guard's own.
        let mut open = full.clone();
        open[5] = open[5].replace(",onFailure=\"block\"", "");
        assert_ne!(open, full);
        assert!(!launch_args_admitted(&open), "{open:?}");
    }

    #[test]
    fn anything_beside_the_protocol_and_the_guard_hook_stays_refused() {
        let fixture = tempfile::tempdir().unwrap();
        let protocol = ["app-server".to_owned(), "--stdio".to_owned()];
        let guard = guard_args(fixture.path());
        let with = |extra: &[&str]| protocol.iter().cloned().chain(extra.iter().map(|s| (*s).to_owned())).collect::<Vec<_>>();
        let refused: Vec<Vec<String>> = vec![
            vec!["--help".into()],
            vec!["exec".into(), "--stdio".into()],
            with(&["-c", "plugins.x.enabled=false"]),
            with(&["-c", "features.hooks=true"]),
            // The guard's hook, but another command or more flags after it.
            protocol.iter().cloned().chain(guard.iter().cloned()).chain(["-c".to_owned(), "sandbox_mode=\"danger-full-access\"".to_owned()]).collect(),
            protocol.iter().cloned().chain(guard.iter().enumerate().map(|(i, a)| if i == 3 { a.replace("--codex-delete-guard", "--other") } else { a.clone() })).collect(),
            protocol.iter().cloned().chain(guard.iter().enumerate().map(|(i, a)| if i == 3 { a.replace("^(Bash|apply_patch)$", ".*") } else { a.clone() })).collect(),
            protocol.iter().cloned().chain(guard.iter().enumerate().map(|(i, a)| if i == 5 { a.replace("trusted_hash", "other") } else { a.clone() })).collect(),
            // Another time limit, another handler or other text after the guard's own.
            protocol.iter().cloned().chain(guard.iter().enumerate().map(|(i, a)| if i == 3 { a.replace("timeout=600", "timeout=5") } else { a.clone() })).collect(),
            protocol.iter().cloned().chain(guard.iter().enumerate().map(|(i, a)| if i == 3 { a.replace("}]}]", "},{type=\"command\",command=\"x\"}]}]") } else { a.clone() })).collect(),
            protocol.iter().cloned().chain(guard.iter().enumerate().map(|(i, a)| if i == 5 { format!("{a},x=1") } else { a.clone() })).collect(),
            guard.clone(),
        ];
        for args in refused {
            assert!(!launch_args_admitted(&args), "{args:?}");
        }
    }

    #[test]
    fn workspace_must_be_a_directory_inside_the_current_qa_project_root() {
        let fixture = tempfile::tempdir().unwrap();
        let profile = fixture.path().join("profile");
        let project = profile.join("projects/one");
        let foreign = fixture.path().join("other");
        for dir in [&project, &foreign] {
            std::fs::create_dir_all(dir).unwrap();
        }
        assert!(contained_workspace(&project, &profile).is_some());
        assert!(contained_workspace(&foreign, &profile).is_none());
        assert!(contained_workspace(&profile.join("projects"), &profile).is_none());
    }

    #[test]
    fn each_lost_reply_marker_loses_exactly_one_answer() {
        let fixture = tempfile::tempdir().unwrap();
        assert!(!take_marker(fixture.path(), "task-reopen"));
        std::fs::write(fixture.path().join("lose-reply-task-reopen"), "").unwrap();
        assert!(!take_marker(fixture.path(), "task-stop"));
        assert!(!take_marker(fixture.path(), "../lose-reply-task-reopen"));
        assert!(take_marker(fixture.path(), "task-reopen"));
        assert!(!take_marker(fixture.path(), "task-reopen"));
        std::fs::create_dir(fixture.path().join("lose-reply-task-stop")).unwrap();
        assert!(!take_marker(fixture.path(), "task-stop"));
    }

    /// T11 (COR-H): in a Git project each worker works in its own copy, which
    /// the app makes under the profile's `worktrees`; only that exact depth.
    #[test]
    fn a_worker_copy_the_app_made_in_the_profile_is_a_workspace_too() {
        let fixture = tempfile::tempdir().unwrap();
        let profile = fixture.path().join("profile");
        let copy = profile.join("worktrees/0123456789ab/ba9876543210");
        std::fs::create_dir_all(copy.join("nested")).unwrap();
        std::fs::create_dir_all(profile.join("projects")).unwrap();
        assert!(contained_workspace(&copy, &profile).is_some());
        for refused in [profile.join("worktrees"), profile.join("worktrees/0123456789ab"), copy.join("nested"), profile.clone()] {
            assert!(contained_workspace(&refused, &profile).is_none(), "{refused:?}");
        }
    }

    #[test]
    fn the_simulated_codex_window_stays_full_until_the_scenario_releases_it() {
        use codevalanche_agent_runtime::runtime::quota_owner::ReadinessFacts;
        let fixture = tempfile::tempdir().unwrap();
        let facts = FixtureReadiness { released: fixture.path().join("quota-released") };
        let held = facts.runtime("codex").unwrap();
        assert_eq!((held["status"].as_str(), held["authMode"].as_str()), (Some("ready"), Some("chatgpt")));
        assert_eq!(held["rateLimitWindows"][0]["usedPercent"], 100);
        assert!(facts.runtime("anthropic-cli").is_none());
        std::fs::write(fixture.path().join("quota-released"), "released
").unwrap();
        assert_eq!(facts.runtime("codex").unwrap()["rateLimitWindows"], json!([]));
    }
}
