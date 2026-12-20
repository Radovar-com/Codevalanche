//! The Z.ai model contract (`zaiModelReasoningContract.ts`): which GLM models
//! take which reasoning efforts, the Anthropic-shape body fields each effort
//! maps to, and the output-token limits. Pure; it runs at validation, before
//! any credential, network or process work.
use serde_json::{json, Value};

struct Capability {
    model_id: &'static str,
    efforts: &'static [&'static str],
    default_effort: &'static str,
    max_output_tokens: Option<u64>,
}
const CAPABILITIES: [Capability; 2] = [
    Capability { model_id: "glm-5.2", efforts: &["low", "high", "extra_high"], default_effort: "extra_high", max_output_tokens: None },
    // The maximum `max_tokens` of GLM-5-Turbo is 131072.
    Capability { model_id: "glm-5-turbo", efforts: &["low", "high"], default_effort: "high", max_output_tokens: Some(131_072) },
];

/// `stripZaiModelPrefix`: a model id qualified by the Z.ai driver loses its prefix.
pub fn strip_prefix(model_id: &str) -> String {
    match super::classify(model_id) {
        Some(("zai" | "zai-plan", model)) => model,
        _ => crate::trim_ecma(model_id).to_owned(),
    }
}
fn capability(model_id: &str) -> Option<&'static Capability> {
    let normalized = strip_prefix(model_id).to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    CAPABILITIES.iter().find(|capability| capability.model_id == normalized)
}

/// `Number.isSafeInteger` over a JSON value.
fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

/// `buildCodevalancheZaiReasoningBody`: the extra body fields, or Node's message.
pub fn reasoning_body(model_id: &str, provider: &str, effort: Option<&str>, max_output_tokens: Option<&Value>) -> Result<Value, String> {
    let capability = capability(model_id).ok_or_else(|| format!("zai_model_unsupported:{model_id}"))?;
    let requested = match max_output_tokens {
        None => None,
        Some(value) => match safe_integer(value) {
            Some(tokens) if tokens > 0 => Some(tokens as u64),
            _ => return Err("zai_max_output_tokens_invalid".into()),
        },
    };
    if let (Some(limit), Some(tokens)) = (capability.max_output_tokens, requested) {
        if tokens > limit {
            return Err(format!("zai_max_output_tokens_unsupported:{}:{tokens}:{limit}", capability.model_id));
        }
    }
    let effort = effort.unwrap_or(capability.default_effort);
    if !capability.efforts.contains(&effort) {
        return Err(format!("zai_reasoning_effort_unsupported:{}:{effort}", capability.model_id));
    }
    if provider == "zai-plan" && capability.model_id == "glm-5.2" {
        if effort == "low" {
            return Ok(json!({"thinking": {"type": "disabled"}}));
        }
        let (budget, level) = if effort == "high" { (16_000, "high") } else { (32_000, "max") };
        return Ok(json!({"thinking": {"type": "enabled", "budget_tokens": budget}, "output_config": {"effort": level}}));
    }
    if effort == "low" {
        return Ok(json!({"thinking": {"type": "disabled"}}));
    }
    if capability.model_id == "glm-5-turbo" {
        return Ok(json!({"thinking": {"type": "enabled"}}));
    }
    Ok(json!({"reasoning_effort": if effort == "high" { "high" } else { "max" }, "thinking": {"type": "enabled"}}))
}

/// `resolveCodevalancheZaiByokBodyMaxTokens`: the caller's limit as it is,
/// else the model's attested maximum; a model with none fails closed.
pub fn byok_max_tokens(model_id: &str, requested: Option<&Value>) -> Result<Value, String> {
    // Validation settled a requested limit before; it is returned as given.
    if let Some(value) = requested {
        return Ok(value.clone());
    }
    let capability = capability(model_id).ok_or_else(|| format!("zai_model_unsupported:{model_id}"))?;
    capability.max_output_tokens.map(|limit| json!(limit)).ok_or_else(|| format!("zai_byok_native_max_tokens_unattested:{}", capability.model_id))
}

/// `resolveCodevalancheZCodeSubscriptionVariant`: the ZCode thought level of an effort.
pub fn zcode_variant(model_id: &str, effort: Option<&str>) -> Result<&'static str, String> {
    let capability = capability(model_id).ok_or_else(|| format!("zcode_model_unsupported:{model_id}"))?;
    let resolved = effort.unwrap_or(capability.default_effort);
    if !capability.efforts.contains(&resolved) {
        return Err(format!("zcode_reasoning_effort_unsupported:{}:{resolved}", capability.model_id));
    }
    Ok(match resolved {
        "low" => "nothink",
        "extra_high" => "max",
        _ => "high",
    })
}

/// The model ZCode's registry names for a Z.ai model id.
pub fn zcode_model_name(model_id: &str) -> Option<&'static str> {
    capability(model_id).map(|capability| if capability.model_id == "glm-5.2" { "GLM-5.2" } else { "GLM-5-Turbo" })
}
