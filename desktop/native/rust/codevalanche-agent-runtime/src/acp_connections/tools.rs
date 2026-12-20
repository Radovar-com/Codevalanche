//! The person's own tools on PATH (`resolveCodevalancheAbsoluteExecutableOnPath`):
//! the desktop ships no Node, so a package agent runs on their `node`, an install
//! uses their `npm`, and a uv agent uses their `uv`.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

fn lookup<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    env.iter()
        .find(|(key, _)| {
            if cfg!(windows) {
                key.eq_ignore_ascii_case(name)
            } else {
                key.as_str() == name
            }
        })
        .map(|(_, v)| v.as_str())
}
/// The first absolute regular file named `name` (with the platform's executable
/// suffixes) in `PATH`. Relative PATH entries are never searched.
pub fn on_path(name: &str, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let path = lookup(env, "PATH")?;
    let suffixes: Vec<String> = if cfg!(windows) {
        let ext = lookup(env, "PATHEXT").unwrap_or(".COM;.EXE;.BAT;.CMD");
        std::iter::once(String::new())
            .chain(
                ext.split(';')
                    .filter(|e| !e.is_empty())
                    .map(|e| e.to_lowercase()),
            )
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(std::ffi::OsStr::new(path)).filter(|dir| dir.is_absolute()) {
        for suffix in &suffixes {
            let candidate = dir.join(format!("{name}{suffix}"));
            if is_runnable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}
fn is_runnable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}
/// The person's `node` (`node.exe` on Windows).
pub fn user_node(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    on_path("node", env)
}
/// `resolveCodevalancheAcpPackageTools`: the npm CLI script beside the person's
/// `npm` (symlink resolved), and their `uv`.
pub struct PackageTools {
    pub node: Option<PathBuf>,
    pub npm_cli: Option<PathBuf>,
    pub uv: Option<PathBuf>,
}
pub fn package_tools(env: &BTreeMap<String, String>) -> PackageTools {
    let npm = on_path("npm", env);
    let candidate = npm.as_ref().and_then(|npm| {
        let resolved = std::fs::canonicalize(npm).unwrap_or_else(|_| npm.clone());
        if resolved.to_string_lossy().ends_with("npm-cli.js") {
            Some(resolved)
        } else {
            npm.parent().map(|dir| {
                dir.join("node_modules")
                    .join("npm")
                    .join("bin")
                    .join("npm-cli.js")
            })
        }
    });
    PackageTools {
        node: user_node(env),
        npm_cli: candidate.filter(|p| p.is_file()),
        uv: on_path("uv", env),
    }
}
