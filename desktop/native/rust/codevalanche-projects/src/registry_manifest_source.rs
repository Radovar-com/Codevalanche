//! Keep decoded manifest bytes for successive registry reads. Discovery,
//! root registration, recovery, normalization and admission stay live.
use super::{decode_manifest_document, disk, read_manifest_with};
use crate::{ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::{
    collections::{BTreeSet, VecDeque},
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

pub(super) fn discover_ids(
    ctx: &ProjectsContext,
    exists: impl Fn(&Path) -> std::io::Result<bool>,
) -> ProjectsResult<BTreeSet<String>> {
    let mut result = BTreeSet::new();
    for p in super::registry_roots(ctx)? {
        if !exists(&p)? {
            continue;
        }
        super::physical(&p)?;
        #[cfg(test)]
        super::DIRECTORY_LISTINGS.with(|n| n.set(n.get() + 1));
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

/// Read-only scheduling hint. The normal list and metadata open may repair
/// manifests or reconcile deletions, which only an admitted tick may do.
/// Check the same tenant roots (including legacy layouts) and resolve external
/// metadata from the verified pointer. Any failed read keeps the tick due.
pub fn prompt_queue_may_need_wake(
    ctx: &ProjectsContext,
    mut check: impl FnMut(&Path) -> bool,
) -> ProjectsResult<bool> {
    for id in discover_ids(ctx, Path::try_exists)? {
        if super::is_being_deleted(ctx, &id) || super::removed(ctx, &id)? {
            continue;
        }
        let (manifest, metadata) = super::read_manifest_at_source(ctx, &id, super::read_manifest_document)?;
        if !super::published(&manifest) {
            continue;
        }
        ctx.authorize_workspace(&manifest, "workspace.read")?;
        if check(&super::metadata_file(&metadata, "prompt-queues", false)?) {
            return Ok(true);
        }
    }
    Ok(false)
}

const MAX_ENTRIES: usize = 128;
const MAX_FILE_BYTES: u64 = 64 * 1024;
type Identity = (u64, u64, u64, u64, i128, i128, i128);

struct Entry {
    path: PathBuf,
    tenant: String,
    owner: String,
    identity: Identity,
    document: Value,
}

fn manifests() -> &'static Mutex<VecDeque<Entry>> {
    static CACHE: OnceLock<Mutex<VecDeque<Entry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn identity(file: &File) -> Option<Identity> {
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
        return None;
    }
    crate::file_identity::file_signature_parts(file)
        .filter(|(_, file_id, _, _, _, changed, _)| *file_id != 0 && *changed > 0)
}

fn matches(entry: &Entry, ctx: &ProjectsContext, path: &Path) -> bool {
    entry.path == path && entry.tenant == ctx.tenant_id && entry.owner == ctx.owner_id
}

fn read_document(
    ctx: &ProjectsContext,
    path: &Path,
    cache: &Mutex<VecDeque<Entry>>,
) -> ProjectsResult<Value> {
    // Read into the cache from the same handle whose metadata certifies the
    // bytes. An atomic replacement has a different file ID, even if all
    // user-controlled times and the length are identical.
    let mut file = disk::open_verified(path)?;
    let before = identity(&file);
    if let Some(before) = before {
        let mut cache = cache.lock().unwrap_or_else(|poison| poison.into_inner());
        if let Some(index) = cache.iter().position(|entry| matches(entry, ctx, path)) {
            let entry = cache.remove(index).expect("position belongs to the cache");
            if entry.identity == before {
                let document = entry.document.clone();
                cache.push_back(entry);
                return Ok(document);
            }
        }
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let document = decode_manifest_document(&bytes)?;
    if let Some(before) = before.filter(|before| identity(&file) == Some(*before)) {
        let mut cache = cache.lock().unwrap_or_else(|poison| poison.into_inner());
        cache.retain(|entry| !matches(entry, ctx, path));
        if cache.len() >= MAX_ENTRIES {
            cache.pop_front();
        }
        cache.push_back(Entry {
            path: path.to_owned(),
            tenant: ctx.tenant_id.clone(),
            owner: ctx.owner_id.clone(),
            identity: before,
            document: document.clone(),
        });
    }
    Ok(document)
}

pub(super) fn read_manifest(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    read_manifest_with(ctx, id, |path| read_document(ctx, path, manifests()))
}

pub(super) fn read_manifest_for_request(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    let cache = Mutex::new(VecDeque::new());
    read_manifest_with(ctx, id, |path| read_document(ctx, path, &cache))
}

pub(super) fn get_for_request(ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
    let cache = Mutex::new(VecDeque::new());
    let read = |path: &Path| read_document(ctx, path, &cache);
    if let Some(manifest) = current_project(ctx, id, &read)? {
        return super::get_after_migration(ctx, id, manifest);
    }
    super::get_read(ctx, id, read_manifest_with(ctx, id, read)?)
}

/// A registry manifest with no pointer or a v2 pointer needs no migration.
/// Read under the mutation lock from the start. Only a read-only pass can
/// return directly. A recovery, migration or publication needs a full reopen.
/// Release the lock before calling authorization or the ordinary reader.
pub(super) fn current_project(
    ctx: &ProjectsContext, id: &str, read: impl Fn(&Path) -> ProjectsResult<Value>,
) -> ProjectsResult<Option<Value>> {
    let registry = ctx.workspace_dir(id)?;
    super::deletion::refuse_while_deleted(ctx, id)?;
    let _guard = crate::files::project_mutation_lock(id);
    super::deletion::refuse_while_deleted(ctx, id)?;
    // locations reopens the pointer and verifies the external folder's
    // physical identity. A legacy pointer alongside a manifest is invalid.
    let (actual, storage, external) =
        super::locations(ctx, id, super::ManagedRootCheck::CaptureAtRegistration)?;
    if storage != registry || !storage.join(".creator/workspace.json").is_file() {
        return Ok(None);
    }
    super::identity::register(&storage)?;
    if !super::conversation_deletions::settled(ctx, &storage, id)? {
        return Ok(None);
    }
    let raw = read(&super::metadata_file(&storage, "workspace.json", false)?)?;
    let latest = super::normalize(ctx, id, &actual, external, &raw)?;
    let root = ctx.root(&latest)?;
    if !super::equal_path(&actual, Path::new(super::text(&latest, "rootDir")))
        || super::needs_writeback(&raw, &latest)?
        || crate::studio::panels::cached_durability(&root, &storage)?.is_none()
    {
        return Ok(None);
    }
    #[cfg(test)]
    super::MANIFEST_OPENS.with(|count| count.set(count.get() + 1));
    Ok(Some(latest))
}

#[cfg(test)]
#[path = "registry_inventory_tests.rs"]
mod inventory_tests;
