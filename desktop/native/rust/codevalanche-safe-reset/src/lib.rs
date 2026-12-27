use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

mod answer;
mod confirmed;
mod confirmed_removal;
mod file_identity;
mod next_start;
mod pending;
mod protection;
mod removal;
pub use answer::{AppliedEnvelope, PreviewEnvelope, RefusedEnvelope};
use answer::{PROJECT_NOT_SELECTED, PROJECT_ROOT_PRESERVED, PROTECTED_COMMSUITE_PATH, WINDOW_STORAGE_PRESERVED};
pub use confirmed::ShownFolder;
pub use file_identity::capture_path_identity;
use file_identity::{identities_equal, is_reparse_or_symlink, platform_identity};
use next_start::AT_NEXT_START;
pub use pending::{
    delete_taken_away, finish_at_start, window_reset_id, window_reset_kept, FinishedReset,
};
pub use protection::SAFE_RESET_PROTECTION_FILE;
use protection::{
    has_orphaned_registry, persist_reset_protection, read_reset_protection, ResetProtection,
};

const STATE_TARGETS: &[(&str, TargetCategory)] = &[
    ("settings.json", TargetCategory::Settings),
    ("auth", TargetCategory::Connections),
    ("providers", TargetCategory::Connections),
    ("provider-profiles-state", TargetCategory::Connections),
    ("provider-profiles-active.json", TargetCategory::Connections),
    ("external-agent.json", TargetCategory::Connections),
    ("bridge-tls", TargetCategory::Connections),
    ("mobile-bridge", TargetCategory::Connections),
    ("codex-threads.json", TargetCategory::ConversationState),
    ("claude-threads.json", TargetCategory::ConversationState),
    ("pty-transcripts", TargetCategory::ConversationState),
    ("automation-delivery", TargetCategory::ConversationState),
    ("activity-notifications.json", TargetCategory::Settings),
    ("usage.json", TargetCategory::Cache),
    ("local-ai", TargetCategory::Settings),
    ("codevalanche-engine", TargetCategory::Cache),
    ("chromium-cache", TargetCategory::Cache),
    ("Cache", TargetCategory::Cache),
    ("Code Cache", TargetCategory::Cache),
    ("GPUCache", TargetCategory::Cache),
    ("DawnCache", TargetCategory::Cache),
    ("DawnGraphiteCache", TargetCategory::Cache),
    ("DawnWebGPUCache", TargetCategory::Cache),
    ("blob_storage", TargetCategory::Cache),
    ("Service Worker", TargetCategory::Cache),
    ("Session Storage", TargetCategory::Cache),
    ("Local Storage", TargetCategory::Cache),
    ("IndexedDB", TargetCategory::Cache),
    ("Cookies", TargetCategory::Cache),
    ("Network", TargetCategory::Cache),
    ("Preferences", TargetCategory::Settings),
    ("Secure Preferences", TargetCategory::Settings),
    ("SharedStorage", TargetCategory::Cache),
    ("WebStorage", TargetCategory::Cache),
    (removal::JOURNAL, TargetCategory::ConversationState),
    (removal::REMOVING, TargetCategory::ConversationState),
    ("audit-chain", TargetCategory::ConversationState),
];

