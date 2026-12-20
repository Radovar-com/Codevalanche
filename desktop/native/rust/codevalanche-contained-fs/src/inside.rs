//! A read-only "is this file inside the project?" judgement for callers that take a
//! path the agent named (the wake monitor's `monitor_start`), where the file need not
//! exist yet. Judged on real paths: the nearest existing ancestor is canonicalised
//! and the rest is appended, so a link inside the project cannot point outside it.
//!
//! P23 (execution 36): an ancestor that EXISTS but cannot be canonicalised is a
//! dangling link (a symlink or junction whose target is missing today) or an
//! unreadable entry. The judgement used to skip it as "not there yet", so
//! `<root>/dangling-junction/app.log` was accepted and became an outside file
//! the moment the junction's target was created. It is now refused.

use std::path::{Component, Path, PathBuf};

fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The real location of `path`: its nearest existing ancestor canonicalised, plus
/// the rest. `None` when an ancestor exists but cannot be resolved.
fn real_nearest(path: &Path) -> Option<PathBuf> {
    let mut rest = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(real) = std::fs::canonicalize(&current) {
            let mut out = real;
            for part in rest.iter().rev() {
                out.push(part);
            }
            return Some(out);
        }
        if std::fs::symlink_metadata(&current).is_ok() {
            return None;
        }
        let parent = current.parent()?.to_path_buf();
        if let Some(name) = current.file_name() {
            rest.push(name.to_owned());
        }
        current = parent;
    }
}

/// The real path of `target` (absolute, or relative to `workspace_root`) when it
/// lies strictly inside the real `workspace_root`; `None` otherwise, and for the
/// root itself.
pub fn resolve_inside_real(workspace_root: &str, target: &str) -> Option<String> {
    let root = Path::new(workspace_root);
    if !root.is_absolute() {
        return None;
    }
    let root_real = real_nearest(&lexical(root))?;
    let candidate = if Path::new(target).is_absolute() {
        lexical(Path::new(target))
    } else {
        lexical(&root.join(target))
    };
    let real = real_nearest(&candidate)?;
    let relative = real.strip_prefix(&root_real).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    Some(real.to_string_lossy().into_owned())
}
