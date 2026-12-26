//! The discovery probe and the run use the same local ZCode contract.
use crate::connections_runtime::Value as HostValue;
use crate::json_compat::to_host;
use serde_json::json;

/// The provider id this adapter declares in its OWN personal provider config.
pub const NATIVE_PROVIDER_ID: &str = "codevalanche-zai-coding-plan";
/// `ZCODE_NATIVE_MODELS`: `(modelId, contextWindow, maxOutputTokens, reasoning levels low to high)`.
pub(super) const MODELS: [(&str, u64, u64, &[&str]); 2] = [
    ("GLM-5.2", 1_000_000, 64_000, &["disabled", "high", "max"]),
    ("GLM-5-Turbo", 200_000, 64_000, &["disabled", "high"]),
];

/// The model's context window as the personal provider config declares it (what
/// the session's `settings.model.available` reports back).
pub fn context_window(model_id: &str) -> Option<u64> {
    MODELS.iter().find(|m| m.0 == model_id).map(|m| m.1)
}

/// `buildCodevalancheZCodePersonalProviderConfig`: the file the CLI reads at
/// startup, written into the run's own home.
pub fn personal_provider_config(api_key: &str) -> HostValue {
    personal_provider_config_with_extra(api_key, None)
}

/// An additional model verified for this local observation only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfirmedModel {
    pub native_id: String,
    pub model_id: String,
    pub context_window: u64,
    pub max_output_tokens: u64,
    pub reasoning_efforts: Vec<String>,
    pub default_reasoning_effort: Option<String>,
    /// ZCode's own word for each of `reasoning_efforts`, in the same order.
    pub native_levels: Vec<&'static str>,
}

// The app's word and ZCode's, weakest first. GLM-5.3 always thinks and starts
// at `low`; older models start at `disabled`, some only switch thinking on.
const EFFORTS: [(&str, &[&str]); 4] =
    [("low", &["low", "disabled"]), ("medium", &["medium"]), ("high", &["high", "enabled"]), ("extra_high", &["max"])];

impl ConfirmedModel {
    pub fn reasoning_level(&self, effort: &str) -> Option<&'static str> {
        let at = self.reasoning_efforts.iter().position(|e| e == effort)?;
        self.native_levels.get(at).copied()
    }
}