/// An account's open projects and screens, in its part of the project store.
const SCREEN_STATE: &[&str] = &[
    ".creator-private/studio-ui-state.json",
    "studio-ui-state.json",
];
/// The windows' own storage. Saved recipes and dictation words exist only
/// there, with the sign-ins of the app's browser: it stays, and the plan says so.
/// The Studio clears the rest of its part at the next start (`window_reset_id`).
const WINDOW_STORAGE: &str = "webview2";
/// The report's reason for what the next start deletes.
pub const REMOVED_AT_NEXT_START: &str = "removed_at_next_start";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetRequest {
    pub state_root: PathBuf,
    pub workspace_storage_root: PathBuf,
    #[serde(default)]
    pub selected_project_paths: Vec<PathBuf>,
    #[serde(default)]
    pub allowed_external_roots: Vec<PathBuf>,
    #[serde(default)]
    pub legacy_settings_path: Option<PathBuf>,
    #[serde(default)]
    pub legacy_settings_allowed_root: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetCategory {
    Settings,
    Connections,
    Cache,
    ConversationState,
    ProjectMetadata,
    SelectedProject,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathIdentity {
    pub schema_version: u8,
    pub real_path: PathBuf,
    pub device: String,
    pub inode: String,
    pub birthtime_ms: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetTarget {
    pub path: PathBuf,
    pub category: TargetCategory,
    pub kind: String,
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    /// Directory targets only: how many files the preview found in the tree.
    /// It tells the person what the deletion covers. It is not part of the plan
    /// id (see `hash_plan`): the plan binds identities, as it always has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_count: Option<TargetFileCount>,
    #[serde(skip)]
    at_next_start: bool,
}

/// Where a directory target's file count stops and says "more than" instead.
///
/// The count rides on the walk `inspect_tree` already makes over every file of
/// the target, so counting adds no filesystem work; the cap bounds the number
/// the confirmation shows, and the shell's host timeout (30 s) bounds the whole
/// preview, as before.
pub const TARGET_FILE_COUNT_CAP: u64 = 100_000;

/// The files in a directory target, counted on the walk that refuses any
/// symlink, junction or other reparse point anywhere in the tree. A tree with
/// one is refused whole, so a counted target holds exactly the files
/// `remove_dir_all` would delete, and none of them is reached through a link.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetFileCount {
    /// Regular files found, never more than `TARGET_FILE_COUNT_CAP`.
    pub files: u64,
    /// True when the tree holds more than `TARGET_FILE_COUNT_CAP` files.
    pub more_than_cap: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetPathReport {
    pub path: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<TargetCategory>,
    pub reason: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetPlan {
    #[serde(skip)]
    protection: ResetProtection,
    pub schema_version: u8,
    pub plan_id: String,
    pub targets: Vec<ResetTarget>,
    pub preserved: Vec<ResetPathReport>,
    pub refused: Vec<ResetPathReport>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetReport {
    pub schema_version: u8,
    pub plan_id: String,
    pub completed: bool,
    pub removed: Vec<ResetPathReport>,
    pub preserved: Vec<ResetPathReport>,
    pub refused: Vec<ResetPathReport>,
}

#[derive(Debug)]
pub struct ResetError {
    code: &'static str,
    detail: String,
}

impl ResetError {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }
}

impl std::fmt::Display for ResetError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for ResetError {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceManifest {
    id: String,
    root_dir: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePointer {
    schema_version: u8,
    root_dir: PathBuf,
    root_identity: PathIdentity,
}

#[derive(Debug)]
struct RegisteredProject {
    id: String,
    registry_root: PathBuf,
    project_root: PathBuf,
    evidence_hash: String,
    valid_external_identity: bool,
}

pub fn preview_reset(request: &ResetRequest) -> Result<ResetPlan, ResetError> {
    let state_root = validate_physical_root(&request.state_root, "invalid_state_root")?;
    let workspace_storage_root = validate_physical_root(
        &request.workspace_storage_root,
        "invalid_workspace_storage_root",
    )?;
    if !is_within(&state_root, &workspace_storage_root) {
        return Err(ResetError::new(
            "workspace_storage_outside_state_root",
            "workspace storage must be contained by Codevalanche's state root",
        ));
    }

    for root in &request.allowed_external_roots {
        validate_physical_root(root, "invalid_allowed_external_root")?;
    }
    let mut refused = Vec::new();
    let projects = discover_registered_projects(&workspace_storage_root, &mut refused)?;
    let loaded_protection = read_reset_protection(&state_root)?;
    if loaded_protection.is_none() && has_orphaned_registry(&workspace_storage_root, &projects)? {
        return Err(ResetError::new("reset_protection_history_unavailable", "Registry evidence was removed by an older reset; refusing deletion without durable protection history."));
    }
    let mut protection = loaded_protection.clone().unwrap_or_default();
    let protection_binding = serde_json::to_string(&loaded_protection).map_err(|_| {
        ResetError::new(
            "reset_protection_invalid",
            "Cannot bind protection history.",
        )
    })?;
    let mut targets = Vec::new();
    let mut preserved = Vec::new();

    let now = STATE_TARGETS.iter().map(|target| (target, false));
    for ((name, category), at_next_start) in
        now.chain(AT_NEXT_START.iter().map(|target| (target, true)))
    {
        let candidate = state_root.join(name);
        if !candidate.exists() {
            continue;
        }
        // A registered project can be located anywhere, even inside a directory
        // normally owned by the app. Reset must not delete it through an ancestor.
        let target_id = format!("state:{name}");
        if protection.protected_target_ids.contains(&target_id)
            || projects.iter().any(|project| {
                is_within(&candidate, &project.project_root)
                    || is_within(&project.project_root, &candidate)
            })
        {
            if *category == TargetCategory::Connections {
                return Err(ResetError::new("reset_protection_credentials_overlap", "A credential target overlaps protected project data; refusing reset without deleting anything."));
            }
            protection.protected_target_ids.insert(target_id);
            preserved.push(path_report(
                candidate,
                Some(*category),
                PROJECT_ROOT_PRESERVED,
            ));
            continue;
        }
        let target = if at_next_start {
            make_later_target(&candidate, *category)
        } else {
            make_target(&candidate, *category, None, None)
        };
        match target {
            Ok(target) => targets.push(target),
            Err(error) => refused.push(path_report(candidate, Some(*category), error.code())),
        }
    }
    for screen in screen_states(&workspace_storage_root)? {
        match make_later_target(&screen, TargetCategory::Settings) {
            Ok(target) => targets.push(target),
            Err(error) => refused.push(path_report(
                screen,
                Some(TargetCategory::Settings),
                error.code(),
            )),
        }
    }
    match (
        request.legacy_settings_path.as_ref(),
        request.legacy_settings_allowed_root.as_ref(),
    ) {
        (Some(legacy_path), Some(allowed_root)) => {
            let legacy_path = absolute_lexical(legacy_path, "invalid_legacy_settings_path")?;
            let allowed_root =
                validate_physical_root(allowed_root, "invalid_legacy_settings_allowed_root")?;
            let has_exact_name = legacy_path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("settings.json"));
            let has_exact_parent = legacy_path
                .parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("CodevalancheDesktop"));
            if !has_exact_name || !has_exact_parent || !is_within(&allowed_root, &legacy_path) {
                refused.push(path_report(
                    legacy_path,
                    Some(TargetCategory::Settings),
                    "legacy_settings_authority_mismatch",
                ));
            } else if legacy_path.exists()
                && (protection.protected_target_ids.contains("legacy:settings")
                    || projects
                        .iter()
                        .any(|project| is_within(&legacy_path, &project.project_root)))
            {
                protection
                    .protected_target_ids
                    .insert("legacy:settings".to_owned());
                preserved.push(path_report(
                    legacy_path,
                    Some(TargetCategory::Settings),
                    PROJECT_ROOT_PRESERVED,
                ));
            } else if legacy_path.exists() {
                match make_target(&legacy_path, TargetCategory::Settings, None, None) {
                    Ok(target) => targets.push(target),
                    Err(error) => refused.push(path_report(
                        legacy_path,
                        Some(TargetCategory::Settings),
                        error.code(),
                    )),
                }
            }
        }
        (None, None) => {}
        (Some(path), None) => refused.push(path_report(
            path.clone(),
            Some(TargetCategory::Settings),
            "legacy_settings_authority_missing",
        )),
        (None, Some(root)) => refused.push(path_report(
            root.clone(),
            Some(TargetCategory::Settings),
            "legacy_settings_path_missing",
        )),
    }

    // Legacy selectedProjectPaths is deliberately ignored. Reset owns registry
    // metadata, never a physical project root, even when an older client asks.
    for project in &projects {
        preserved.push(path_report(
            project.project_root.clone(),
            Some(TargetCategory::SelectedProject),
            if project.valid_external_identity {
                PROJECT_NOT_SELECTED
            } else {
                "registry_identity_mismatch"
            },
        ));
        let metadata = project.registry_root.join(".creator");
        let target_id = format!("registry:{}", hex_sha256(project.id.as_bytes()));
        if protection.protected_target_ids.contains(&target_id)
            || projects
                .iter()
                .any(|root| is_within(&metadata, &root.project_root))
        {
            protection.protected_target_ids.insert(target_id);
            preserved.push(path_report(
                metadata,
                Some(TargetCategory::ProjectMetadata),
                PROJECT_ROOT_PRESERVED,
            ));
            continue;
        }
        match make_target(
            &metadata,
            TargetCategory::ProjectMetadata,
            Some(project.id.clone()),
            Some(&project.evidence_hash),
        ) {
            Ok(target) => targets.push(target),
            Err(error) => refused.push(path_report(
                metadata,
                Some(TargetCategory::ProjectMetadata),
                error.code(),
            )),
        }
    }

    // Final invariant covers every target producer, including legacy settings
    // and registry metadata: no directory target may contain a project root.
    targets.retain(|target| {
        let contains_project = target.kind == "directory"
            && projects
                .iter()
                .any(|project| is_within(&target.path, &project.project_root));
        if contains_project {
            preserved.push(path_report(
                target.path.clone(),
                Some(target.category),
                PROJECT_ROOT_PRESERVED,
            ));
        }
        !contains_project
    });

    let windows = state_root.join(WINDOW_STORAGE);
    if fs::symlink_metadata(&windows).is_ok() {
        preserved.push(path_report(
            windows,
            Some(TargetCategory::Settings),
            WINDOW_STORAGE_PRESERVED,
        ));
    }

    sort_and_deduplicate_targets(&mut targets);
    sort_reports(&mut preserved);
    sort_reports(&mut refused);
    let plan_id = hash_plan(
        &state_root,
        &workspace_storage_root,
        &targets,
        &preserved,
        &refused,
        &format!(
            "{}:{}",
            protection_binding,
            serde_json::to_string(&protection).map_err(|_| ResetError::new(
                "reset_protection_invalid",
                "Cannot bind protection set."
            ))?
        ),
    )?;
    Ok(ResetPlan {
        protection,
        schema_version: 1,
        plan_id,
        targets,
        preserved,
        refused,
    })
}

pub fn apply_reset(
    request: &ResetRequest,
    confirmed_plan_id: &str,
) -> Result<ResetReport, ResetError> {
    apply_shown_reset(request, confirmed_plan_id, &[])
}

/// `apply_reset`, refused as well when a folder that was `shown` was replaced.
pub fn apply_shown_reset(
    request: &ResetRequest,
    confirmed_plan_id: &str,
    shown: &[ShownFolder],
) -> Result<ResetReport, ResetError> {
    let plan = preview_reset(request)?;
    if confirmed_plan_id.trim().is_empty()
        || confirmed_plan_id != plan.plan_id
        || confirmed::replaced(&plan.targets, shown)
    {
        return Err(ResetError::new(
            "plan_confirmation_mismatch",
            "apply requires the exact plan id returned by preview",
        ));
    }

    let mut report = ResetReport {
        schema_version: 1,
        plan_id: plan.plan_id.clone(),
        completed: true,
        removed: Vec::new(),
        preserved: plan.preserved.clone(),
        refused: plan.refused.clone(),
    };
    if let Some(held) = removal::held_file(&plan.targets) {
        report.completed = false;
        report.refused.push(held);
        return Ok(report);
    }

    // A flushed, monotonic safety record must exist before registry knowledge
    // or any other owned data can be removed. Failure means no deletion.
    persist_reset_protection(&request.state_root, &plan.protection)?;

    confirmed_removal::apply(request, &plan, report)
}

fn screen_states(storage_root: &Path) -> Result<Vec<PathBuf>, ResetError> {
    let unreadable =
        |error: io::Error| ResetError::new("workspace_registry_unreadable", error.to_string());
    let mut found = Vec::new();
    for account in fs::read_dir(storage_root).map_err(unreadable)? {
        let account = account.map_err(unreadable)?.path();
        found.extend(
            SCREEN_STATE
                .iter()
                .map(|name| account.join(name))
                .filter(|path| path.is_file()),
        );
    }
    Ok(found)
}

fn discover_registered_projects(
    storage_root: &Path,
    refused: &mut Vec<ResetPathReport>,
) -> Result<Vec<RegisteredProject>, ResetError> {
    let mut manifests = Vec::new();
    collect_manifests(storage_root, 0, &mut manifests, refused)?;
    manifests.sort();
    let mut projects = Vec::new();
    for manifest_path in manifests {
        let registry_root = match manifest_path.parent().and_then(Path::parent) {
            Some(path) => path.to_path_buf(),
            None => continue,
        };
        let manifest_bytes = match fs::read(&manifest_path) {
            Ok(bytes) => bytes,
            Err(_) => {
                refused.push(path_report(
                    manifest_path,
                    Some(TargetCategory::ProjectMetadata),
                    "unreadable_workspace_manifest",
                ));
                continue;
            }
        };
        let manifest: WorkspaceManifest = match serde_json::from_slice(&manifest_bytes) {
            Ok(value) => value,
            Err(_) => {
                refused.push(path_report(
                    manifest_path,
                    Some(TargetCategory::ProjectMetadata),
                    "invalid_workspace_manifest",
                ));
                continue;
            }
        };
        if manifest.id.trim().is_empty()
            || registry_root.file_name().and_then(|value| value.to_str())
                != Some(manifest.id.as_str())
        {
            refused.push(path_report(
                manifest_path,
                Some(TargetCategory::ProjectMetadata),
                "workspace_registry_id_mismatch",
            ));
            continue;
        }
        let project_root =
            match absolute_lexical(&manifest.root_dir, "invalid_registered_project_path") {
                Ok(path) => path,
                Err(error) => {
                    refused.push(path_report(
                        manifest.root_dir,
                        Some(TargetCategory::SelectedProject),
                        error.code(),
                    ));
                    continue;
                }
            };
        let manifest_hash = hex_sha256(&manifest_bytes);
        if normalize_comparable(&project_root) == normalize_comparable(&registry_root) {
            projects.push(RegisteredProject {
                id: manifest.id,
                registry_root,
                project_root,
                evidence_hash: manifest_hash,
                valid_external_identity: true,
            });
            continue;
        }

        let pointer_path = registry_root.join(".creator/workspace-root.json");
        let pointer_bytes = match fs::read(&pointer_path) {
            Ok(bytes) => bytes,
            Err(_) => {
                refused.push(path_report(
                    pointer_path,
                    Some(TargetCategory::ProjectMetadata),
                    "missing_workspace_pointer",
                ));
                continue;
            }
        };
        let pointer: WorkspacePointer = match serde_json::from_slice(&pointer_bytes) {
            Ok(value) => value,
            Err(_) => {
                refused.push(path_report(
                    pointer_path,
                    Some(TargetCategory::ProjectMetadata),
                    "invalid_workspace_pointer",
                ));
                continue;
            }
        };
        let valid_pointer_path = pointer.schema_version == 2
            && normalize_comparable(&pointer.root_dir) == normalize_comparable(&project_root);
        let current_identity = capture_path_identity(&project_root).ok();
        let valid_external_identity = valid_pointer_path
            && current_identity
                .as_ref()
                .is_some_and(|identity| identities_equal(identity, &pointer.root_identity));
        let evidence_hash =
            hex_sha256(format!("{}:{}", manifest_hash, hex_sha256(&pointer_bytes)).as_bytes());
        projects.push(RegisteredProject {
            id: manifest.id,
            registry_root,
            project_root,
            evidence_hash,
            valid_external_identity,
        });
    }
    Ok(projects)
}

fn collect_manifests(
    directory: &Path,
    depth: usize,
    manifests: &mut Vec<PathBuf>,
    refused: &mut Vec<ResetPathReport>,
) -> Result<(), ResetError> {
    if depth > 4 {
        return Ok(());
    }
    for entry in fs::read_dir(directory)
        .map_err(|error| ResetError::new("workspace_registry_unreadable", error.to_string()))?
    {
        let entry = entry
            .map_err(|error| ResetError::new("workspace_registry_unreadable", error.to_string()))?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| ResetError::new("workspace_registry_unreadable", error.to_string()))?;
        if is_reparse_or_symlink(&metadata) {
            refused.push(path_report(
                path,
                Some(TargetCategory::ProjectMetadata),
                "symlink_or_reparse_registry_entry",
            ));
            continue;
        }
        if metadata.is_dir() {
            collect_manifests(&path, depth + 1, manifests, refused)?;
        } else if metadata.is_file()
            && path.file_name().and_then(|name| name.to_str()) == Some("workspace.json")
            && path
                .parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                == Some(".creator")
        {
            manifests.push(path);
        }
    }
    Ok(())
}

/// A target of the next start. The app works in it now, so its contents are
/// not walked: they change underneath, and deleting never follows a link.
fn make_later_target(path: &Path, category: TargetCategory) -> Result<ResetTarget, ResetError> {
    describe_target(path, category, None, None, false)
}

fn make_target(
    path: &Path,
    category: TargetCategory,
    workspace_id: Option<String>,
    evidence_hash: Option<&str>,
) -> Result<ResetTarget, ResetError> {
    describe_target(path, category, workspace_id, evidence_hash, true)
}

fn describe_target(
    path: &Path,
    category: TargetCategory,
    workspace_id: Option<String>,
    evidence_hash: Option<&str>,
    deleted_now: bool,
) -> Result<ResetTarget, ResetError> {
    if contains_commsuite_segment(path) {
        return Err(ResetError::new(
            PROTECTED_COMMSUITE_PATH,
            "Commsuite is always preserved",
        ));
    }
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| ResetError::new("target_unavailable", error.to_string()))?;
    if is_reparse_or_symlink(&metadata) {
        return Err(ResetError::new(
            "symlink_or_reparse_target",
            "target is a symlink or reparse point",
        ));
    }
    if !metadata.is_dir() && !metadata.is_file() {
        return Err(ResetError::new(
            "unsupported_target_type",
            "target is not a file or directory",
        ));
    }
    let file_count = if metadata.is_dir() && deleted_now {
        let mut census = TreeCensus::new(TARGET_FILE_COUNT_CAP);
        inspect_tree(path, &mut census)?;
        Some(census.finish())
    } else {
        None
    };
    let identity = fingerprint_metadata(path, &metadata)?;
    let fingerprint = match evidence_hash {
        Some(hash) => format!("{identity}|evidence:{hash}"),
        None => identity,
    };
    Ok(ResetTarget {
        path: path.to_path_buf(),
        category,
        kind: if metadata.is_dir() {
            "directory"
        } else {
            "file"
        }
        .to_string(),
        fingerprint,
        workspace_id,
        file_count,
        at_next_start: !deleted_now,
    })
}

/// Counts the regular files `inspect_tree` walks past, up to a cap.
struct TreeCensus {
    cap: u64,
    files: u64,
    more_than_cap: bool,
}

impl TreeCensus {
    fn new(cap: u64) -> Self {
        Self {
            cap,
            files: 0,
            more_than_cap: false,
        }
    }

    fn saw_file(&mut self) {
        if self.files < self.cap {
            self.files += 1;
        } else {
            self.more_than_cap = true;
        }
    }

    fn finish(self) -> TargetFileCount {
        TargetFileCount {
            files: self.files,
            more_than_cap: self.more_than_cap,
        }
    }
}

/// Walks every entry of a directory target without following anything: each
/// entry is read with `symlink_metadata`, and a symlink, junction or other
/// reparse point refuses the whole target instead of being entered.
fn inspect_tree(root: &Path, census: &mut TreeCensus) -> Result<(), ResetError> {
    for entry in fs::read_dir(root)
        .map_err(|error| ResetError::new("target_tree_unreadable", error.to_string()))?
    {
        let entry =
            entry.map_err(|error| ResetError::new("target_tree_unreadable", error.to_string()))?;
        let path = entry.path();
        if contains_commsuite_segment(&path) {
            return Err(ResetError::new(
                PROTECTED_COMMSUITE_PATH,
                "target contains a protected Commsuite path",
            ));
        }
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| ResetError::new("target_tree_unreadable", error.to_string()))?;
        if is_reparse_or_symlink(&metadata) {
            return Err(ResetError::new(
                "symlink_or_reparse_target",
                "target tree contains a symlink or reparse point",
            ));
        }
        if metadata.is_dir() {
            inspect_tree(&path, census)?;
        } else if metadata.is_file() {
            census.saw_file();
        } else {
            return Err(ResetError::new(
                "unsupported_target_type",
                "target tree contains a special filesystem object",
            ));
        }
    }
    Ok(())
}

fn validate_physical_root(path: &Path, code: &'static str) -> Result<PathBuf, ResetError> {
    if contains_commsuite_segment(path) {
        return Err(ResetError::new(
            PROTECTED_COMMSUITE_PATH,
            "Commsuite is always preserved",
        ));
    }
    capture_path_identity(path)
        .and_then(|_| absolute_lexical(path, code))
        .map_err(|error| ResetError::new(code, error.to_string()))
}

fn absolute_lexical(path: &Path, code: &'static str) -> Result<PathBuf, ResetError> {
    if !path.is_absolute() {
        return Err(ResetError::new(code, "path must be absolute"));
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component)
            }
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(ResetError::new(code, "parent traversal is not allowed"));
            }
        }
    }
    Ok(normalized)
}

