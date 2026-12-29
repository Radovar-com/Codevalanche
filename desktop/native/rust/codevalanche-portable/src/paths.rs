use super::{check, Result};
use codevalanche_contained_fs::hard_link;
use codevalanche_conversations::canonical_turns::is_stage;
use codevalanche_projects::context::{valid_tenant, valid_workspace_id};
use codevalanche_settings_domain::SettingsEnvironment;
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

pub const WORK: &str = ".creator-workspaces";
pub const SETTINGS: &str = SettingsEnvironment::PROFILE_FILE;
const LEDGER: &str = "turns.jsonl";
pub const META: &[&str] = &[
    "workspace.json",
    "conversations.json",
    "conversation-messages.json",
    "conversation-goals.json",
    "archive-deletions.json",
    "studio-ui-state.json",
    "studio-ui-choices.json",
    "activity-context.json",
    "assistant-history.json",
];

/// Resolve an inventoried entry against the supplied profile only. Keep the
/// archive's bounded reader and exclusive staging writer even for legacy JSON.
pub fn profile_entry(root: &Path, name: &str) -> Result<PathBuf> {
    if name != SETTINGS {
        return Ok(root.join(name));
    }
    let path = SettingsEnvironment::user_data(root)
        .settings_path()
        .ok_or("settings")?;
    check(path == root.join(SETTINGS))?;
    Ok(path)
}

pub fn plain(meta: &fs::Metadata) -> Result<()> {
    check(!codevalanche_platform_core::is_link_or_reparse(meta))
}

pub fn regular(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    plain(&meta)?;
    // A turn ledger that an older version was publishing when it stopped kept the name it was staged under.
    // Opening its conversation drops that name; a copy only reads, and leaves the source as it is.
    check(
        meta.is_file()
            && (hard_link::link_count(path)? == 1
                || (path.file_name().is_some_and(|name| name == LEDGER)
                    && hard_link::staged_twin(path, is_stage)?.is_some())),
    )
}

fn segment(s: &str) -> bool {
    // Product upload names can exceed the 128-unit tenant limit.
    let stem = s.split('.').next().unwrap_or("").trim_end();
    !s.is_empty()
        && s.encode_utf16().count() <= 255
        && !s.ends_with(['.', ' '])
        && (stem.is_empty() || valid_tenant(&stem.chars().take(100).collect::<String>()))
        && !s
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*~".contains(c))
}

pub fn location(path: &Path) -> Result<()> {
    check(path.is_absolute() && path.file_name().is_some())?;
    for c in path.components() {
        match c {
            Component::Normal(s) => check(segment(s.to_str().ok_or("path")?))?,
            Component::RootDir => (),
            component if codevalanche_platform_core::drive_prefix(component) => (),
            _ => return Err("path".into()),
        }
    }
    for p in path
        .ancestors()
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let m = fs::symlink_metadata(p)?;
        plain(&m)?;
        check(m.is_dir())?;
    }
    Ok(())
}

pub fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            plain(&meta)?;
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub fn hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn allowed(name: &str) -> bool {
    if name.len() > 4096 || !name.split('/').all(segment) {
        return false;
    }
    if matches!(name, SETTINGS | "harness-choices.json")
        || crate::connections::allowed(name)
        || crate::outputs::allowed(name)
    {
        return true;
    }
    let parts: Vec<_> = name.split('/').collect();
    match parts.as_slice() {
        [WORK, tenant, ".creator-private", "studio-ui-state.json"]
        | [WORK, tenant, "studio-ui-state.json"] => valid_tenant(tenant),
        ["context-os", "conversation-turn-ledgers-v1", a, b, c, LEDGER] => {
            [a, b, c].iter().all(|k| hex(k, 64))
        }
        ["generated-images", file] => file.split_once('.').is_some_and(|(stem, ext)| {
            hex(stem, 64) && matches!(ext, "png" | "jpg" | "webp" | "gif")
        }),
        [WORK, tenant, wid, ".creator", tail @ ..]
            if valid_tenant(tenant) && valid_workspace_id(wid) =>
        {
            match tail {
                [file] => {
                    META.contains(file)
                        || file
                            .strip_prefix("conversation-messages.v1-")
                            .and_then(|v| v.strip_suffix(".json"))
                            .is_some_and(|h| hex(h, 64))
                }
                ["message-reactions", file] => {
                    file.strip_suffix(".json").is_some_and(|key| hex(key, 24))
                }
                ["chat-attachments", "index.json"] => true,
                ["chat-attachments", batch, file] => {
                    batch.len() <= 96
                        && batch
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                        && file.ends_with(".b64")
                }
                ["conversation-messages-v2", store, cid, "HEAD.json"] => {
                    hex(store, 24) && hex(cid, 24)
                }
                ["conversation-messages-v2", store, cid, folder, file] => {
                    hex(store, 24)
                        && hex(cid, 24)
                        && matches!(
                            *folder,
                            "pages" | "commits" | "index" | "segments" | "checkpoints"
                        )
                        && file.ends_with(".json")
                }
                _ => false,
            }
        }
        _ => false,
    }
}

// Traverse only directories that can contain a known product record. In particular,
// never resolve workspace-root pointers, vendor homes, browser data or OS custody files.
fn descend(name: &str) -> bool {
    let parts = name.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        [WORK]
        | ["context-os"]
        | ["generated-images"]
        | ["managed-connection-configuration"]
        | ["configured-connection-identities"] => true,
        [WORK, tenant] => valid_tenant(tenant),
        [WORK, _, ".creator-private"] => true,
        [WORK, _, id] => valid_workspace_id(id),
        [WORK, _, _, ".creator"] => true,
        [WORK, _, _, ".creator", "message-reactions"] => true,
        [WORK, _, _, ".creator", "conversation-messages-v2", rest @ ..] => rest.len() <= 3,
        [WORK, _, _, ".creator", "chat-attachments", rest @ ..] => rest.len() <= 1,
        ["context-os", "conversation-turn-ledgers-v1", rest @ ..] => rest.len() <= 3,
        _ => false,
    }
}

pub fn inventory(root: &Path) -> Result<Vec<String>> {
    fn walk(root: &Path, parent: &str, out: &mut Vec<String>) -> Result<()> {
        for entry in fs::read_dir(root.join(parent))? {
            let entry = entry?;
            let Some(file) = entry.file_name().to_str().map(String::from) else {
                continue;
            };
            let name = if parent.is_empty() {
                file
            } else {
                format!("{parent}/{file}")
            };
            if allowed(&name) {
                regular(&entry.path())?;
                check(out.len() < 500_000)?;
                out.push(name);
            } else if descend(&name) {
                let meta = fs::symlink_metadata(entry.path())?;
                plain(&meta)?;
                if meta.is_dir() {
                    walk(root, &name, out)?;
                }
            } else if name.ends_with("/.creator/workspace-root.json") {
                // Older external projects kept their only manifest outside the profile.
                // A pointer alone cannot be exported without reading that external directory.
                check(exists(&entry.path().with_file_name("workspace.json"))?)?;
            }
        }
        Ok(())
    }
    let mut names = Vec::new();
    walk(root, "", &mut names)?;
    names.sort();
    Ok(names)
}
