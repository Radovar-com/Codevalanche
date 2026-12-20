//! Official legacy Claude npm launcher, not application JavaScript delegation.
//! A Claude that exists only as an npm package runs through the person's own `claude` shim, which
//! brings the person's own Node; nothing of this application's Node is involved.
//! Source: codevalancheDesktopClaudeCliAuth.ts Windows candidates and
//! codevalancheDesktopClaudeCliAuthProcess.ts fixed auth launch plan.
use super::profiles::plain_path;
use crate::storage;
use std::{
    fs,
    path::{Path, PathBuf},
};
pub(super) struct Launch {
    pub program: PathBuf,
    /// Files the launch depends on without passing them as arguments (the package entry behind a shim).
    pub bound: Vec<PathBuf>,
    pub leases: Vec<fs::File>,
}
fn lease(path: &Path) -> Option<fs::File> {
    if !path.is_absolute() || !plain_path(path) || !path.is_file() {
        return None;
    }
    codevalanche_engine_control::artifact_lease::open_immutable_read(path).ok()
}
fn target(parent: &Path, quoted: &str) -> Option<PathBuf> {
    let quoted = quoted.trim();
    let lower = quoted.to_ascii_lowercase();
    let relative = if lower.starts_with("%~dp0") {
        &quoted[5..]
    } else if lower.starts_with("%dp0%") {
        &quoted[5..]
    } else {
        return None;
    };
    let relative = relative.trim_start_matches(['\\', '/']);
    if relative.contains('%') || relative.contains(['\r', '\n', '\0']) {
        return None;
    }
    Some(parent.join(relative).components().collect())
}
pub(super) fn resolve(shim: &Path) -> Option<Launch> {
    let parent = shim.parent()?;
    let bytes = storage::read_bytes(shim, 64 * 1024).ok()??;
    let text = std::str::from_utf8(&bytes).ok()?;
    let quoted = text
        .split('"')
        .skip(1)
        .step_by(2)
        .filter_map(|part| target(parent, part))
        .collect::<Vec<_>>();
    // Native shims execute their declared native target directly, without cmd.exe.
    if let Some(program) = quoted.iter().find(|path| {
        path.file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("claude.exe"))
    }) {
        let held = lease(program)?;
        return Some(Launch {
            program: program.clone(),
            bound: Vec::new(),
            leases: vec![held],
        });
    }
    let script = quoted
        .iter()
        .find(|path| path.file_name().is_some_and(|name| name == "cli.js"))?;
    let package = script.parent()?;
    let manifest = package.join("package.json");
    let held_manifest = lease(&manifest)?;
    let document = storage::read_json(&manifest).ok()??;
    if document["name"] != "@anthropic-ai/claude-code"
        || document["version"].as_str().is_none_or(str::is_empty)
        || !(document["bin"]["claude"] == "cli.js" || document["bin"] == "cli.js")
    {
        return None;
    }
    // Modern packages behind the same npm shim already contain a native image.
    for path in [
        package.join("node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe"),
        parent.join("node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe"),
        package.join("bin/claude.exe"),
    ] {
        if let Some(held) = lease(&path) {
            return Some(Launch {
                program: path.components().collect(),
                bound: Vec::new(),
                leases: vec![held_manifest, held],
            });
        }
    }
    // Only an npm package: the person's own shim launches it, exactly as their terminal would.
    let held_shim = lease(shim)?;
    let held_script = lease(script)?;
    Some(Launch {
        program: shim.to_path_buf(),
        bound: vec![script.clone()],
        leases: vec![held_manifest, held_shim, held_script],
    })
}