fn fingerprint_metadata(path: &Path, metadata: &fs::Metadata) -> Result<String, ResetError> {
    let canonical = fs::canonicalize(path)
        .map_err(|error| ResetError::new("target_unavailable", error.to_string()))?;
    if normalize_comparable(path) != normalize_comparable(&canonical) {
        return Err(ResetError::new(
            "symlink_or_reparse_target",
            "target traverses a symlink or reparse point",
        ));
    }
    if !metadata.is_dir() {
        // The app's own files, at fixed names. The app replaces them as it
        // works, and each save is a new file: like a folder's contents, that
        // must not turn a confirmed plan into a refusal, nor stop one midway.
        return Ok(format!("{}|file", normalize_comparable(&canonical)));
    }
    let (device, inode, birthtime_ms) = platform_identity(path, metadata)?;
    let path = normalize_comparable(&canonical);
    Ok(format!(
        "{path}|directory|{device}|{inode}|{birthtime_ms}|0"
    ))
}

fn contains_commsuite_segment(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(component, Component::Normal(value) if value.to_string_lossy().eq_ignore_ascii_case("commsuite"))
    })
}

fn is_within(root: &Path, candidate: &Path) -> bool {
    let root = normalize_comparable(root);
    let candidate = normalize_comparable(candidate);
    candidate == root || candidate.starts_with(&format!("{root}/"))
}

