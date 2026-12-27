//! Registry, manifest and external-folder resolution. All locations come from the host context.
use crate::files::reply::{self as registry_wire, Field as _};
use crate::manifest_validation::JsTrim;
use crate::{fs as disk, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
#[path = "registry_attachments.rs"]
pub(crate) mod attachments;
/// Shared attachment byte validation; resource authorization remains with the domain owner.
pub fn validate_attachment_integrity(name:&str,mime:&str,bytes:&[u8])->ProjectsResult<()>{
    attachments::integrity(name,mime,bytes)
}
pub fn decode_attachment_content(value:&str)->ProjectsResult<Vec<u8>>{
    attachments::decode(value)
}
pub fn attachment_extensions(mime:&str)->Option<&'static [&'static str]>{
    attachments::extensions(mime)
}
#[path = "registry_creation.rs"]
mod creation;
#[path = "registry_deletion.rs"]
mod deletion;
#[path = "registry_identity.rs"]
mod identity;
#[path = "registry_migration.rs"]
mod migration;
#[path = "registry_manifest_source.rs"]
mod manifest_source;
mod moved;
#[path = "registry_services.rs"]
mod services;
#[path = "registry_validation.rs"]
mod validation;
pub use services::{NoScheduledProjectAuthorities, ProjectAutomationService};
pub(crate) use validation::{slug, WORKSPACE_NAME_SCALARS};
#[path = "registry_lifecycle.rs"]
mod lifecycle;
pub use lifecycle::{
    NoProjectAgentState, ProjectLifecycleScope, ProjectLifecycleService, ProjectQuiescence,
};
#[path = "registry_conversation_stamp.rs"]
mod conversation_stamp;
#[path = "registry_conversation_deletions.rs"]
mod conversation_deletions;
pub use conversation_deletions::{check_restored_attachments, record_conversation_deletion, snapshot_deletion_ids, ConversationDeletion};
pub use conversation_stamp::{conversation_list_storage_stamp, conversation_tombstone_stamp};
use conversation_stamp::confirmed_conversation_list_stamp;
#[path = "registry_forward_fields.rs"]
mod forward_fields_kept;
use forward_fields_kept::forward_fields;
static REGISTRY_LOCK: Mutex<()> = Mutex::new(());
pub(crate) fn error(status: u16, code: &str, message: &str) -> ProjectsError {
    ProjectsError::new(status, code, message)
}
pub(crate) fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn path_text(p: &Path) -> String {
    let s = p.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}
pub(crate) fn equal_path(a: &Path, b: &Path) -> bool {
    let a = path_text(a).replace('\\', "/");
    let b = path_text(b).replace('\\', "/");
    let (a, b) = (a.trim_end_matches('/'), b.trim_end_matches('/'));
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}
/// Whether an external-root pointer (`.creator/workspace-root.json`) found in
/// `workspace_dir` is one THIS product wrote for an adopted folder, rather than
/// a file dropped there by repository content or a tool. The shell uses it to
/// decide which folders are admitted as workspace roots (security review
/// 1.1.17, finding 3). It requires a schema-2 pointer whose recorded identity
/// (device, inode, creation time) matches the folder on disk now, a value a
/// committed file cannot know, and a registry manifest next to it naming the
/// same root. Returns the real root path when all of that holds.
pub fn trusted_external_root(workspace_dir: &Path) -> Option<PathBuf> {
    let read = |dir: &Path, name: &str| -> Option<Value> {
        let raw = std::fs::read_to_string(dir.join(".creator").join(name)).ok()?;
        serde_json::from_str(&raw).ok()
    };
    let pointer = read(workspace_dir, "workspace-root.json")?;
    if pointer["schemaVersion"].as_u64() != Some(2) {
        return None;
    }
    let root = Path::new(text(&pointer, "rootDir"));
    if !root.is_absolute() || pointer["rootIdentity"].is_null() {
        return None;
    }
    // The manifest lives beside the pointer, or (older adoptions) in the root.
    let manifest = read(workspace_dir, "workspace.json").or_else(|| read(root, "workspace.json"))?;
    if !equal_path(Path::new(text(&manifest, "rootDir")), root) {
        return None;
    }
    let actual = identity::verify(root, Some(&pointer["rootIdentity"])).ok()?;
    Some(PathBuf::from(text(&actual, "realPath")))
}
/// The folder identity a schema-2 pointer records (for tests and tools that
/// must write a pointer the way the product does).
#[doc(hidden)]
pub fn capture_folder_identity(path: &Path) -> Option<Value> {
    identity::capture(path).ok()
}
pub(crate) fn physical(path: &Path) -> ProjectsResult<PathBuf> {
    identity::capture(path).map(|v| PathBuf::from(text(&v, "realPath")))
}
pub(crate) fn metadata_file(root: &Path, name: &str, write: bool) -> ProjectsResult<PathBuf> {
    disk::checked_path(root, &format!(".creator/{name}"), write)
}

