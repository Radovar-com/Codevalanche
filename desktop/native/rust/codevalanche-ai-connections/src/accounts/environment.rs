//! Final native harness environment policy. Unknown owner values stay intact.
use crate::Context;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
const POLICY: &str = include_str!("shipped-environment-policy.json");
pub use codevalanche_local_ai::harness_environment::{harness_environment, PROVIDER_CREDENTIALS};
use codevalanche_local_ai::harness_environment::{app_provided, harness_from};
pub fn scrub_qa_provider_environment(environment: &mut BTreeMap<String, String>) {
    environment.retain(|name, _| {
        !PROVIDER_CREDENTIALS.iter().any(|key| name.eq_ignore_ascii_case(key))
            && !name.eq_ignore_ascii_case(super::codex_home::RUN_AUTH_SOURCE_HOME)
    });
}

pub fn safe_os_environment(ctx: &Context) -> BTreeMap<String, String> {
    safe_os_from(&ctx.env)
}
/// `createSafeCodevalancheDesktopOsEnv` over any environment: the reviewed
/// control-plane secrets and the update credential family withheld.
pub fn safe_os_from(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let policy: Value =
        crate::json_compat::from_str(POLICY).expect("shipped environment declarations");
    let denied = policy["safeOsDenied"].as_array().unwrap();
    env.iter()
        .filter(|(key, _)| {
            let name = key.to_ascii_uppercase();
            !denied.iter().any(|v| v.as_str() == Some(name.as_str()))
                && !((name.starts_with("CODEVALANCHE_DESKTOP_UPDATE")
                    || name.starts_with("CREATOR_DESKTOP_UPDATE"))
                    && ["_TOKEN", "_PAT", "_SECRET", "_AUTHORIZATION"]
                        .iter()
                        .any(|s| name.ends_with(s)))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}
/// A subscription probe and a subscription turn must use the same sign-in.
pub fn claude_subscription_override(key: &str) -> bool {
    ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]
        .iter()
        .any(|name| key.eq_ignore_ascii_case(name))
}

/// `ANTHROPIC_BASE_URL` sends every request to a server the person chose, with
/// whatever credential is left. Taking away the credential they set for that
/// server would make Claude Code send it their subscription sign-in instead.
/// The address may also stand in the `env` of Claude Code's own settings.
pub fn claude_own_gateway(env: &BTreeMap<String, String>) -> bool {
    let named = |name: &str| {
        env.iter().find(|(key, value)| key.eq_ignore_ascii_case(name) && !value.trim().is_empty()).map(|(_, value)| value.as_str())
    };
    if named("ANTHROPIC_BASE_URL").is_some() {
        return true;
    }
    let home = named("CLAUDE_CONFIG_DIR").map(std::path::PathBuf::from).or_else(|| {
        named(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(|home| std::path::Path::new(home).join(".claude"))
    });
    let file = crate::feed::default_run::settings_files("claude-code").0.first();
    home.zip(file).and_then(|(home, file)| std::fs::read_to_string(home.join(file)).ok())
        .and_then(|text| crate::json_compat::from_str(text.trim_start_matches('\u{feff}')).ok())
        .is_some_and(|settings: Value| settings["env"]["ANTHROPIC_BASE_URL"].as_str().is_some_and(|value| !value.trim().is_empty()))
}

pub fn claude_auth_environment(ctx: &Context) -> BTreeMap<String, String> {
    let policy: Value =
        crate::json_compat::from_str(POLICY).expect("shipped environment declarations");
    let denied = policy["authProviderKeys"].as_array().unwrap();
    let mut base = safe_os_environment(ctx);
    let gateway = claude_own_gateway(&base);
    base.retain(|key, _| {
        let name = key.to_ascii_uppercase();
        (!claude_subscription_override(key) || gateway && name == "ANTHROPIC_AUTH_TOKEN") && name != "NODE_OPTIONS"
            && !denied.iter().any(|v| v.as_str() == Some(name.as_str()))
    });
    harness_from(&base)
}
pub fn codex_command_environment(
    ctx: &Context,
    executable: &std::path::Path,
) -> BTreeMap<String, String> {
    let mut env = safe_os_environment(ctx);
    if super::codex_home::is_qa_profile(ctx) {
        scrub_qa_provider_environment(&mut env);
    }
    // A key the person exported stays; one the app loaded from its store is
    // not Codex's, for its status and sign-in as for its runs.
    let app_provided = app_provided(&ctx.env);
    env.retain(|key, _| !key.eq_ignore_ascii_case("ELECTRON_RUN_AS_NODE") && !app_provided(key));
    env.insert(
        "NODE_ENV".into(),
        ctx.env("NODE_ENV")
            .filter(|value| !value.is_empty())
            .unwrap_or("production")
            .to_string(),
    );
    let parts = executable.components().collect::<Vec<_>>();
    let target = parts
        .iter()
        .rposition(|part| part.as_os_str() == "bin")
        .filter(|index| {
            parts.get(index + 1).is_some_and(|part| {
                part.as_os_str()
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .starts_with("codex")
            })
        })
        .or_else(|| {
            parts
                .iter()
                .rposition(|part| part.as_os_str() == "codex")
                .filter(|index| {
                    parts.get(index + 1).is_some_and(|part| {
                        part.as_os_str()
                            .to_string_lossy()
                            .to_ascii_lowercase()
                            .starts_with("codex")
                    })
                })
        });
    if let Some(index) = target {
        let root = parts[..index].iter().collect::<std::path::PathBuf>();
        if let Some(path) = [root.join("codex-path"), root.join("path")]
            .into_iter()
            .find(|path| path.exists())
        {
            let key = env
                .keys()
                .find(|key| key.eq_ignore_ascii_case("PATH"))
                .cloned()
                .unwrap_or_else(|| "PATH".into());
            let old = env.get(&key).filter(|value| !value.is_empty());
            let value = old
                .map(|old| {
                    format!(
                        "{}{}{old}",
                        path.display(),
                        if cfg!(windows) { ';' } else { ':' }
                    )
                })
                .unwrap_or_else(|| path.display().to_string());
            env.insert(key, value);
        }
    }
    env.insert("CODEX_MANAGED_BY_NPM".into(), "1".into());
    let mut current = ctx.user_data.as_path();
    loop {
        let script = current.join("node_modules/@openai/codex/bin/codex.js");
        if script.exists() {
            if let Some(root) = script.parent().and_then(std::path::Path::parent) {
                env.insert(
                    "CODEX_MANAGED_PACKAGE_ROOT".into(),
                    root.components()
                        .collect::<std::path::PathBuf>()
                        .display()
                        .to_string(),
                );
            }
            break;
        }
        let Some(parent) = current.parent() else {
            break;
        };
        current = parent;
    }
    if cfg!(windows) {
        let keys = env.keys().cloned().collect::<Vec<_>>();
        let mut seen = BTreeSet::new();
        for key in keys {
            let name = key.to_ascii_uppercase();
            if !seen.insert(name) {
                env.remove(&key);
            }
        }
    }
    env
}
pub fn codex_login_environment(
    ctx: &Context,
    executable: &std::path::Path,
) -> BTreeMap<String, String> {
    let mut env = codex_command_environment(ctx, executable);
    env.retain(|key, _| {
        ![
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "NODE_OPTIONS",
            "NPM_CONFIG_USERCONFIG",
            "CODEVALANCHE_DESKTOP_CODEX_HOME",
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
            "CODEX_HOME",
        ]
        .contains(&key.to_ascii_uppercase().as_str())
    });
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    /// V16: OpenRouter and Groq were stored by the app and missing here, so
    /// their keys reached Codex's settings process and the sign-in processes.
    #[test]
    fn every_key_the_app_stores_is_known_as_a_credential() {
        for (_, name) in crate::native_custody::secrets_store::PROVIDER_ENV_VARS {
            assert!(PROVIDER_CREDENTIALS.contains(name), "{name}");
        }
    }

    /// A program started with `ctx.env` whole has the app's secrets.
    #[test]
    fn no_program_is_started_with_the_apps_whole_environment() {
        fn walk(dir: &std::path::Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, found);
                } else if path.extension().is_some_and(|e| e == "rs") && path != std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/accounts/environment.rs") {
                    let source = std::fs::read_to_string(&path).unwrap();
                    found.extend(source.lines().filter(|line| line.contains("envs(&ctx.env)") || line.contains("envs(ctx.env")).map(|line| format!("{}: {}", path.display(), line.trim())));
                }
            }
        }
        let mut found = Vec::new();
        walk(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut found);
        for owner in ["../codevalanche-local-ai/src", "../codevalanche-ai-transport/src"] {
            walk(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(owner), &mut found);
        }
        assert!(found.is_empty(), "{}", found.join("\n"));
    }
}
