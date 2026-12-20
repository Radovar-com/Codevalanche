//! Append this workspace's bounded instructions and qualify their exact native exclusion.

use serde_json::{json, Value};
use std::io::Read;

pub(super) const MAX_WORKSPACE_AGENTS_MD_BYTES: usize = 32 * 1024;

/// Native discovery varies even on the same CLI. Keep our bounded copy.
/// Only a complete, simple document can replace its own native loading:
/// excluding a file with an @import would also drop the imported rules.
pub(crate) fn apply_workspace_agents_md_to_claude(
    options: &mut Value,
    workspace_root: impl AsRef<std::path::Path>,
) -> Option<String> {
    let root = workspace_root.as_ref();
    if root.as_os_str().is_empty() || options["restrictedVoiceDialogue"] == true {
        return None;
    }
    let path = root.join("AGENTS.md");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_WORKSPACE_AGENTS_MD_BYTES as u64 {
        return None;
    }
    let mut raw = Vec::new();
    std::fs::File::open(&path)
        .ok()?
        .take(MAX_WORKSPACE_AGENTS_MD_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() > MAX_WORKSPACE_AGENTS_MD_BYTES {
        return None;
    }
    let decoded = String::from_utf8_lossy(&raw);
    let body = decoded.trim();
    if body.is_empty() {
        return None;
    }
    let section = format!("# Project instructions (AGENTS.md)\n\n{body}");
    let existing = options["appendSystemPrompt"]
        .as_str()
        .map(str::trim)
        .unwrap_or("");
    let combined = if existing.is_empty() {
        section
    } else {
        format!("{existing}\n\n{section}")
    };
    options["appendSystemPrompt"] = json!(combined);
    if !cfg!(windows)
        || options["repositorySettingsTrusted"] != true
        || meta.len() != raw.len() as u64
        || body.contains(['@', '\0'])
        || std::str::from_utf8(&raw).is_err()
    {
        return None;
    }
    // A Windows drive path, never a network share, a glob or a redirected folder.
    let literal = agents_literal_path(path.to_str()?)?;
    let actual = agents_literal_path(path.canonicalize().ok()?.to_str()?)?;
    literal.eq_ignore_ascii_case(&actual).then_some(literal)
}

pub(super) fn agents_literal_path(path: &str) -> Option<String> {
    let normalized = path
        .strip_prefix(r"\\?\")
        .unwrap_or(path)
        .replace('\\', "/");
    if !normalized.as_bytes().first()?.is_ascii_alphabetic() || normalized.get(1..3)? != ":/" {
        return None;
    }
    for part in normalized[3..].split('/') {
        if part.is_empty()
            || part.ends_with(['.', ' '])
            || part
                .chars()
                .any(|c| c.is_control() || "*?[]{}()!|:<>\"".contains(c))
        {
            return None;
        }
    }
    Some(normalized)
}
