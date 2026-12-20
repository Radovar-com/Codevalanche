//! Read-only disk accounting. Reclaim mutations continue through native orphans.
use super::*;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, sync::OnceLock, time::SystemTime};
fn plain(path: &Path) -> Option<fs::Metadata> {
    let m = fs::symlink_metadata(path).ok()?;
    if m.file_type().is_symlink() {
        return None;
    }
    if codevalanche_platform::paths::is_reparse(&m) {
        return None;
    }
    Some(m)
}
fn safe_root(path: &Path) -> bool {
    plain(path).is_some_and(|m| m.is_dir())
        && storage::read_bytes(&path.join(".fn2-path-check"), 0).is_ok()
}
#[derive(Clone)]
struct Entry {
    path: PathBuf,
    relative: String,
    size: u64,
    modified: Option<SystemTime>,
}
fn files(root: &Path, prefix: &str) -> Vec<Entry> {
    let mut found = vec![];
    let Ok(entries) = fs::read_dir(root) else {
        return found;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let Some(m) = plain(&path) else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let relative = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        if m.is_dir() {
            found.extend(files(&path, &relative))
        } else if m.is_file() {
            found.push(Entry {
                path,
                relative,
                size: m.len(),
                modified: m.modified().ok(),
            })
        }
    }
    found.sort_by(|a, b| a.relative.cmp(&b.relative));
    found
}
pub fn measure(root: &Path, known: &[String]) -> Value {
    let (mut installed, mut blobs, mut staging, mut orphan, mut metadata) =
        (0u64, 0u64, 0u64, 0u64, 0u64);
    let exists = safe_root(root);
    if exists {
        for f in files(root, "") {
            let top = f.relative.split('/').next().unwrap_or("");
            if top == ".staging" {
                staging += f.size
            } else if top == "blobs" {
                blobs += f.size
            } else if top == "installations" || top == ".locks" {
                metadata += f.size
            } else if known.iter().any(|n| n == top) {
                installed += f.size
            } else {
                orphan += f.size
            }
        }
    }
    json!({"root":root,"exists":exists,"totalBytes":installed+blobs+staging+orphan+metadata,"installedArtifactBytes":installed,"importedBlobBytes":blobs,"stagingBytes":staging,"orphanBytes":orphan,"metadataBytes":metadata})
}
fn legacy(ctx: &Context, current: &Path) -> Vec<(String, PathBuf)> {
    ["creator-models", "creator-engine"]
        .into_iter()
        .filter_map(|name| {
            let path = ctx.user_data.join(name);
            (path != current && safe_root(&path)).then(|| (name.into(), path))
        })
        .collect()
}
fn partial(relative: &str) -> bool {
    let lower = relative.to_ascii_lowercase();
    lower.ends_with(".part") || lower.ends_with(".download")
}
fn digest(entry: &Entry) -> Option<String> {
    match storage::read_bytes(&entry.path, 0) {
        Err(e) if e == "profile_file_too_large" => {}
        Ok(Some(_)) if entry.size == 0 => {}
        _ => return None,
    }
    let mut file = fs::File::open(&entry.path).ok()?;
    let before = file.metadata().ok()?;
    if before.len() != entry.size || before.modified().ok() != entry.modified {
        return None;
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        let n = file.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    let after = file.metadata().ok()?;
    if after.len() != before.len() || after.modified().ok() != before.modified().ok() {
        return None;
    }
    Some(format!("{:x}", hash.finalize()))
}
fn reclaimable(old: Vec<Entry>, current: Vec<Entry>) -> Value {
    let current = current
        .into_iter()
        .filter(|e| !e.relative.starts_with(".staging/") && !partial(&e.relative))
        .collect::<Vec<_>>();
    let sizes = old
        .iter()
        .filter(|e| !partial(&e.relative) && current.iter().any(|c| c.size == e.size))
        .map(|e| e.size)
        .collect::<std::collections::BTreeSet<_>>();
    let hashes = current
        .iter()
        .filter(|e| sizes.contains(&e.size))
        .filter_map(digest)
        .collect::<std::collections::BTreeSet<_>>();
    json!(old.iter().filter_map(|e|{if partial(&e.relative){return Some(json!({"kind":"partial","relativePath":e.relative,"sizeBytes":e.size,"sha256":""}))}if !sizes.contains(&e.size){return None}let hash=digest(e)?;hashes.contains(&hash).then(||json!({"kind":"duplicate","relativePath":e.relative,"sizeBytes":e.size,"sha256":hash}))}).collect::<Vec<_>>())
}
#[derive(Default)]
struct State {
    sections: BTreeMap<(PathBuf, PathBuf), (i64, Value)>,
    results: BTreeMap<(PathBuf, PathBuf), (String, Value)>,
    inflight: BTreeMap<(PathBuf, PathBuf), String>,
}
fn global_state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}
fn fingerprint(entries: &[Entry]) -> String {
    entries
        .iter()
        .map(|e| format!("{}\0{}\0{:?}", e.relative, e.size, e.modified))
        .collect::<Vec<_>>()
        .join("\u{1}")
}
pub fn section(ctx: &Context, current: &Path, known: &[String]) -> Value {
    let cache_key = (ctx.user_data.clone(), current.to_owned());
    if let Some((at, v)) = global_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .sections
        .get(&cache_key)
    {
        if ctx.now_ms - *at < 15000 {
            return v.clone();
        }
    }
    let mut stores = vec![];
    let mut pending = false;
    for (name, root) in legacy(ctx, current) {
        let old = files(&root, "");
        let active = if safe_root(current) {
            files(current, "")
        } else {
            vec![]
        };
        let fingerprint = format!("{}\u{2}{}", fingerprint(&old), fingerprint(&active));
        let key = (root.clone(), current.to_owned());
        let mut state = global_state().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((fp, reclaimable)) =
            state.results.get(&key).filter(|(fp, _)| fp == &fingerprint)
        {
            let _ = fp;
            let bytes = reclaimable
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|e| e["sizeBytes"].as_u64())
                .sum::<u64>();
            stores.push(json!({"directoryName":name,"root":root,"usage":measure(&root,known),"reclaimable":reclaimable,"reclaimableBytes":bytes}));
            continue;
        }
        pending = true;
        if state.inflight.get(&key) == Some(&fingerprint) {
            continue;
        }
        state.inflight.insert(key.clone(), fingerprint.clone());
        std::thread::spawn(move || {
            let result = reclaimable(old, active);
            let mut state = global_state().lock().unwrap_or_else(|e| e.into_inner());
            state
                .results
                .insert(key.clone(), (fingerprint.clone(), result));
            if state.inflight.get(&key) == Some(&fingerprint) {
                state.inflight.remove(&key);
            }
        });
    }
    let mut section = json!({"storeUsage":measure(current,known)});
    if pending {
        section["legacyStoresPending"] = json!(true)
    } else {
        section["legacyStores"] = json!(stores);
        global_state()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sections
            .insert(cache_key, (ctx.now_ms, section.clone()));
    }
    section
}
fn normalized(path: &Path) -> Option<PathBuf> {
    let absolute = std::path::absolute(path).ok()?;
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    Some(out)
}
pub fn reclaim_root(
    ctx: &Context,
    current: &Path,
    requested: Option<&str>,
) -> Result<PathBuf, LocalError> {
    let invalid = || {
        LocalError::new(
            400,
            "local_models_invalid",
            "That storage location is not one of this PC's Codevalanche model stores.",
        )
    };
    let requested = crate::trim_ecma(requested.unwrap_or(""));
    if requested.is_empty() {
        return Ok(current.into());
    }
    let root = normalized(Path::new(requested)).ok_or_else(invalid)?;
    let allowed =
        std::iter::once(current.to_owned()).chain(legacy(ctx, current).into_iter().map(|(_, p)| p));
    if !allowed.filter_map(|p| normalized(&p)).any(|p| p == root) {
        return Err(invalid());
    }
    guard_store_tree(&root, 0)?;
    Ok(root)
}

