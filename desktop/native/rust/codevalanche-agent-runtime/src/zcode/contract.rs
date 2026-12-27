//! `zcodeSubscriptionContract.ts` and the Z.ai model capability table
//! (`zaiModelReasoningContract.ts`): what a ZCode 0.16.x run is built from.
//! Pure functions over their inputs, replayed against Node by
//! `scripts/fn3/zcode-oracle.mts`.
use serde_json::Value;
pub use codevalanche_ai_connections::models::zcode::shared::{
    lists_models, listed_provider_config, personal_provider_config, personal_provider_config_path, version_supported, NATIVE_PROVIDER_ID,
};
/// `CODEVALANCHE_ZCODE_PROTOCOL_VERSION`: the label of an unreadable version.
pub const ASSUMED_VERSION: &str = "0.15.2";
/// Native ZCode protocol Mode enum, carried unchanged by `session/create`/`setMode`.
pub const NATIVE_MODES: [&str; 5] = ["plan", "build", "edit", "yolo", "auto"];
pub const HARNESS_DEFAULT_PERMISSION: &str = "codevalanche:harness-default";
const SUPPORTED_RANGE_LABEL: &str = "0.16.x, or 0.18 and later";

/// The same catalog used by discovery and the personal provider file.
pub fn context_window(model_id: &str) -> Option<u64> {
    codevalanche_ai_connections::models::zcode::shared::context_window(model_id)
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

pub(crate) use codevalanche_ai_connections::models::zcode::shared::ConfirmedModel;

/// Match only the descriptor returned by the native probe for this launch.
/// Existing catalog names cannot be reintroduced under another spelling.
pub(crate) fn confirmed_reasoning(model: &ConfirmedModel, id: &str, requested: &Value) -> Option<&'static str> {
    if model.model_id != id || id.is_empty() || model.native_id.is_empty()
        || context_window(&model.native_id).is_some()
        || model.context_window == 0 || model.max_output_tokens == 0
    {
        return None;
    }
    let effort = if requested.is_null() {
        model.default_reasoning_effort.as_deref()?
    } else {
        requested.as_str()?
    };
    model.reasoning_level(effort)
}

/// The session runs the admitted model at `level`.
pub(crate) fn confirms_selection(snapshot: &Value, session_id: &str, admitted: &ConfirmedModel, level: &str) -> bool {
    let session = &snapshot["session"];
    let thought = &snapshot["settings"]["thoughtLevel"];
    let current = if thought["current"].is_null() { &thought["defaultLevel"] } else { &thought["current"] };
    current == level && session["sessionId"] == session_id
        && session["model"]["providerId"] == NATIVE_PROVIDER_ID
        && session["model"]["modelId"] == admitted.native_id
}

/// The list in this answer holds the admitted model once, with the same limits and `level`.
pub(crate) fn confirms_offer(snapshot: &Value, admitted: &ConfirmedModel, level: &str) -> bool {
    use codevalanche_ai_connections::{json_compat, models::zcode::shared};
    let Some(rows) = snapshot["settings"]["model"]["available"].as_array() else { return false };
    let mut matching = rows.iter().filter(|row| {
        row["ref"]["providerId"] == NATIVE_PROVIDER_ID
            && row["ref"]["modelId"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(&admitted.native_id))
    });
    let Some(row) = matching.next() else { return false };
    if matching.next().is_some() {
        return false;
    }
    let Some(live) = shared::confirmed_from_row(&json_compat::from_host(row)) else { return false };
    &live == admitted && live.reasoning_efforts.iter().any(|effort| live.reasoning_level(effort) == Some(level))
}

/// A selected-model echo alone is insufficient. Verify the row of this
/// session, including its effective limits, before subscribing or sending.
pub(crate) fn confirms_extra(
    snapshot: &Value, session_id: &str, admitted: &ConfirmedModel, level: &str,
) -> bool {
    confirms_selection(snapshot, session_id, admitted, level) && confirms_offer(snapshot, admitted, level)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn versions_are_the_016_line_and_those_with_their_own_list() {
        for (version, ok) in [("0.18.0", true), ("0.19.2", true), ("1.0.0", false), ("0.16.0", true), ("0.16.9", true), (" 0.16.12-beta", true), ("0.15.2", false), ("0.17.0", false), ("x", false), ("0.16", false)] {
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

#[cfg(test)]
mod catalog_tests;
