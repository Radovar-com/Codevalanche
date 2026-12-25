use super::{Workspace, allowed, checked, load};
use crate::{Context, s};
use std::{fs, path::PathBuf};

pub(crate) fn tenant_segment(v: &str) -> bool {
    if v.is_empty()
        || v.encode_utf16().count() > 128
        || v.trim() != v
        || v == "."
        || v == ".."
        || v.ends_with(['.', ' '])
        || v.chars().any(|c| c < ' ' || "<>:\"/\\|?*".contains(c))
    {
        return false;
    }
    let stem = v.split('.').next().unwrap_or("").to_lowercase();
    !["con", "prn", "aux", "nul", "conin$", "conout$"].contains(&stem.as_str())
        && !((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem[3..].chars().count() == 1
            && "0123456789¹²³".contains(&stem[3..]))
}

pub(super) fn tenant_root(c: &Context) -> PathBuf {
    if c.storage_root
        .file_name()
        .is_some_and(|f| f.to_string_lossy().eq_ignore_ascii_case(&c.tenant_id))
    {
        c.storage_root.clone()
    } else {
        c.storage_root.join(&c.tenant_id)
    }
}

// History and downloads predate account scoping. An id in two registries
// cannot identify a row's owner. Only inspect slot existence in other tenants,
// never load their manifests or follow external workspace pointers.
fn unique_browser_slot(c: &Context, id: &str, workspace: &Workspace) -> bool {
    let own = if workspace.external { &workspace.registry } else { &workspace.root };
    let unclaimed = |slot: PathBuf| {
        slot == *own || matches!(fs::symlink_metadata(slot), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    };
    if checked(&c.storage_root).is_err() || !unclaimed(c.storage_root.join(id)) {
        return false;
    }
    let Ok(entries) = fs::read_dir(&c.storage_root) else { return false };
    for entry in entries {
        let Ok(entry) = entry else { return false };
        let Ok(kind) = entry.file_type() else { return false };
        let name = entry.file_name();
        let Some(tenant) = name.to_str() else { return false };
        if !tenant_segment(tenant) || kind.is_file() {
            continue;
        }
        let directory = entry.path();
        if !kind.is_dir() || checked(&directory).is_err() || !unclaimed(directory.join(id)) {
            return false;
        }
        // Older profiles can contain an extra tenant segment.
        let nested = directory.join(tenant);
        if checked(&nested).is_err() || !unclaimed(nested.join(id)) {
            return false;
        }
    }
    true
}

pub(crate) fn contains_browser_workspace(c: &Context, id: &str) -> bool {
    if !c.storage_root.is_absolute() || c.user_id.is_empty() || !tenant_segment(&c.tenant_id) {
        return false;
    }
    let Ok(workspace) = load(id, c, false, false) else { return false; };
    s(&workspace.manifest["ownerId"]) == c.user_id
        && unique_browser_slot(c, id, &workspace)
        && matches!(workspace.registry.join("registry-removed.json").try_exists(), Ok(false))
        && s(&workspace.manifest["lifecycle"]) != "creating"
        && allowed(&workspace, c).unwrap_or(false)
}
