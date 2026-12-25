//! Environment passed to a native harness or a runtime pack extractor.
use crate::Context;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub const PROVIDER_CREDENTIALS: [&str; 19] = [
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
    "OPENROUTER_API_KEY",
    "GROQ_API_KEY",
];

pub fn harness_environment(ctx: &Context) -> BTreeMap<String, String> {
    harness_from(&ctx.env)
}
const DELTA: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";
/// Whether `key` is a provider key the shell declares it put in itself.
pub fn app_provided(source: &BTreeMap<String, String>) -> impl Fn(&str) -> bool {
    let delta = source
        .iter()
        .find(|(k, v)| k.eq_ignore_ascii_case(DELTA) && !v.is_empty())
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
    move |key| {
        let name = if cfg!(windows) { key.to_ascii_uppercase() } else { key.to_owned() };
        PROVIDER_CREDENTIALS.contains(&name.as_str()) && app_keys.contains(&name)
    }
}
pub fn harness_from(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let pending = source.keys().any(|k| k.eq_ignore_ascii_case(DELTA));
    let app_provided = app_provided(source);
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
            || app_provided(key)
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
