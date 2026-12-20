//! `zcodeSubscriptionContract.ts` and the Z.ai model capability table
//! (`zaiModelReasoningContract.ts`): what a ZCode 0.16.x run is built from.
//! Pure functions over their inputs, replayed against Node by
//! `scripts/fn3/zcode-oracle.mts`.
use serde_json::{json, Value};

/// The provider id this adapter declares in its OWN personal provider config.
pub const NATIVE_PROVIDER_ID: &str = "codevalanche-zai-coding-plan";
/// The owner's own config row that holds the Coding Plan credential (read only).
pub const CODING_PLAN_PROVIDER_ID: &str = "builtin:zai-coding-plan";
/// `CODEVALANCHE_ZCODE_PROTOCOL_VERSION`: the label of an unreadable version.
pub const ASSUMED_VERSION: &str = "0.15.2";
/// Native ZCode protocol Mode enum, carried unchanged by `session/create`/`setMode`.
pub const NATIVE_MODES: [&str; 5] = ["plan", "build", "edit", "yolo", "auto"];
pub const HARNESS_DEFAULT_PERMISSION: &str = "codevalanche:harness-default";
const SUPPORTED_RANGE_LABEL: &str = "0.16.x";

/// `ZCODE_NATIVE_MODELS`: `(modelId, contextWindow, maxOutputTokens, reasoning levels low to high)`.
const MODELS: [(&str, u64, u64, &[&str]); 2] = [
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
pub fn personal_provider_config(api_key: &str) -> Value {
    json!({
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
                        "personalModelIds": MODELS.iter().map(|m| m.0).collect::<Vec<_>>(),
                        "modelOrder": MODELS.iter().map(|m| m.0).collect::<Vec<_>>(),
                    }
                }]
            },
            "modelConfigRules": {
                "providerModelRules": MODELS.iter().map(|(id, window, max_output, levels)| json!({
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
    })
}

/// `resolveCodevalancheZCodePersonalProviderConfigPath`.
pub fn personal_provider_config_path(data_base_dir: &std::path::Path) -> std::path::PathBuf {
    data_base_dir.join(".zcode").join("v2").join("provider_config.json")
}

/// `resolveCodevalancheZCodeSubscriptionVariant`: `Err` is the message Node throws.
pub fn variant(model_id: &str, effort: Option<&str>) -> Result<&'static str, String> {
    let selection = crate::workspace::queue_transport::classify_selection(model_id);
    let stripped = match &selection {
        crate::workspace::queue_transport::Selection::Qualified { driver_id, model_id }
            if driver_id == "zai" || driver_id == "zai-plan" =>
        {
            model_id.clone()
        }
        _ => crate::projection::js_trim(model_id).to_owned(),
    }
    .to_lowercase();
    let (supported, default): (&[&str], &str) = match stripped.as_str() {
        "glm-5.2" => (&["low", "high", "extra_high"], "extra_high"),
        "glm-5-turbo" => (&["low", "high"], "high"),
        _ => return Err(format!("zcode_model_unsupported:{model_id}")),
    };
    let resolved = effort.unwrap_or(default);
    if !supported.contains(&resolved) {
        return Err(format!("zcode_reasoning_effort_unsupported:{stripped}:{resolved}"));
    }
    Ok(match resolved {
        "low" => "nothink",
        "extra_high" => "max",
        _ => "high",
    })
}

/// `resolveCodevalancheZCodeReasoningLevel`.
pub fn reasoning_level(variant: &str) -> &'static str {
    match variant {
        "nothink" => "disabled",
        "max" => "max",
        _ => "high",
    }
}

fn parse_version(value: &str) -> Option<[u64; 3]> {
    let trimmed = crate::projection::js_trim(value);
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
/// `isCodevalancheZCodeCliVersionSupported`: the 0.16 line.
pub fn version_supported(version: &str) -> bool {
    parse_version(version).is_some_and(|v| v >= [0, 16, 0] && v < [0, 17, 0])
}
/// `describeCodevalancheZCodeCliVersionRefusal`.
pub fn version_refusal(version: &str, from_bundle: bool) -> String {
    if !from_bundle {
        return format!("Codevalanche could not read the installed ZCode version, and it only runs ZCode {SUPPORTED_RANGE_LABEL}. Reinstall or repair ZCode, or keep this task on another harness.");
    }
    format!("Codevalanche runs ZCode {SUPPORTED_RANGE_LABEL}. The installed ZCode is {version}, whose agent protocol Codevalanche has not been verified against. Update Codevalanche, or keep this task on another harness.")
}

/// `readCodevalancheZCodeAvailableModelWindow`: `(windowTokens, maxOutputTokens)`.
pub fn available_model_window(snapshot: &Value, provider_id: &str, model_id: &str) -> Option<(u64, Option<u64>)> {
    let positive = |value: &Value| value.as_u64().filter(|n| *n > 0 && *n <= 9_007_199_254_740_991);
    let available = snapshot["settings"]["model"]["available"].as_array()?;
    let row = available.iter().filter(|r| r.is_object()).find(|item| {
        let reference = &item["ref"];
        reference["modelId"] == model_id
            && (!reference["providerId"].is_string() || reference["providerId"] == provider_id)
    })?;
    let window = positive(&row["contextWindow"])?;
    Some((window, positive(&row["maxOutputTokens"])))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn versions_follow_the_016_line() {
        for (version, ok) in [("0.16.0", true), ("0.16.9", true), (" 0.16.12-beta", true), ("0.15.2", false), ("0.17.0", false), ("x", false), ("0.16", false)] {
            assert_eq!(version_supported(version), ok, "{version}");
        }
    }
    #[test]
    fn variants_follow_the_model_capability() {
        assert_eq!(variant("zai-plan:glm-5.2", None), Ok("max"));
        assert_eq!(variant("zai-plan:glm-5.2", Some("low")), Ok("nothink"));
        assert_eq!(variant("zai-plan:glm-5-turbo", Some("high")), Ok("high"));
        assert!(variant("zai-plan:glm-5-turbo", Some("extra_high")).is_err());
        assert_eq!(reasoning_level("nothink"), "disabled");
    }
}
