//! Pi from the person's own install. The desktop ships no Node and installs no
//! npm package for Pi: a Pi the person installed themselves (`npm install -g
//! @earendil-works/pi-coding-agent`) is found on their `PATH`, its entry script
//! is pinned by hash, and it runs on their own `node`. Without it Pi is not
//! offered at all (there is no install control that would need a Node).
//!
//! Whatever version the person has installed is accepted: the script is still
//! pinned by hash, so a change to it after the connection was made is caught.
use crate::acp_connections::{policy::PI_NAME, tools};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub const NAME: &str = PI_NAME;
/// n10 NATIV (Pi V3 N2): Pi in RPC mode, with its own "do not ask"; it loads its
/// extensions, MCP, skills, prompt templates and context files as in its CLI.
pub const ARGS: [&str; 3] = ["--mode", "rpc", "--no-approve"];
/// What a connection stored before N2 still names; left out of every launch.
pub const RETIRED_ARGS: [&str; 6] = ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files"];

pub struct UserPi {
    pub node: PathBuf,
    /// The package's entry script, a real path.
    pub script: PathBuf,
    /// The version in the package's own `package.json`.
    pub version: String,
}

fn is_script(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "js" | "mjs" | "cjs"))
}
fn read_json(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}
/// The entry script a package folder names and its version, when it is Pi.
fn entry(package: &Path) -> Option<(PathBuf, String)> {
    let metadata = read_json(&package.join("package.json"))?;
    let version = metadata["version"].as_str().filter(|v| !v.is_empty())?.to_owned();
    if metadata["name"] != NAME {
        return None;
    }
    let bins: Vec<&str> = match &metadata["bin"] {
        Value::String(bin) => vec![bin.as_str()],
        Value::Object(map) => map.values().filter_map(Value::as_str).collect(),
        _ => return None,
    };
    let unique: std::collections::BTreeSet<&&str> = bins.iter().collect();
    if unique.len() != 1 {
        return None;
    }
    let script = super::archive_path(package, bins[0]).ok()?;
    let script = std::fs::canonicalize(script).ok()?;
    (script.is_file() && is_script(&script) && script.starts_with(std::fs::canonicalize(package).ok()?)).then_some((script, version))
}
/// The package folder a `pi` on `PATH` belongs to: the one its link resolves into
/// (a unix global install), or the `node_modules` beside it (a Windows shim).
fn package_of(pi: &Path) -> Option<PathBuf> {
    let resolved = std::fs::canonicalize(pi).ok()?;
    for ancestor in resolved.ancestors().skip(1).take(6) {
        if read_json(&ancestor.join("package.json")).is_some_and(|m| m["name"] == NAME) {
            return Some(ancestor.to_path_buf());
        }
    }
    let beside = pi.parent()?.join("node_modules").join("@earendil-works").join("pi-coding-agent");
    beside.join("package.json").is_file().then_some(beside)
}
/// The person's own Pi, at the version they installed, and their `node` to run it.
pub fn locate(env: &BTreeMap<String, String>) -> Option<UserPi> {
    let node = tools::user_node(env).filter(|n| n.is_absolute())?;
    let pi = tools::on_path("pi", env)?;
    let (script, version) = entry(&package_of(&pi)?)?;
    Some(UserPi { node, script, version })
}

/// The `installation` record of a user-owned Pi: the script is pinned by hash.
pub fn installation(found: &UserPi) -> Result<Value, String> {
    let bytes = std::fs::read(&found.script).map_err(|_| "acp_installation_changed".to_owned())?;
    let sha: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let args: Vec<String> = std::iter::once(text(&found.script)).chain(ARGS.iter().map(|a| (*a).to_owned())).collect();
    Ok(json!({
        "schemaVersion": 1, "command": text(&found.node), "args": args, "agentId": "pi", "version": found.version,
        "executableSha256": sha, "distribution": "user", "source": format!("{NAME}@{}", found.version), "integrity": "user_install",
    }))
}
