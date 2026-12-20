//! Shell vocabulary, executable discovery and path semantics for PTY adapters.
use super::{DesktopPlatform, PlatformAdapter};
use codevalanche_process_supervisor::WINDOWS_COMMAND_PROMPT_FILE_NAME;
use std::path::{Path, PathBuf};

pub fn supported_shells(platform: DesktopPlatform) -> &'static [&'static str] {
    match platform {
        DesktopPlatform::MacOs | DesktopPlatform::Linux => &["zsh", "bash"],
        DesktopPlatform::Windows | DesktopPlatform::Other => &["powershell", "cmd", "git-bash"],
    }
}

pub fn default_shell(platform: DesktopPlatform) -> &'static str {
    match platform {
        DesktopPlatform::MacOs => "zsh",
        DesktopPlatform::Linux => "bash",
        DesktopPlatform::Windows | DesktopPlatform::Other => "powershell",
    }
}

pub fn invocation(shell: &str) -> (&'static str, &'static [&'static str]) {
    match shell {
        "powershell" => ("powershell.exe", &["-NoProfile"]),
        "cmd" => (WINDOWS_COMMAND_PROMPT_FILE_NAME, &["/d", "/q"]),
        "git-bash" => ("bash.exe", &["-l", "-i"]),
        "zsh" => ("/bin/zsh", &["-l"]),
        "bash" => ("/bin/bash", &["-l"]),
        _ => invocation(default_shell(DesktopPlatform::current())),
    }
}

pub fn host_executable_name() -> String {
    DesktopPlatform::current().executable_name("codevalanche-pty-host")
}

pub fn home_directory(env: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    match DesktopPlatform::current() {
        DesktopPlatform::Windows => env("USERPROFILE"),
        DesktopPlatform::MacOs | DesktopPlatform::Linux => env("HOME"),
        DesktopPlatform::Other => env("USERPROFILE").or_else(|| env("HOME")),
    }
}

pub use crate::launch::executable_file as shell_file_is_executable;

pub fn is_path_inside(platform: DesktopPlatform, root: &Path, candidate: &Path) -> bool {
    match platform {
        DesktopPlatform::MacOs | DesktopPlatform::Linux => candidate.starts_with(root),
        DesktopPlatform::Windows | DesktopPlatform::Other => {
            if root == candidate {
                return true;
            }
            let normalize = |path: &Path| {
                path.to_string_lossy()
                    .replace('/', "\\")
                    .trim_end_matches('\\')
                    .to_lowercase()
            };
            let root = normalize(root);
            let candidate = normalize(candidate);
            candidate
                .strip_prefix(&root)
                .is_some_and(|rest| rest.starts_with('\\'))
        }
    }
}

pub fn resolve_shell_executable(
    platform: DesktopPlatform,
    executable: &str,
    env: &dyn Fn(&str) -> Option<String>,
    is_executable: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    match platform {
        DesktopPlatform::MacOs | DesktopPlatform::Linux => {
            resolve_posix_shell_executable(executable, env, is_executable)
        }
        DesktopPlatform::Windows | DesktopPlatform::Other => {
            resolve_windows_shell_executable(executable, env, is_executable)
        }
    }
}

fn resolve_posix_shell_executable(
    executable: &str,
    env: &dyn Fn(&str) -> Option<String>,
    is_executable: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let name = match executable {
        "/bin/zsh" => "zsh",
        "/bin/bash" => "bash",
        _ => return None,
    };
    // Interpret the requested platform's paths even when the host uses drive
    // letters. A Windows path component cannot qualify a POSIX login shell.
    let configured = env("SHELL").and_then(|value| {
        let path = value.trim().trim_matches('"');
        (path.starts_with('/') && path.rsplit('/').next() == Some(name))
            .then(|| PathBuf::from(path))
    });
    let mut candidates = Vec::new();
    candidates.extend(configured);
    candidates.extend([
        PathBuf::from(format!("/bin/{name}")),
        PathBuf::from(format!("/usr/bin/{name}")),
    ]);
    if let Some(path) = env("PATH") {
        candidates.extend(
            path.split(':')
                .map(|directory| directory.trim().trim_matches('"'))
                .filter(|directory| directory.starts_with('/'))
                .map(|directory| {
                    PathBuf::from(format!("{}/{name}", directory.trim_end_matches('/')))
                }),
        );
    }
    candidates
        .into_iter()
        .find(|candidate| is_executable(candidate))
}

pub fn resolve_windows_shell_executable(
    executable: &str,
    env: &dyn Fn(&str) -> Option<String>,
    is_executable: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let var = |name: &str| {
        env(name)
            .map(|value| value.trim().trim_matches('"').to_owned())
            .filter(|value| !value.is_empty())
    };
    let under = |base: Option<String>, parts: &[&str]| {
        base.map(|base| {
            parts
                .iter()
                .fold(PathBuf::from(base), |path, part| path.join(part))
        })
    };
    let system_root = var("SystemRoot").or_else(|| var("windir"));
    let named = |path: &Path, file: &str| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(file))
    };
    let (candidates, on_path): (Vec<Option<PathBuf>>, &[&str]) = match executable {
        "powershell.exe" => (
            vec![
                under(
                    system_root.clone(),
                    &["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
                ),
                under(var("ProgramFiles"), &["PowerShell", "7", "pwsh.exe"]),
            ],
            &["powershell.exe", "pwsh.exe"],
        ),
        WINDOWS_COMMAND_PROMPT_FILE_NAME => (
            vec![
                // ComSpec only when it IS cmd: it is a user-settable variable,
                // and a governed shell is not whatever it happens to name.
                var("ComSpec")
                    .map(PathBuf::from)
                    .filter(|path| named(path, WINDOWS_COMMAND_PROMPT_FILE_NAME)),
                under(
                    system_root.clone(),
                    &["System32", WINDOWS_COMMAND_PROMPT_FILE_NAME],
                ),
            ],
            &[WINDOWS_COMMAND_PROMPT_FILE_NAME],
        ),
        "bash.exe" => (
            vec![
                under(var("ProgramFiles"), &["Git", "bin", "bash.exe"]),
                under(var("ProgramFiles(x86)"), &["Git", "bin", "bash.exe"]),
                under(var("LOCALAPPDATA"), &["Programs", "Git", "bin", "bash.exe"]),
            ],
            &["bash.exe"],
        ),
        _ => return None,
    };
    if let Some(found) = candidates
        .into_iter()
        .flatten()
        .find(|path| is_executable(path))
    {
        return Some(found);
    }
    // WSL's `bash.exe` launcher sits in System32; it is not Git Bash, and a
    // person who chose Git Bash must never be handed a Linux shell instead.
    let system32 = system_root
        .as_deref()
        .map(|root| Path::new(root).join("System32"));
    let is_wsl_launcher = |path: &Path| {
        executable == "bash.exe"
            && system32.as_deref().is_some_and(|system32| {
                path.parent().is_some_and(|parent| {
                    parent
                        .to_string_lossy()
                        .trim_end_matches(['\\', '/'])
                        .eq_ignore_ascii_case(&system32.to_string_lossy())
                })
            })
    };
    let path = var("PATH")?;
    for directory in path.split(';') {
        let directory = directory.trim().trim_matches('"');
        if directory.is_empty() {
            continue;
        }
        for command in on_path {
            let candidate = Path::new(directory).join(command);
            if !is_wsl_launcher(&candidate) && is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}