fn conversation_list_file_stamp(root: &Path, name: &str) -> ProjectsResult<String> {
    let path = metadata_file(root, name, false)?;
    match fs::File::open(path) {
        Ok(file) => crate::file_identity::file_signature_parts(&file)
            .map(|parts| format!("{parts:?}"))
            .ok_or_else(|| error(503, "conversation_list_identity_unavailable", "Conversation list identity is unavailable.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("absent".into()),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn write_manifest(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<()> {
    let root = metadata_root(ctx, m)?;
    let path = metadata_file(&root, "workspace.json", true)?;
    let kept = disk::read_json(&path).ok().map(|raw| forward_fields(&raw)).unwrap_or_default();
    if kept.is_empty() {
        return disk::write_json(&path, m);
    }
    let mut next = m.clone();
    if let Some(object) = next.as_object_mut() {
        for (key, value) in kept {
            object.entry(key).or_insert(value);
        }
    }
    disk::write_json(&path, &next)
}
#[cfg(test)]
thread_local! {
    static REQUEST_POINTER_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
fn pointer(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
    #[cfg(test)]
    REQUEST_POINTER_READS.with(|n| n.set(n.get() + 1));
    let d = ctx.workspace_dir(id)?;
    if !d.exists() {
        return Ok(None);
    }
    let p = metadata_file(&d, "workspace-root.json", false)?;
    if !p.exists() {
        return Ok(None);
    }
    let v = disk::read_json(&p)?;
    let version = v["schemaVersion"].as_u64();
    if !matches!(version, None | Some(2)) || !Path::new(text(&v, "rootDir")).is_absolute() {
        return Err(error(
            500,
            "invalid_workspace_pointer",
            "Codevalanche workspace external root pointer is invalid.",
        ));
    }
    if version.is_none() && d.join(".creator/workspace.json").exists() {
        return Err(error(
            500,
            "invalid_workspace_pointer",
            "Codevalanche external workspace pointer is legacy but a registry manifest already exists; explicit workspace re-binding is required instead of trusting a downgraded pointer.",
        ));
    }
    if version == Some(2) {
        identity::validate(&v["rootIdentity"])?;
    }
    Ok(Some(v))
}
enum ManagedRootCheck {
    CaptureHere,
    CaptureAtRegistration,
}

/// Discovery and lookup share the same precedence. A scoped local-dev
/// store already is the fallback directory.
fn registry_roots(ctx: &ProjectsContext) -> ProjectsResult<impl Iterator<Item = PathBuf>> {
    let tenant = ctx.tenant_root()?;
    let nested = tenant.join(&ctx.tenant_id);
    let fallback = (ctx.tenant_id == "local-dev" && ctx.storage_root != tenant)
        .then(|| ctx.storage_root.clone());
    Ok([tenant, nested].into_iter().chain(fallback))
}

fn locations(
    ctx: &ProjectsContext,
    id: &str,
    managed_root: ManagedRootCheck,
) -> ProjectsResult<(PathBuf, PathBuf, bool)> {
    let registry = ctx.workspace_dir(id)?;
    if let Some(p) = pointer(ctx, id)? {
        let root = PathBuf::from(text(&p, "rootDir"));
        identity::verify(&root, p.get("rootIdentity"))?;
        if registry.join(".creator/workspace.json").is_file() {
            return Ok((root, registry, true));
        }
        if root.join(".creator/workspace.json").is_file() {
            return Ok((root.clone(), root, true));
        }
    }
    for parent in registry_roots(ctx)? {
        let candidate = parent.join(id);
        if candidate.join(".creator/workspace.json").is_file() {
            if matches!(managed_root, ManagedRootCheck::CaptureHere) {
                physical(&candidate)?;
            }
            return Ok((candidate.clone(), candidate, false));
        }
    }
    // 14 Nov 2026 (1.1.69.1, "Test 1167"): a deleted project has no registry
    // folder left. It is "not found" (404), not an unavailable folder (409),
    // which the conversation routes answered as a bare 500.
    if !registry.exists() {
        return Err(error(404, "workspace_not_found", "Workspace not found."));
    }
    Ok((registry.clone(), registry, false))
}
#[cfg(test)]
thread_local! {
    /// How many times this thread opened a project with [`read_manifest`].
    pub(crate) static MANIFEST_OPENS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static DIRECTORY_LISTINGS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static MANIFEST_CONTENT_READS: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}

fn read_manifest_document(path: &Path) -> ProjectsResult<Value> {
    let bytes = disk::read_verified(path)?;
    decode_manifest_document(&bytes)
}

fn decode_manifest_document(bytes: &[u8]) -> ProjectsResult<Value> {
    #[cfg(test)]
    MANIFEST_CONTENT_READS.with(|reads| {
        let (files, total) = reads.get();
        reads.set((files + 1, total + bytes.len()));
    });
    Ok(serde_json::from_slice(bytes)?)
}
/// A run grant reads the manifest afresh before its own authorization
/// and deletion checks. As with read_manifest it does not migrate a project.
pub fn read_manifest_for_run(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    match manifest_source::current_project(ctx, id, read_manifest_document)? {
        Some(manifest) => Ok(manifest),
        None => read_manifest(ctx, id),
    }
}

/// Canonical registry read, including normalized legacy manifests and durable external identity verification.
pub fn read_manifest(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    read_manifest_with(ctx, id, read_manifest_document)
}

fn read_manifest_with(
    ctx: &ProjectsContext, id: &str, read: impl Fn(&Path) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    #[cfg(test)]
    MANIFEST_OPENS.with(|opens| opens.set(opens.get() + 1));
    let manifest = read_manifest_raw_with(ctx, id, &read)?;
    deletion::refuse_while_deleted(ctx, id)?; // a project being deleted answers at once (28 Nov: 51 s)
    crate::studio::durability(ctx, &manifest)?;
    let manifest = read_manifest_raw_with(ctx, id, &read)?;
    let metadata = metadata_root(ctx, &manifest)?;
    let raw = read(&metadata_file(&metadata, "workspace.json", false)?)?;
    if needs_writeback(&raw, &manifest)? {
        write_manifest(ctx, &manifest)?;
    }
    Ok(manifest)
}

fn needs_writeback(raw: &Value, manifest: &Value) -> ProjectsResult<bool> {
    let parsed = crate::manifest_validation::parse(raw)?;
    let changed = ["rootDir", "tenantId", "ownerId", "gitManagement"]
        .iter()
        .any(|key| parsed[*key] != manifest[*key]);
    let canonical = raw["templateId"] != manifest["templateId"]
        || raw.as_object().is_some_and(|object| {
            let forward = forward_fields(raw);
            object
                .keys()
                .any(|key| manifest.get(key).is_none() && !forward.iter().any(|(name, _)| name == key))
        });
    Ok(changed || canonical)
}
/// Read-only authorization/deferred projection hint. Opening a project uses `read_manifest`.
pub fn read_manifest_raw(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    read_manifest_raw_with(ctx, id, read_manifest_document)
}

fn read_manifest_raw_with(
    ctx: &ProjectsContext, id: &str, read: impl Fn(&Path) -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    // For a managed project, the metadata path is also the workspace root.
    // Registration captures it and checks its recorded identity before any
    // manifest read. External root pointers are still checked in locations.
    let (root, metadata, external) = locations(ctx, id, ManagedRootCheck::CaptureAtRegistration)?;
    identity::register(&metadata)?;
    let raw = read(&metadata_file(&metadata, "workspace.json", false)?)?;
    normalize(ctx, id, &root, external, &raw)
}
/// Reads the authenticated registry sidecar without opening an adopted code folder.
pub fn read_sidecar_manifest(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    let registry = ctx.workspace_dir(id)?;
    physical(&registry)?;
    let path = metadata_file(&registry, "workspace.json", false)?;
    let bytes = fs::read(path)?;
    if bytes.len() > 1024 * 1024 { return Err(error(500, "workspace_manifest_too_large", "Workspace manifest is too large.")); }
    let manifest = crate::manifest_validation::parse(&serde_json::from_slice(&bytes)?)?;
    if text(&manifest, "id") != id || text(&manifest, "tenantId") != ctx.tenant_id { return Err(error(404, "workspace_not_found", "Workspace not found.")); }
    ctx.authorize_workspace(&manifest, "workspace.read")?;
    conversation_deletions::reconcile(ctx, &registry, id)?;
    Ok(manifest)
}

/// Composes canonical creation with a trusted native identity generator.
pub fn create_with_identity_source(ctx: &ProjectsContext, body: &Value, source: crate::identity_source::UuidSource) -> ProjectsResult<Value> {
    crate::identity_source::with_source(source, || handle(ctx, "POST", None, &BTreeMap::new(), body))
}

/// Archive deletion requires removal while retaining the canonical deletion authority;
/// the deleted projects' chat lists and a deletion under way are read from it (DRUM-ZI-28n).
pub use deletion::{deleted_project_chats, forget_deleted_project, is_being_deleted, refuse_while_deleted, remember_project_chats, requested_deletions};
fn lock_unavailable() -> ProjectsError { error(500, "registry_lock_unavailable", "Workspace registry is unavailable.") }
/// Bug 10: Remove project made durable before its deletion runs (see `deletion::request_deletion`).
pub fn request_deletion(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    deletion::request_deletion(ctx, id, crate::answer_steps::lock_timed(&REGISTRY_LOCK, "registry_lock").map_err(|_| lock_unavailable())?)
}
pub fn delete_removed_with_services(ctx: &ProjectsContext, id: &str, automation: &dyn ProjectAutomationService, lifecycle: &dyn ProjectLifecycleService) -> ProjectsResult<Value> {
    let registry = deletion::lock_after_copies(id)?;
    deletion::delete_removed(ctx, id, automation, lifecycle, registry)
}
/// Returns the metadata STORAGE ROOT, without `.creator`. Metadata files are under `<result>/.creator/`.
pub fn metadata_root(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<PathBuf> {
    let id = text(m, "id");
    let (root, meta, external) = locations(ctx, id, ManagedRootCheck::CaptureHere)?;
    if !equal_path(&root, Path::new(text(m, "rootDir"))) {
        return Err(error(
            409,
            "folder_replaced",
            "Codevalanche workspace root identity changed.",
        ));
    }
    if !external && text(m, "gitManagement") == "external_read_only" {
        return Err(error(
            500,
            "missing_workspace_pointer",
            "Codevalanche workspace registry manifest requires its missing external root pointer.",
        ));
    }
    conversation_deletions::reconcile(ctx, &meta, id)?;
    Ok(meta)
}
fn normalize(
    ctx: &ProjectsContext,
    id: &str,
    root: &Path,
    external: bool,
    raw: &Value,
) -> ProjectsResult<Value> {
    let original = raw;
    let mut raw = crate::manifest_validation::parse(raw)?;
    if !raw.is_object() || text(&raw, "id") != id {
        return Err(error(
            500,
            "workspace_identity_mismatch",
            "Codevalanche workspace manifest does not match the requested workspace id.",
        ));
    }
    if original
        .get("tenantId")
        .is_some_and(|v| v.as_str() != Some(&ctx.tenant_id))
    {
        return Err(error(404, "workspace_not_found", "Workspace not found."));
    }
    raw["name"].as_str().expect("validated manifest name");
    for k in ["slug", "createdAt", "updatedAt", "rootDir"] {
        if text(&raw, k).is_empty() {
            return Err(error(
                500,
                "invalid_workspace_manifest",
                "Invalid workspace manifest",
            ));
        }
    }
    for k in ["createdAt", "updatedAt"] {
        if chrono::DateTime::parse_from_rfc3339(text(&raw, k)).is_err() {
            return Err(error(
                500,
                "invalid_workspace_manifest",
                "Invalid workspace manifest",
            ));
        }
    }
    if !matches!(text(&raw, "fidelityMode"), "exact" | "close" | "inspired")
        || !raw["gitInitialized"].is_boolean()
    {
        return Err(error(
            500,
            "invalid_workspace_manifest",
            "Invalid workspace manifest",
        ));
    }
    let mut m = Map::new();
    // Move validated fields once, preserving the manifest's wire order.
    for k in [
        "id", "tenantId", "ownerId", "name", "slug", "templateId", "brief", "fidelityMode",
        "intakeCreatedAt", "createdAt", "updatedAt", "rootDir", "gitInitialized", "gitManagement",
        "latestCommitSha", "projectContextId", "primarySource", "selectedDemoReference",
        "imageReference", "figmaReference", "specReference", "startRequestId", "lifecycle",
        "reservedRole", "coordinatorSummary",
    ] {
        let v = match k {
            "tenantId" => Some(json!(ctx.tenant_id)),
            "ownerId" => Some(raw.get_mut(k).map(Value::take).unwrap_or_else(|| json!("local-user"))),
            "templateId" => Some(json!("general_code_project")),
            "rootDir" => Some(json!(path_text(root))),
            "gitManagement" => Some(json!(if external {
                "external_read_only"
            } else {
                match text(&raw, k) {
                    "creator" | "" => "codevalanche",
                    v => v,
                }
            })),
            "brief" | "intakeCreatedAt" | "latestCommitSha" | "projectContextId" => {
                Some(raw.get_mut(k).map(Value::take).unwrap_or(Value::Null))
            }
            _ => raw.get_mut(k).map(Value::take),
        };
        if let Some(v) = v {
            m.insert(k.into(), v);
        }
    }
    let m = Value::Object(m);
    if !matches!(
        text(&m, "gitManagement"),
        "codevalanche" | "external_read_only"
    ) || (!external && text(&m, "gitManagement") == "external_read_only")
    {
        return Err(error(
            500,
            "missing_workspace_pointer",
            "Codevalanche workspace registry manifest requires its missing external root pointer.",
        ));
    }
    if m.get("lifecycle").is_some() && !matches!(text(&m, "lifecycle"), "creating" | "ready") {
        return Err(error(
            500,
            "invalid_workspace_manifest",
            "Invalid workspace manifest",
        ));
    }
    Ok(m)
}

pub(crate) fn valid_name(v: &Value) -> ProjectsResult<String> {
    let s = v.as_str().unwrap_or("").js_trim();
    if s.is_empty() || s.chars().count() > WORKSPACE_NAME_SCALARS {
        return Err(error(
            400,
            "invalid_workspace_request",
            "Invalid workspace request",
        ));
    }
    Ok(s.to_string())
}
fn ids(ctx: &ProjectsContext) -> ProjectsResult<BTreeSet<String>> {
    fs::create_dir_all(&ctx.storage_root)?;
    let mut result = BTreeSet::new();
    for p in registry_roots(ctx)? {
        if !p.exists() {
            continue;
        }
        physical(&p)?;
        #[cfg(test)]
        DIRECTORY_LISTINGS.with(|n| n.set(n.get() + 1));
        for e in fs::read_dir(p)? {
            let e = e?;
            let id = e.file_name().to_string_lossy().into_owned();
            if e.file_type()?.is_dir() && id.starts_with("cws_") && ctx.workspace_dir(&id).is_ok() {
                result.insert(id);
            }
        }
    }
    Ok(result)
}
fn removed(ctx: &ProjectsContext, id: &str) -> ProjectsResult<bool> {
    let d = ctx.workspace_dir(id)?;
    let p = disk::checked_path(&d, "registry-removed.json", false)?;
    if !p.exists() {
        return Ok(false);
    }
    let m = disk::read_json(&p)?;
    if text(&m, "workspaceId") != id
        || text(&m, "tenantId") != ctx.tenant_id
        || chrono::DateTime::parse_from_rfc3339(text(&m, "removedAt")).is_err()
        || !m["note"].is_string()
    {
        return Err(error(
            500,
            "invalid_registry_removal_marker",
            "Invalid workspace registry removal marker.",
        ));
    }
    Ok(true)
}
pub(crate) fn published(m: &Value) -> bool {
    text(m, "lifecycle") != "creating"
}
pub fn summary(m: &Value) -> Value {
    const FIELDS: &[&str] = &[
        "id", "tenantId", "ownerId", "name", "slug", "templateId", "fidelityMode",
        "createdAt", "updatedAt", "gitInitialized", "gitManagement", "latestCommitSha",
        "projectContextId", "rootDir", "reservedRole", "coordinatorSummary",
    ];
    let mut s = Map::with_capacity(FIELDS.len());
    for &k in FIELDS {
        if k == "reservedRole" {
            s.insert(k.into(), m.get(k).cloned().unwrap_or(Value::Null));
        } else if let Some(v) = m.get(k) {
            s.insert(k.into(), v.clone());
        }
    }
    Value::Object(s)
}
pub fn list(ctx: &ProjectsContext) -> ProjectsResult<Vec<Value>> {
    let rows = list_with_manifest_reader(ctx, manifest_source::read_manifest_for_request, |_, _| ())?;
    Ok(rows.into_iter().map(|(row, ())| row).collect())
}

/// Only consumers opening every project need to keep every full manifest.
pub(crate) fn list_with_manifests(ctx: &ProjectsContext) -> ProjectsResult<Vec<(Value, Value)>> {
    list_with_manifest_reader(ctx, manifest_source::read_manifest_for_request, |_, m| m)
}

fn list_with_manifest_reader<T>(
    ctx: &ProjectsContext, read: fn(&ProjectsContext, &str) -> ProjectsResult<Value>,
    keep: impl Fn(&Value, Value) -> T,
) -> ProjectsResult<Vec<(Value, T)>> {
    let mut entries = list_candidates(ctx, read, keep)?;
    entries.retain(|(row, _)| ctx.authorize_workspace(row, "workspace.read").is_ok());
    Ok(entries)
}
/// Every project of the tenant, without the viewer's authorization. Only to
/// find which project on a shared folder is the oldest one (the missions
/// memory's owner, 1.1.73.6): the engine's own context is bound to no viewer,
/// so [`list`] dropped the projects and every project took the folder's memory.
pub fn list_for_folder_owner(ctx: &ProjectsContext) -> ProjectsResult<Vec<Value>> {
    list_binding_candidates(ctx)
}

pub(crate) fn list_binding_candidates(ctx: &ProjectsContext) -> ProjectsResult<Vec<Value>> {
    let entries = list_candidates(ctx, manifest_source::read_manifest_for_request, |_, _| ())?;
    Ok(entries.into_iter().map(|(row, ())| row).collect())
}

/// Project each manifest before sorting. Keep the existing authorization order.
fn list_candidates<T>(
    ctx: &ProjectsContext, read: fn(&ProjectsContext, &str) -> ProjectsResult<Value>,
    keep: impl Fn(&Value, Value) -> T,
) -> ProjectsResult<Vec<(Value, T)>> {
    let mut list = vec![];
    for id in ids(ctx)? {
        // A project being deleted is about to leave the list (28 Nov: reading it held lists 11.7 s).
        if removed(ctx, &id).unwrap_or(true) || is_being_deleted(ctx, &id) {
            continue;
        }
        match read(ctx, &id) {
            Ok(mut m) => {
                let d = ctx.workspace_dir(&id)?;
                for name in ["registry-unreadable.json", "registry-missing.json"] {
                    let p = metadata_file(&d, name, false)?;
                    if p.exists() {
                        fs::remove_file(p)?;
                    }
                }
                if !published(&m) {
                    continue;
                }
                if m["reservedRole"].is_null()
                    && text(&m, "gitManagement") == "codevalanche"
                    && (text(&m, "name") == "Tasks" || text(&m, "slug") == "tasks")
                {
                    m["reservedRole"] = json!("tasks_home");
                    write_manifest(ctx, &m)?;
                }
                let mut row = summary(&m);
                // The Lead's summary is its owner's; a member lists the project without it.
                if text(&m, "ownerId") != ctx.owner_id {
                    row.as_object_mut().unwrap().remove("coordinatorSummary");
                }
                let retained = keep(&row, m);
                list.push((row, retained));
            }
            Err(e) => {
                record_failure(ctx, &id, &e)?;
            }
        }
    }
    list.sort_by(|(a, _), (b, _)| text(b, "updatedAt").cmp(text(a, "updatedAt")));
    Ok(list)
}
/// Includes pending starts. HTTP must authorize the matched physical root even
/// when the public response intentionally withholds its unpublished manifest.
pub fn find_start_request(ctx: &ProjectsContext, start: &str) -> ProjectsResult<Option<Value>> {
    for id in ids(ctx)? {
        if removed(ctx, &id).unwrap_or(true) {
            continue;
        }
        if let Ok(m) = read_manifest_raw(ctx, &id) {
            if text(&m, "startRequestId") == start {
                // A guessed start ID grants no access, including to unpublished
                // resources. Authorize before on-open recovery can write files.
                ctx.authorize_workspace(&m, "workspace.read")?;
                let m = read_manifest(ctx, &id)?;
                ctx.authorize_workspace(&m, "workspace.read")?;
                return Ok(Some(m));
            }
        }
    }
    Ok(None)
}
fn record_failure(ctx: &ProjectsContext, id: &str, e: &ProjectsError) -> ProjectsResult<()> {
    let d = ctx.workspace_dir(id)?;
    if !d.is_dir() {
        return Ok(());
    }
    let missing = pointer(ctx, id)
        .ok()
        .flatten()
        .filter(|p| !Path::new(text(p, "rootDir")).exists());
    let (name, value) = if let Some(p) = missing {
        (
            "registry-missing.json",
            json!({"schemaVersion":1,"workspaceId":id,"tenantId":ctx.tenant_id,"rootDir":p["rootDir"],"firstSeenMissingAt":ctx.timestamp()?}),
        )
    } else {
        (
            "registry-unreadable.json",
            json!({"schemaVersion":1,"workspaceId":id,"tenantId":ctx.tenant_id,"reason":e.message.chars().take(300).collect::<String>(),"firstSeenUnreadableAt":ctx.timestamp()?}),
        )
    };
    let p = metadata_file(&d, name, true)?;
    if !p.exists() {
        disk::write_json(&p, &value)?;
    }
    Ok(())
}
pub fn get(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    get_read(ctx, id, read_manifest(ctx, id)?)
}

/// Same authorization, recovery and relocation as `get`, with a verified
/// source read shared with the Studio registry for the selected project.
pub fn get_with_manifest_source(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    get_read(ctx, id, manifest_source::read_manifest(ctx, id)?)
}
/// Same verified reads as `get`, with decoded content reused only within this load.
pub fn get_with_request_manifest_source(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    manifest_source::get_for_request(ctx, id)
}
/// [`get`] for a manifest [`read_manifest`] has just returned, as
/// [`list_with_manifests`] gives it: everything `get` does after reading.
pub(crate) fn get_read(ctx: &ProjectsContext, id: &str, m: Value) -> ProjectsResult<Value> {
    migration::migrate(ctx, id, &m)?;
    get_after_migration(ctx, id, m)
}

fn get_after_migration(ctx: &ProjectsContext, id: &str, mut m: Value) -> ProjectsResult<Value> {
    if !published(&m) {
        return Err(error(404, "workspace_not_found", "Workspace not found."));
    }
    ctx.authorize_workspace(&m, "workspace.read")?;
    let actual = PathBuf::from(text(&m, "rootDir"));
    let registry = ctx.workspace_dir(id)?;
    if text(&m, "gitManagement") == "codevalanche" && !equal_path(&actual, &registry) {
        if registry.exists() {
            return Err(error(
                409,
                "workspace_migration_refused",
                "Legacy workspace root migration preflight refused: destination already exists.",
            ));
        }
        if let Some(parent) = registry.parent() {
            fs::create_dir_all(parent)?;
        }
        physical(&actual)?;
        codevalanche_fs_journal::atomic::move_entry(&actual, &registry)?;
        m["rootDir"] = json!(path_text(&registry));
        write_manifest(ctx, &m)?;
    }
    Ok(m)
}
pub fn handle(
    ctx: &ProjectsContext,
    method: &str,
    workspace_id: Option<&str>,
    query: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    handle_with_services(
        ctx,
        method,
        workspace_id,
        query,
        body,
        &crate::preferences::ExistingProjectsSettings,
        &NoScheduledProjectAuthorities,
    )
}
pub fn handle_with_services(
    ctx: &ProjectsContext,
    method: &str,
    workspace_id: Option<&str>,
    query: &BTreeMap<String, String>,
    body: &Value,
    settings: &dyn crate::preferences::ProjectsSettingsService,
    automation: &dyn ProjectAutomationService,
) -> ProjectsResult<Value> {
    handle_with_runtime_services(
        ctx,
        method,
        workspace_id,
        query,
        body,
        settings,
        automation,
        &NoProjectAgentState,
    )
}
pub fn handle_with_runtime_services(
    ctx: &ProjectsContext,
    method: &str,
    workspace_id: Option<&str>,
    query: &BTreeMap<String, String>,
    body: &Value,
    settings: &dyn crate::preferences::ProjectsSettingsService,
    automation: &dyn ProjectAutomationService,
    lifecycle: &dyn ProjectLifecycleService,
) -> ProjectsResult<Value> {
    handle_with_root_guard(
        ctx,
        method,
        workspace_id,
        query,
        body,
        settings,
        automation,
        lifecycle,
        None,
    )
}
pub fn handle_with_root_guard(
    ctx: &ProjectsContext,
    method: &str,
    workspace_id: Option<&str>,
    query: &BTreeMap<String, String>,
    body: &Value,
    settings: &dyn crate::preferences::ProjectsSettingsService,
    automation: &dyn ProjectAutomationService,
    lifecycle: &dyn ProjectLifecycleService,
    root_guard: Option<&dyn Fn(&Path, Option<&str>) -> ProjectsResult<()>>,
) -> ProjectsResult<Value> {
    handle_with_root_guard_and_creation_status(
        ctx,
        method,
        workspace_id,
        query,
        body,
        settings,
        automation,
        lifecycle,
        root_guard,
        None,
    )
}
/// Collection POST reports transport status out of band while its serialized
/// lookup/publication still holds the registry lock. Domain JSON stays intact.
pub fn handle_with_root_guard_and_creation_status(
    ctx: &ProjectsContext,
    method: &str,
    workspace_id: Option<&str>,
    query: &BTreeMap<String, String>,
    body: &Value,
    settings: &dyn crate::preferences::ProjectsSettingsService,
    automation: &dyn ProjectAutomationService,
    lifecycle: &dyn ProjectLifecycleService,
    root_guard: Option<&dyn Fn(&Path, Option<&str>) -> ProjectsResult<()>>,
    creation_status: Option<&dyn Fn(u16)>,
) -> ProjectsResult<Value> {
    if method == "GET" {
        if let Some(id) = workspace_id {
            let m = get(ctx, id)?;
            let mut tree = crate::files::list_tree(ctx, &m)?;
            let pref = crate::preferences::read_model(ctx, &m)?;
            let stamp = confirmed_conversation_list_stamp(ctx, id, &m, query).map(str::to_owned);
            let answer = registry_wire::WorkspaceDetail {
                ok: registry_wire::Yes, workspace: registry_wire::ProjectRow(m),
                tree: tree["entries"].take().into(), truncated: tree["truncated"].take().into(),
                preference: pref.into(), stamp,
            }.emit();
            return Ok(answer);
        }
        if let Some(start) = query
            .get("startRequestId")
            .map(|s| s.js_trim())
            .filter(|s| !s.is_empty())
        {
            if let Some(m) = find_start_request(ctx, start)? {
                if let Some(check) = root_guard {
                    check(Path::new(text(&m, "rootDir")), Some(text(&m, "id")))?;
                }
                return Ok(
                    registry_wire::StartStatus {
                        ok: registry_wire::Yes, request: start.to_owned(),
                        status: if published(&m) { "ready" } else { "pending" }.into(),
                        workspace: published(&m).then_some(registry_wire::ProjectRow(m)),
                    }.emit(),
                );
            }
            return Ok(
                registry_wire::StartStatus { ok: registry_wire::Yes, request: start.to_owned(), status: "unknown".into(), workspace: None }.emit(),
            );
        }
        let requested = query.get("studioWorkspaceId").filter(|id| !id.is_empty() && id.len() <= 96);
        let mut studio_manifest = None;
        let entries = list_with_manifest_reader(ctx, manifest_source::read_manifest, |row, m| {
            requested.is_some_and(|id| id == text(row, "id")).then_some(m)
        })?;
        let workspaces = entries.into_iter().filter_map(|(row, selected)| {
            if let Some(check) = root_guard {
                check(Path::new(text(&row, "rootDir")), Some(text(&row, "id"))).ok()?;
            }
            if selected.is_some() {
                studio_manifest = selected;
            }
            Some(row)
        }).collect();
        let mut answer = moved::list_answer(ctx, workspaces)?;
        // The Studio already read the registry. Reuse its full selected
        // manifest and the ordinary model preference reader. The bootstrap
        // gets its files separately and never used the manifest GET's tree.
        if let Some((id, manifest)) = requested.zip(studio_manifest) {
            let studio_selection = (|| -> ProjectsResult<Value> {
                let manifest = get_read(ctx, id, manifest)?;
                let preference = crate::preferences::read_model(ctx, &manifest)?;
                let stamp = confirmed_conversation_list_stamp(ctx, id, &manifest, query);
                Ok(registry_wire::SelectedProject {
                    workspace: registry_wire::ProjectRow(manifest), preference: preference.into(), stamp: stamp.map(str::to_owned),
                }.emit())
            })();
            if let Ok(selection) = studio_selection {
                answer["studioSelection"] = selection;
            }
        }
        return Ok(answer);
    }
    deletion::wait_for_copies(workspace_id.filter(|_| method == "DELETE"));
    let guard = crate::answer_steps::lock_timed(&REGISTRY_LOCK, "registry_lock").map_err(|_| {
        error(
            500,
            "registry_lock_poisoned",
            "Workspace registry lock is unavailable.",
        )
    })?;
    if let ("DELETE", Some(id)) = (method, workspace_id) {
        return deletion::delete(ctx, id, automation, lifecycle, guard);
    }
    let _guard = guard;
    workspace_id.map_or(Ok(()), |id| deletion::refuse_while_deleted(ctx, id))?;
    match (method, workspace_id) {
        ("POST", None) => {
            let mut laps = crate::answer_steps::Laps::start();
            validation::validate(body, false)?;
            if let Some(check) = root_guard {
                if let Some(root) = body["rootDir"].as_str() {
                    check(Path::new(root.js_trim()), None)?;
                }
                let start = body["startRequestId"].as_str().map(str::trim).filter(|s| !s.is_empty());
                if let Some(start) = start {
                    if let Some(m) = find_start_request(ctx, start)? {
                        check(Path::new(text(&m, "rootDir")), Some(text(&m, "id")))?;
                    }
                }
            }
            let mut published_reuse = false;
            let response = creation::create_route(ctx, body, settings, &mut published_reuse)?;
            laps.lap("create_route");
            if let Some(report) = creation_status {
                report(if published_reuse || response["existing"] == true {
                    200
                } else {
                    201
                });
            }
            Ok(response)
        }
        ("PATCH", Some(id)) => {
            validation::validate(body, true)?;
            let name = body.get("name").map(valid_name).transpose()?;
            if name.is_none() && body.get("studioModelPreference").is_none() {
                return Err(error(
                    400,
                    "invalid_workspace_update",
                    "Invalid workspace update request",
                ));
            }
            let mut m = get(ctx, id)?;
            if let Some(name) = name {
                if list(ctx)?.iter().any(|m| {
                    text(m, "id") != id && text(m, "name").to_lowercase() == name.to_lowercase()
                }) {
                    let mut e = error(
                        409,
                        "workspace_name_taken",
                        &format!("A project named {name} already exists."),
                    );
                    e.details = Some(json!({"name":name}));
                    return Err(e);
                }
                m["name"] = json!(name);
                m["slug"] = json!(slug(text(&m, "name")));
                m["updatedAt"] = json!(ctx.timestamp()?);
                write_manifest(ctx, &m)?;
            }
            let pref = if let Some(p) = body.get("studioModelPreference") {
                crate::preferences::write_model(ctx, &m, p)?
            } else {
                crate::preferences::read_model(ctx, &m)?
            };
            Ok(
                registry_wire::updated_project(m, pref),
            )
        }
        _ => Err(error(405, "method_not_allowed", "Method not allowed")),
    }
}
pub fn duplicate(ctx: &ProjectsContext, id: &str, body: &Value) -> ProjectsResult<Value> {
    let _guard = REGISTRY_LOCK.lock().map_err(|_| {
        error(
            500,
            "registry_lock_poisoned",
            "Workspace registry lock is unavailable.",
        )
    })?;
    deletion::refuse_while_deleted(ctx, id)?;
    creation::duplicate(ctx, id, body)
}
pub fn set_project_context_id(
    ctx: &ProjectsContext,
    id: &str,
    project: Option<&str>,
) -> ProjectsResult<Value> {
    with_registry_lock(|| { deletion::refuse_while_deleted(ctx, id)?; set_project_context_id_locked(ctx, id, project) })
}
/// Publishes (or, with `None`, removes) the workspace's `coordinatorSummary`,
/// the Projects sidebar card's source. Unchanged summaries write nothing.
pub fn set_coordinator_summary(ctx: &ProjectsContext, id: &str, summary: Option<&Value>) -> ProjectsResult<Value> {
    with_registry_lock(|| {
        deletion::refuse_while_deleted(ctx, id)?;
        let mut m = get(ctx, id)?;
        ctx.authorize_workspace(&m, "workspace.edit")?;
        let next = summary.cloned().unwrap_or(Value::Null);
        let current = m.get("coordinatorSummary").cloned().unwrap_or(Value::Null);
        if current == next {
            return Ok(m);
        }
        match summary {
            Some(summary) => m["coordinatorSummary"] = summary.clone(),
            None => {
                m.as_object_mut().map(|o| o.remove("coordinatorSummary"));
            }
        }
        // A status card, not an edit of the workspace: `updatedAt` stays.
        write_manifest(ctx, &m)?;
        Ok(m)
    })
}
/// Shared registry serialization for domain operations whose lookup and write are one mutation.
pub(crate) fn with_registry_lock<T>(
    operation: impl FnOnce() -> ProjectsResult<T>,
) -> ProjectsResult<T> {
    let _guard = REGISTRY_LOCK.lock().map_err(|_| {
        error(
            500,
            "registry_lock_poisoned",
            "Workspace registry lock is unavailable.",
        )
    })?;
    operation()
}
/// The caller owns `with_registry_lock`; taking it again would deadlock.
pub(crate) fn set_project_context_id_locked(
    ctx: &ProjectsContext,
    id: &str,
    project: Option<&str>,
) -> ProjectsResult<Value> {
    let mut m = get(ctx, id)?;
    ctx.authorize_workspace(&m, "workspace.edit")?;
    let normalized = project
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| json!(s))
        .unwrap_or(Value::Null);
    if m["projectContextId"] == normalized {
        return Ok(m);
    }
    m["projectContextId"] = normalized;
    m["updatedAt"] = json!(ctx.timestamp()?);
    write_manifest(ctx, &m)?;
    Ok(m)
}