/// Structural eligibility alone cannot authorize an invocation.
pub fn confirmed_from_row(row: &serde_json::Value) -> Option<ConfirmedModel> {
    let reference = &row["ref"];
    // ZCode 0.18 describes a row by `properties` and no longer repeats there that the model
    // takes tools; the rows are its own list for the Coding Plan, made for agents.
    let takes_tools = match row.get("supportsToolCall") {
        Some(said) => said == true,
        None => row["properties"]["outputFormat"]["supportsText"] == true,
    };
    if reference["providerId"] != NATIVE_PROVIDER_ID || !takes_tools
        || row.get("enabled").is_some_and(|v| v != true)
        || row["reasoning"].get("enabled").is_some_and(|v| v != true)
    {
        return None;
    }
    let native_id = reference["modelId"].as_str()?;
    if !native_id.as_bytes().first()?.is_ascii_alphanumeric()
        || !native_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        || MODELS.iter().any(|m| m.0.eq_ignore_ascii_case(native_id))
    {
        return None;
    }
    let positive = |v: &serde_json::Value| v.as_u64().filter(|n| (1..=9_007_199_254_740_991).contains(n));
    let context_window = positive(&row["contextWindow"])?;
    let max_output_tokens = positive(&row["maxOutputTokens"])?;
    if max_output_tokens > context_window {
        return None;
    }
    let reasoning = &row["reasoning"];
    let mut levels = std::collections::BTreeSet::new();
    for entry in reasoning["levels"].as_array()? {
        let level = entry["value"].as_str()?;
        if !levels.insert(level) || entry.get("enabled").is_some_and(|v| v != true) {
            return None;
        }
    }
    let (reasoning_efforts, native_levels): (Vec<String>, Vec<&'static str>) = EFFORTS.iter()
        .filter_map(|(effort, words)| Some(((*effort).to_owned(), *words.iter().find(|word| levels.contains(**word))?)))
        .unzip();
    if reasoning_efforts.is_empty() {
        return None;
    }
    let default_reasoning_effort = match reasoning.get("defaultLevel") {
        None => None,
        Some(value) => {
            let level = value.as_str()?;
            if !levels.contains(level) {
                return None;
            }
            // A default the app has no word for gives way to the strongest level it has one for.
            let at = native_levels.iter().position(|word| *word == level).unwrap_or(native_levels.len() - 1);
            Some(reasoning_efforts[at].clone())
        }
    };
    Some(ConfirmedModel {
        native_id: native_id.to_owned(),
        model_id: native_id.to_ascii_lowercase(),
        context_window, max_output_tokens, reasoning_efforts, default_reasoning_effort, native_levels,
    })
}

/// Only admission supplies an extra, after a fresh session has accepted it.
pub fn personal_provider_config_with_extra(api_key: &str, extra: Option<&ConfirmedModel>) -> HostValue {
    let levels: Vec<_> = extra.into_iter().flat_map(|m| {
        m.reasoning_efforts.iter().filter_map(move |effort| m.reasoning_level(effort))
    }).collect();
    let mut models: Vec<(&str, u64, u64, &[&str])> = MODELS.to_vec();
    if let Some(model) = extra {
        models.push((&model.native_id, model.context_window, model.max_output_tokens, &levels));
    }
    to_host(&json!({
        "schemaVersion": 1,
        "config": {
            "providerOrder": [NATIVE_PROVIDER_ID],
            "providerConfigRules": {
                "providerRules": [{
                    "providerId": NATIVE_PROVIDER_ID,
                    "templateId": null,
                    "providerName": NATIVE_PROVIDER_ID,
                    "enabled": true,
                    "config": {
                        "group": "standard-personal",
                        "visibility": "visible",
                        "access": {"type": "zhipu-coding-plan-api-key", "apiKey": api_key},
                        "api": {"type": "anthropic-messages", "baseUrl": "https://api.z.ai/api/anthropic"},
                        "personalModelIds": models.iter().map(|m| m.0).collect::<Vec<_>>(),
                        "modelOrder": models.iter().map(|m| m.0).collect::<Vec<_>>(),
                    }
                }]
            },
            "modelConfigRules": {
                "providerModelRules": models.iter().map(|(id, window, max_output, levels)| json!({
                    "providerId": NATIVE_PROVIDER_ID,
                    "modelId": id,
                    "config": {
                        "enabled": true,
                        "properties": {"contextWindow": window, "supportsToolCall": true},
                        "optionSpecs": {
                            "reasoningLevel": {"values": levels},
                            "maxOutputTokens": {"max": max_output},
                        }
                    }
                })).collect::<Vec<_>>(),
                "manualProviderModelRules": [],
            }
        }
    }))
}

/// The provider file for a ZCode that carries the Coding Plan's list itself:
/// ZCode's own template names the models and their limits, so a model Z.ai
/// adds is offered without a change here. Only the key and the address are ours.
pub fn listed_provider_config(api_key: &str) -> HostValue {
    to_host(&json!({
        "schemaVersion": 1,
        "config": {
            "providerOrder": [NATIVE_PROVIDER_ID],
            "providerConfigRules": {
                "providerRules": [{
                    "providerId": NATIVE_PROVIDER_ID,
                    "templateId": "zai-api",
                    "providerName": NATIVE_PROVIDER_ID,
                    "enabled": true,
                    "config": {
                        "group": "standard-personal",
                        "visibility": "visible",
                        "access": {"type": "zhipu-coding-plan-api-key", "apiKey": api_key},
                        "api": {"type": "anthropic-messages", "baseUrl": crate::accounts::zcode::SERVICE},
                    }
                }]
            },
            "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []}
        }
    }))
}

/// `resolveCodevalancheZCodePersonalProviderConfigPath`.
pub fn personal_provider_config_path(data_base_dir: &std::path::Path) -> std::path::PathBuf {
    data_base_dir.join(".zcode").join("v2").join("provider_config.json")
}

pub(super) fn parse_version(value: &str) -> Option<[u64; 3]> {
    let trimmed = crate::trim_ecma(value);
    let mut parts = [0u64; 3];
    let mut rest = trimmed;
    for (index, part) in parts.iter_mut().enumerate() {
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if digits.is_empty() {
            return None;
        }
        *part = digits.parse().ok()?;
        rest = &rest[digits.len()..];
        if index < 2 {
            rest = rest.strip_prefix('.')?;
        }
    }
    Some(parts)
}
/// ZCode 0.18 (the desktop app 4.0) and later carry the Coding Plan's list. ZCode updates
/// itself, so later versions are let through to the handshake, which every reading of the
/// list and every run repeats: a version that answers it otherwise is refused there.
pub fn lists_models(version: &str) -> bool {
    parse_version(version).is_some_and(|v| v >= [0, 18, 0] && v < [1, 0, 0])
}
/// `isCodevalancheZCodeCliVersionSupported`: the 0.16 line, and the versions with their own list.
pub fn version_supported(version: &str) -> bool {
    parse_version(version).is_some_and(|v| v >= [0, 16, 0] && v < [0, 17, 0]) || lists_models(version)
}
