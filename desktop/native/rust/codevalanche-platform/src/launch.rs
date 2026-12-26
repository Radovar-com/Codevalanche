use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    process::Command,
};

pub fn executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        rustix::fs::access(path, rustix::fs::Access::EXEC_OK).is_ok()
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// For callers using output/status or configuring a child before sending it
/// to the supervisor. Do not apply to a command with custom creation flags.
pub fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// For a child started in a cleared environment that opens the desktop keyring:
/// on Linux it is reached over the session bus, so only where that bus is comes
/// back.
pub fn pass_session_bus(command: &mut Command, read: impl Fn(&str) -> Option<std::ffi::OsString>) {
    if cfg!(target_os = "linux") {
        for name in ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] {
            if let Some(value) = read(name) {
                command.env(name, value);
            }
        }
    }
}

// ACP uses bare names first. Provider discovery below gives binaries priority
// over batch shims. These two historical policies are deliberately distinct.
/// `resolveCodevalancheAbsoluteExecutableOnPath(command, env)`.
pub fn executable_on_path(
    command: &str,
    path: Option<&str>,
    path_ext: Option<&str>,
    windows: bool,
) -> Option<PathBuf> {
    let suffixes: Vec<String> = if !windows || Path::new(command).extension().is_some() {
        vec![String::new()]
    } else {
        std::iter::once(String::new())
            .chain(
                path_ext
                    .filter(|s| !s.is_empty())
                    .unwrap_or(".COM;.EXE;.BAT;.CMD")
                    .split(';')
                    .map(str::to_owned),
            )
            .collect()
    };
    let separator = if windows { ';' } else { ':' };
    for directory in path.unwrap_or_default().split(separator) {
        let directory = directory.trim();
        let directory = directory
            .strip_prefix('"')
            .and_then(|d| d.strip_suffix('"'))
            .unwrap_or(directory);
        let absolute = if windows {
            let b = directory.as_bytes();
            directory.starts_with("\\\\")
                || (b.len() >= 3
                    && b[0].is_ascii_alphabetic()
                    && b[1] == b':'
                    && (b[2] == b'\\' || b[2] == b'/'))
        } else {
            directory.starts_with('/')
        };
        if !absolute {
            continue;
        }
        for suffix in &suffixes {
            let candidate = Path::new(directory).join(format!("{command}{suffix}"));
            let usable = if windows {
                candidate.is_file()
            } else {
                executable_file(&candidate)
            };
            if usable {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn executable_names(
    command: &str,
    windows: bool,
    env: &BTreeMap<String, String>,
) -> Vec<String> {
    if !windows
        || command
            .rsplit(['/', '\\'])
            .next()
            .is_some_and(|part| part.contains('.'))
    {
        return vec![command.to_owned()];
    }
    let configured = env
        .get("PATHEXT")
        .or_else(|| env.get("PathExt"))
        .map(String::as_str)
        .unwrap_or(".COM;.EXE;.BAT;.CMD");
    let mut unique = BTreeSet::new();
    let mut extensions: Vec<String> = configured
        .split(';')
        .filter_map(|raw| {
            let value = raw.trim().to_ascii_lowercase();
            if value.is_empty() {
                return None;
            }
            let value = if value.starts_with('.') {
                value
            } else {
                format!(".{value}")
            };
            unique.insert(value.clone()).then_some(value)
        })
        .collect();
    extensions.sort_by_key(|extension| match extension.as_str() {
        ".exe" | ".com" => 0,
        ".cmd" | ".bat" => 2,
        _ => 1,
    });
    extensions
        .into_iter()
        .map(|extension| format!("{command}{extension}"))
        .collect()
}

/// `existsSync && isFile`: a link to a file counts (npm's global launcher is one).
pub fn usable(path: &Path) -> bool {
    path.is_absolute() && path.is_file()
}
fn path_directories<'a>(env: &impl Fn(&str) -> Option<&'a str>) -> Vec<PathBuf> {
    env("PATH")
        .or_else(|| env("Path"))
        .or_else(|| env("path"))
        .into_iter()
        .flat_map(|path| std::env::split_paths(std::ffi::OsStr::new(path)).collect::<Vec<_>>())
        .filter(|directory| directory.is_absolute())
        .collect()
}
/// `resolveCommandOnPath`: a Windows search also tries the launcher extensions.
pub fn on_path<'a>(env: impl Fn(&str) -> Option<&'a str>, command: &str) -> Option<PathBuf> {
    let extensions: &[&str] = if crate::WINDOWS {
        &["", ".cmd", ".exe", ".bat"]
    } else {
        &[""]
    };
    path_directories(&env).into_iter().find_map(|directory| {
        extensions
            .iter()
            .map(|extension| directory.join(format!("{command}{extension}")))
            .find(|candidate| usable(candidate))
    })
}

pub fn npm_global<'a>(env: impl Fn(&str) -> Option<&'a str>, cli_id: &str) -> Option<PathBuf> {
    let mut globals = Vec::new();
    if crate::WINDOWS {
        if let Some(appdata) = env("APPDATA").filter(|value| !value.is_empty()) {
            globals.push(Path::new(appdata).join("npm"));
        }
    }
    for key in ["npm_config_prefix", "NPM_CONFIG_PREFIX"] {
        if let Some(prefix) = env(key).filter(|value| Path::new(value).is_absolute()) {
            globals.push(if crate::WINDOWS {
                PathBuf::from(prefix)
            } else {
                Path::new(prefix).join("bin")
            });
        }
    }
    let names: Vec<String> = if crate::WINDOWS {
        vec![format!("{cli_id}.cmd"), format!("{cli_id}.exe")]
    } else {
        vec![cli_id.to_owned()]
    };
    for directory in globals {
        if let Some(found) = names
            .iter()
            .map(|name| directory.join(name))
            .find(|candidate| usable(candidate))
        {
            return Some(found);
        }
    }
    None
}

pub fn prepare_background_group(command: &mut Command) {
    hide_console(command);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
}

const HOST_ENV_ALLOW_LIST: &[&str] = &["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"];

/// Power and safe reset share exactly this restricted host environment.
pub fn restricted_host_env(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    if !cfg!(windows) {
        return BTreeMap::new();
    }
    let mut env = BTreeMap::new();
    for name in HOST_ENV_ALLOW_LIST {
        let found = source
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone());
        if let Some(value) = found.filter(|value| !value.is_empty()) {
            env.insert((*name).to_owned(), value);
        }
    }
    env
}

#[cfg(test)]
mod host_environment_tests {
    use super::*;

    #[test]
    fn only_nonempty_windows_host_variables_are_forwarded_with_canonical_names() {
        let input = BTreeMap::from([
            ("SYSTEMROOT".to_owned(), "synthetic-root".to_owned()),
            ("temp".to_owned(), "synthetic-temp".to_owned()),
            ("TMP".to_owned(), String::new()),
            ("PATH".to_owned(), "excluded".to_owned()),
            ("OTHER".to_owned(), "excluded".to_owned()),
        ]);
        let expected = if cfg!(windows) {
            BTreeMap::from([
                ("SystemRoot".to_owned(), "synthetic-root".to_owned()),
                ("TEMP".to_owned(), "synthetic-temp".to_owned()),
            ])
        } else {
            BTreeMap::new()
        };
        assert_eq!(restricted_host_env(&input), expected);
    }
}
