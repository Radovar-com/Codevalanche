use std::path::{Path, PathBuf};

/// Caller supplies install identity so rehearsal and production stay separate.
/// Keep the Linux legacy dot-directory, including for existing credentials.
pub fn profile(
    platform: &str,
    app_data: Option<&str>,
    home: Option<&str>,
    name: &str,
    dot_name: &str,
) -> Option<PathBuf> {
    match platform {
        "windows" => app_data
            .filter(|value| !value.trim().is_empty())
            .map(|value| PathBuf::from(value).join(name)),
        "macos" => home.filter(|value| !value.trim().is_empty()).map(|value| {
            PathBuf::from(value)
                .join("Library/Application Support")
                .join(name)
        }),
        _ => home
            .filter(|value| !value.trim().is_empty())
            .map(|value| PathBuf::from(value).join(dot_name)),
    }
}

pub fn logs(profile: &Path) -> PathBuf {
    profile.join("logs")
}
pub fn cache(profile: &Path) -> PathBuf {
    profile.join("cache")
}

pub fn claude_native(home: &Path) -> PathBuf {
    home.join(".local")
        .join("bin")
        .join(crate::executable!("claude"))
}

pub fn env_order(key: &str) -> String {
    if crate::WINDOWS {
        key.to_uppercase()
    } else {
        key.to_owned()
    }
}

/// Preserve the desktop's search order. Version comparison belongs to the provider.
pub fn claude_locations<'a>(
    env: impl Fn(&str) -> Option<&'a str>,
    compare_versions: impl Fn(&str, &str) -> std::cmp::Ordering,
) -> Vec<PathBuf> {
    use std::fs;
    let mut paths = Vec::new();
    let home = if crate::WINDOWS {
        env("USERPROFILE")
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    };
    if let Some(home) = home.filter(|home| Path::new(home).is_absolute()) {
        paths.push(claude_native(Path::new(home)));
    }
    if crate::WINDOWS {
        if let Some(appdata) = env("APPDATA").filter(|path| Path::new(path).is_absolute()) {
            let appdata = Path::new(appdata);
            let versions = appdata.join("Claude/claude-code");
            let mut entries = fs::read_dir(&versions)
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .collect::<Vec<_>>();
            entries.sort_by(|left, right| {
                compare_versions(
                    &right.file_name().to_string_lossy(),
                    &left.file_name().to_string_lossy(),
                )
            });
            if let Some(path) = entries
                .iter()
                .map(|entry| entry.path().join("claude.exe"))
                .find(|path| path.is_file())
            {
                paths.push(path);
            }
            let anthropic = appdata.join("npm/node_modules/@anthropic-ai");
            let inner = anthropic
                .join("claude-code/node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe");
            paths.push(inner.clone());
            paths.push(appdata.join("npm/claude.cmd"));
            paths.push(appdata.join("npm/claude.exe"));
            paths.push(anthropic.join("claude-code/bin/claude.exe"));
            let direct = anthropic.join("claude-code-win32-x64/claude.exe");
            let nested = if direct.is_file() {
                Some(direct)
            } else if inner.is_file() {
                Some(inner)
            } else {
                fs::read_dir(&anthropic)
                    .into_iter()
                    .flatten()
                    .filter_map(Result::ok)
                    .filter(|entry| {
                        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                        let name = name.strip_prefix('.').unwrap_or(&name);
                        name.strip_prefix("claude-code").is_some_and(|tail| {
                            tail.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                        })
                    })
                    .map(|entry| {
                        entry
                            .path()
                            .join("node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe")
                    })
                    .find(|path| path.is_file())
            };
            if let Some(path) = nested {
                paths.push(path);
            }
        }
        if let Some(local) = env("LOCALAPPDATA").filter(|path| Path::new(path).is_absolute()) {
            paths.push(Path::new(local).join("Programs/claude/claude.exe"));
        }
    } else {
        paths.push(PathBuf::from("/usr/local/bin/claude"));
    }
    paths
}

pub use codevalanche_platform_core::{is_link_or_reparse, is_reparse, path_key};

/// Node's `path.isAbsolute` for the platform this process runs on.
pub fn node_is_absolute(value: &str) -> bool {
    if crate::WINDOWS {
        let bytes = value.as_bytes();
        value.starts_with('/')
            || value.starts_with('\\')
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && (bytes[2] == b'/' || bytes[2] == b'\\'))
    } else {
        value.starts_with('/')
    }
}
