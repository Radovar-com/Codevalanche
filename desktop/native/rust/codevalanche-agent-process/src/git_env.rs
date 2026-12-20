//! Git in every agent process (Maintainer, 14 Nov 2026, 1.1.69.2), shared by the
//! agent runtime and the in-process DeepSeek harness's tool children.
//!
//! n10 NATIV (Maintainer, 15 Nov 2026): git runs as in the agent's own CLI. The app
//! puts no guard in front of it and blocks no push; a push asks only where the
//! harness's own permission mode asks.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Maintainer, 14 Nov 2026 (1.1.69.2): an agent's `git push` opened a Git sign-in
/// window on the owner's screen. In every agent process git never shows a
/// credential prompt or window; it fails instead.
pub fn no_git_sign_in_window(env: &mut BTreeMap<String, String>) {
    env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    env.insert("GCM_INTERACTIVE".into(), "Never".into());
}

fn env_ci<'a>(env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

fn is_abs_non_empty(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && Path::new(trimmed).is_absolute()
}

fn remove_ci(env: &mut BTreeMap<String, String>, key: &str) {
    env.retain(|k, _| !k.eq_ignore_ascii_case(key));
}

/// 1.1.79.2: on Windows, PowerShell 5.1 writes `Microsoft\Windows\PowerShell\ModuleAnalysisCache`
/// into the current working directory (the project folder -> false "Created: 4" in Turn changes)
/// whenever `LOCALAPPDATA` is missing, empty, or relative. Guarantee an absolute `LOCALAPPDATA`,
/// `APPDATA`, and `PSModuleAnalysisCachePath` outside the project folder.
pub fn ensure_windows_shell_cache_env(env: &mut BTreeMap<String, String>) {
    if !cfg!(windows) {
        return;
    }
    let home = env_ci(env, "USERPROFILE")
        .or_else(|| env_ci(env, "HOME"))
        .filter(|v| is_abs_non_empty(v))
        .map(PathBuf::from);
    let local_app_data = match env_ci(env, "LOCALAPPDATA").filter(|v| is_abs_non_empty(v)) {
        Some(existing) => PathBuf::from(existing.trim()),
        None => {
            let derived = home
                .as_ref()
                .map(|h| h.join("AppData").join("Local"))
                .or_else(|| std::env::var("LOCALAPPDATA").ok().filter(|v| is_abs_non_empty(v)).map(PathBuf::from))
                .or_else(|| {
                    env_ci(env, "TEMP")
                        .or_else(|| env_ci(env, "TMP"))
                        .filter(|v| is_abs_non_empty(v))
                        .map(|t| PathBuf::from(t.trim()).join("codevalanche-localappdata"))
                })
                .unwrap_or_else(|| std::env::temp_dir().join("codevalanche-localappdata"));
            let _ = std::fs::create_dir_all(&derived);
            remove_ci(env, "LOCALAPPDATA");
            env.insert("LOCALAPPDATA".into(), derived.to_string_lossy().into_owned());
            derived
        }
    };
    if !env_ci(env, "APPDATA").is_some_and(is_abs_non_empty) {
        let roaming = home
            .as_ref()
            .map(|h| h.join("AppData").join("Roaming"))
            .or_else(|| std::env::var("APPDATA").ok().filter(|v| is_abs_non_empty(v)).map(PathBuf::from))
            .unwrap_or_else(|| {
                local_app_data
                    .parent()
                    .map(|p| p.join("Roaming"))
                    .unwrap_or_else(|| local_app_data.join("Roaming"))
            });
        let _ = std::fs::create_dir_all(&roaming);
        remove_ci(env, "APPDATA");
        env.insert("APPDATA".into(), roaming.to_string_lossy().into_owned());
    }
    if !env_ci(env, "PSModuleAnalysisCachePath").is_some_and(is_abs_non_empty) {
        let ps_cache = local_app_data
            .join("Microsoft")
            .join("Windows")
            .join("PowerShell")
            .join("ModuleAnalysisCache");
        remove_ci(env, "PSModuleAnalysisCachePath");
        env.insert(
            "PSModuleAnalysisCachePath".into(),
            ps_cache.to_string_lossy().into_owned(),
        );
    }
}