/// Reclaims ONLY verified duplicates (already present with identical SHA-256 in
/// `current`) and `.part`/`.download` partials inside a discovered legacy store
/// (`creator-models` or `creator-engine`). Unique models in `legacy_root` are
/// never touched, and symlinks/junctions are never followed.
pub fn reclaim_legacy_store(
    ctx: &Context,
    current: &Path,
    legacy_root: &Path,
) -> Result<u64, LocalError> {
    if !safe_root(legacy_root) {
        return Err(LocalError::new(
            404,
            "orphan_not_found",
            "That legacy model folder no longer exists.",
        ));
    }
    let old = files(legacy_root, "");
    let active = if safe_root(current) {
        files(current, "")
    } else {
        vec![]
    };
    let items = reclaimable(old, active);
    let mut freed: u64 = 0;
    for item in items.as_array().into_iter().flatten() {
        let Some(rel) = item["relativePath"].as_str() else {
            continue;
        };
        let size = item["sizeBytes"].as_u64().unwrap_or(0);
        let mut target = legacy_root.to_path_buf();
        let mut safe_rel = true;
        for part in rel.split('/') {
            if part.is_empty() || part == "." || part == ".." || part.contains('\\') {
                safe_rel = false;
                break;
            }
            target.push(part);
        }
        if !safe_rel {
            continue;
        }
        if plain(&target).is_some_and(|m| m.is_file()) {
            match fs::remove_file(&target) {
                Ok(()) => {
                    freed = freed.saturating_add(size);
                    // Remove now-empty parent folders inside legacy_root.
                    let mut parent = target.parent();
                    while let Some(dir) = parent {
                        if dir == legacy_root {
                            break;
                        }
                        if fs::remove_dir(dir).is_err() {
                            break;
                        }
                        parent = dir.parent();
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    return Err(LocalError::new(
                        500,
                        "local_models_failed",
                        "Could not remove a duplicate file from the legacy model folder.",
                    ));
                }
            }
        }
    }
    // Invalidate cached accounting so the next status fetch reflects freed space immediately.
    if let Ok(mut state) = global_state().lock() {
        state
            .sections
            .remove(&(ctx.user_data.clone(), current.to_owned()));
        state
            .results
            .remove(&(legacy_root.to_owned(), current.to_owned()));
    }
    Ok(freed)
}
