use serde_json::{Map, Value};
use std::collections::HashMap;

const DELTA: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";
const CREDENTIALS: &[&str] = &[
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
    "OPENROUTER_API_KEY",
    "GROQ_API_KEY",
];
fn own(name: &str) -> bool {
    [
        "CODEVALANCHE_",
        "CREATOR_",
        "AI_USAGE_",
        "NEXT_PUBLIC_CODEVALANCHE_",
        "NEXT_PRIVATE_",
        "__NEXT",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
        || [
            "NEXT_RUNTIME",
            "TURBOPACK",
            "TURBOPACK_ROOT",
            "NODE_OPTIONS",
            "NODE_REPL_EXTERNAL_MODULE",
            "ELECTRON_RUN_AS_NODE",
            "CLAUDE_CODE_MESSAGING_TOKEN",
        ]
        .contains(&name)
}
fn same(left: &str, right: &str, windows: bool) -> bool {
    if windows {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

/// `custody` is the caller's private original-value map, never persisted or read from disk.
/// Passing an empty map represents missing custody: declared app credentials stay withheld.
pub fn safe_child_environment(
    source: &Value,
    overlay: &Value,
    windows: bool,
    custody: &Value,
) -> Result<Value, String> {
    let source = source
        .as_object()
        .ok_or("deepseek_harness_environment_invalid")?;
    let overlay = overlay
        .as_object()
        .ok_or("deepseek_harness_environment_invalid")?;
    let pending = source.keys().any(|key| key.eq_ignore_ascii_case(DELTA));
    let mut output = Map::new();
    let mut seen: HashMap<String, String> = HashMap::new();
    for (key, value) in source {
        if !value.is_string() {
            continue;
        }
        let name = key.to_uppercase();
        if own(&name) || (pending && ["NODE_ENV", "PORT", "HOSTNAME"].contains(&name.as_str())) {
            continue;
        }
        if windows {
            if let Some(kept) = seen.get(&name) {
                if kept == &name || key != &name {
                    continue;
                }
                output.remove(kept);
            }
        }
        output.insert(key.clone(), value.clone());
        seen.insert(name, key.clone());
    }
    let delta = source
        .iter()
        .find(|(key, value)| {
            same(key, DELTA, windows) && value.as_str().is_some_and(|s| !s.is_empty())
        })
        .and_then(|(_, value)| serde_json::from_str::<Value>(value.as_str()?).ok());
    if let Some(delta) = delta.filter(|delta| {
        delta.get("v") == Some(&Value::from(1))
            && delta.get("added").is_some_and(Value::is_array)
            && delta
                .get("original")
                .is_some_and(|v| v.is_object() || v.is_array())
    }) {
        for name in CREDENTIALS {
            if delta["added"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item.as_str().is_some_and(|key| same(key, name, windows)))
            {
                output.retain(|key, _| !same(key, name, windows));
                if let Some(origin) = custody.get(*name) {
                    if let (Some(key), Some(value)) =
                        (origin["name"].as_str(), origin["value"].as_str())
                    {
                        output.insert(key.into(), value.into());
                    }
                }
            }
        }
    }
    for (key, value) in overlay {
        output.retain(|candidate, _| !same(candidate, key, windows));
        if value.is_string() {
            output.insert(key.clone(), value.clone());
        }
    }
    Ok(Value::Object(output))
}