fn normalize_comparable(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let raw = raw
        .strip_prefix("//?/")
        .unwrap_or(&raw)
        .trim_end_matches('/');
    if cfg!(windows) {
        raw.to_lowercase()
    } else {
        raw.to_string()
    }
}

fn sort_and_deduplicate_targets(targets: &mut Vec<ResetTarget>) {
    targets.sort_by(|left, right| {
        normalize_comparable(&left.path)
            .cmp(&normalize_comparable(&right.path))
            .then(left.category.cmp(&right.category))
    });
    targets.dedup_by(|left, right| {
        normalize_comparable(&left.path) == normalize_comparable(&right.path)
    });
}

fn sort_reports(reports: &mut Vec<ResetPathReport>) {
    reports.sort_by(|left, right| {
        normalize_comparable(&left.path)
            .cmp(&normalize_comparable(&right.path))
            .then(left.reason.cmp(&right.reason))
    });
    reports.dedup();
}

fn hash_plan(
    state_root: &Path,
    workspace_storage_root: &Path,
    targets: &[ResetTarget],
    preserved: &[ResetPathReport],
    refused: &[ResetPathReport],
    protection_binding: &str,
) -> Result<String, ResetError> {
    // It binds identities, never what the app changes after a preview: file counts, its own
    // files, folders of the next start. What may not go is in `preserved` or `refused`: bound.
    let identities = targets
        .iter()
        .filter(|target| target.kind == "directory" && !target.at_next_start)
        .map(|target| ResetTarget {
            file_count: None,
            ..target.clone()
        })
        .collect::<Vec<_>>();
    let bytes = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 1,
        "protectionBinding": protection_binding,
        "stateRoot": normalize_comparable(state_root),
        "workspaceStorageRoot": normalize_comparable(workspace_storage_root),
        "targets": identities,
        "preserved": preserved,
        "refused": refused,
    }))
    .map_err(|error| ResetError::new("plan_serialization_failed", error.to_string()))?;
    Ok(hex_sha256(&bytes))
}

fn hex_sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn path_report(
    path: PathBuf,
    category: Option<TargetCategory>,
    reason: impl Into<String>,
) -> ResetPathReport {
    ResetPathReport {
        path,
        category,
        reason: reason.into(),
    }
}

fn io_error_code(error: &io::Error) -> String {
    error
        .raw_os_error()
        .map(|code| code.to_string())
        .unwrap_or_else(|| format!("{:?}", error.kind()).to_lowercase())
}

#[cfg(test)]
#[path = "tree_census_tests.rs"]
mod tree_census_tests;
