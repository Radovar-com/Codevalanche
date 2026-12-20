//! Final native harness environment policy. Unknown owner values stay intact.
use crate::Context;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
const POLICY: &str = include_str!("shipped-environment-policy.json");
pub const PROVIDER_CREDENTIALS: [&str; 17] = [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "DEEPSEEK_API_KEY",
    "XAI_API_KEY",
    "GROK_API_KEY",
    "ZAI_API_KEY",
    "MOONSHOT_API_KEY",
    "META_API_KEY",
    "CODEX_LOCAL_API_KEY",
    "DSH_MODEL_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_MESSAGING_TOKEN",
];
pub fn scrub_qa_provider_environment(environment: &mut BTreeMap<String, String>) {
    environment.retain(|name, _| {
        !PROVIDER_CREDENTIALS.iter().any(|key| name.eq_ignore_ascii_case(key))
            && !name.eq_ignore_ascii_case(super::codex_home::RUN_AUTH_SOURCE_HOME)
    });
}

pub fn harness_environment(ctx: &Context) -> BTreeMap<String, String> {
    harness_from(&ctx.env)
}
fn harness_from(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let marker = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";
    let pending = source.keys().any(|k| k.eq_ignore_ascii_case(marker));
    let delta = source
        .iter()
        .find(|(k, v)| k.eq_ignore_ascii_case(marker) && !v.is_empty())
        .and_then(|(_, v)| crate::json_compat::from_str(v).ok())
        .filter(|v| v["v"] == 1 && (v["original"].is_object() || v["original"].is_array()));
    let app_keys = delta
        .as_ref()
        .and_then(|v| v["added"].as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(|s| {
                    if cfg!(windows) {
                        s.to_ascii_uppercase()
                    } else {
                        s.to_string()
                    }
                })
                .collect::<BTreeSet<_>>()
        })
        .unwrap_or_default();
    let mut result = BTreeMap::new();
    let mut seen = BTreeMap::<String, String>::new();
    for (key, value) in source {
        let name = key.to_ascii_uppercase();
        if [
            "CODEVALANCHE_",
            "CREATOR_",
            "AI_USAGE_",
            "NEXT_PUBLIC_CODEVALANCHE_",
            "NEXT_PRIVATE_",
            "__NEXT",
        ]
        .iter()
        .any(|p| name.starts_with(p))
            || [
                "NEXT_RUNTIME",
                "TURBOPACK",
                "TURBOPACK_ROOT",
                "NODE_OPTIONS",
                "NODE_REPL_EXTERNAL_MODULE",
                "ELECTRON_RUN_AS_NODE",
                "CLAUDE_CODE_MESSAGING_TOKEN",
            ]
            .contains(&name.as_str())
            || pending && ["NODE_ENV", "PORT", "HOSTNAME"].contains(&name.as_str())
            || PROVIDER_CREDENTIALS.contains(&if cfg!(windows) {
                name.as_str()
            } else {
                key.as_str()
            }) && app_keys.contains(if cfg!(windows) { &name } else { key })
        {
            continue;
        }
        if cfg!(windows) {
            if let Some(kept) = seen.get(&name) {
                if kept == &name || key != &name {
                    continue;
                }
                result.remove(kept);
            }
        }
        result.insert(key.clone(), value.clone());
        seen.insert(name, key.clone());
    }
    result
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
pub fn claude_auth_environment(ctx: &Context) -> BTreeMap<String, String> {
    let policy: Value =
        crate::json_compat::from_str(POLICY).expect("shipped environment declarations");
    let denied = policy["authProviderKeys"].as_array().unwrap();
    let mut base = safe_os_environment(ctx);
    base.retain(|key, _| {
        let name = key.to_ascii_uppercase();
        !["CLAUDE_CODE_OAUTH_TOKEN", "NODE_OPTIONS"].contains(&name.as_str())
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
    env.retain(|key, _| !key.eq_ignore_ascii_case("ELECTRON_RUN_AS_NODE"));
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
