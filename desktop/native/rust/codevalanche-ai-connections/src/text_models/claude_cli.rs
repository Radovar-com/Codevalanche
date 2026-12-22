//! The Claude CLI rows of the text route. `anthropic-cli` is a native agent
//! runtime, not a text backend: Node validates the invocation exactly as it
//! does for every provider (the reasoning-effort rule of the CLI's model
//! table) and then refuses loudly. This is that rule over the static model
//! table (`codevalancheDesktopClaudeCliModels.ts`,
//! `claudeCliInvocationIdentity.ts`).
//!
//! Not consulted here: the CLI's own `initialize` observation (the levels the
//! installed Claude Code declared for a model) and the signed model catalog.
//! They only widen what a model takes; a run over the native runtime reads
//! them where they exist.

/// What Node throws for any text invocation that reaches the `anthropic-cli` row.
pub const NO_TEXT_BACKEND: &str = "anthropic-cli runs only through its native agent runtime; Codevalanche's model loop has no text backend for it";

const FULL: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
/// (model id after `claude:`, supported efforts).
const MODELS: [(&str, &[&str]); 14] = [
    ("claude-haiku-4-5-20251001", &[]),
    ("claude-fable-5-2", &FULL),
    ("claude-fable-5-1", &FULL),
    ("claude-opus-5", &FULL),
    ("claude-fable-5", &FULL),
    ("claude-opus-4-8", &FULL),
    ("claude-sonnet-5", &FULL),
    ("claude-opus-4-7", &FULL),
    ("claude-opus-5-6", &FULL),
    ("claude-opus-5-5", &FULL),
    ("claude-sonnet-5-6", &FULL),
    ("claude-sonnet-5-5", &FULL),
    ("claude-haiku-5-5", &FULL),
    // The harness's own default keeps its levels for a saved run.
    ("codevalanche-harness-default", &FULL),
];
/// Claude Code's own `--effort` alias for xhigh with Ultracode on.
const ULTRACODE: &str = "ultracode";

/// `assertClaudeCliModelId`.
fn assert_model_id(value: &str) -> Result<(), String> {
    let model = super::classify(value).map_or_else(|| value.to_owned(), |(_, model)| model);
    // JS `\s` plus `\p{Cc}`.
    if model.starts_with('-') || value.chars().any(|c| c.is_whitespace() || c == '\u{feff}' || c.is_control()) {
        return Err("claude_model_id_invalid".into());
    }
    Ok(())
}

fn supported(model_id: &str) -> Option<&'static [&'static str]> {
    let normalized = crate::trim_ecma(model_id).to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    let unqualified = normalized.strip_prefix("claude:").unwrap_or(&normalized);
    MODELS.iter().find(|(id, _)| format!("claude:{id}") == normalized || *id == unqualified).map(|(_, efforts)| *efforts)
}

/// `normalizeClaudeCliReasoningEffort`: the effort to send, or Node's message.
pub fn normalize_effort(model_id: &str, effort: Option<&str>) -> Result<Option<String>, String> {
    assert_model_id(model_id)?;
    if crate::trim_ecma(model_id).is_empty() && effort.is_none() {
        return Ok(None);
    }
    let shown = if crate::trim_ecma(model_id).is_empty() { "auto" } else { crate::trim_ecma(model_id) };
    let Some(efforts) = supported(model_id) else {
        // A future or custom concrete model still reaches the exact native harness.
        if !crate::trim_ecma(model_id).is_empty() && shown != "auto" {
            return Ok(effort.map(str::to_owned));
        }
        return Err(format!("claude_model_unsupported:{shown}"));
    };
    let Some(effort) = effort else { return Ok(None) };
    let declares = !efforts.is_empty();
    let alias = effort == ULTRACODE && declares && efforts.contains(&"xhigh");
    if !alias && !efforts.contains(&effort) {
        return Err(format!("claude_reasoning_effort_unsupported:{shown}:{effort}"));
    }
    Ok(Some(effort.to_owned()))
}

#[cfg(test)]
mod subscription_models_tests {
    use super::*;
    /// Owner, 9 Nov 2026: Fable 5.2 launched and showed up for the Anthropic
    /// API key (that list is read live) but not for the Claude subscription,
    /// whose list is this table and the shipped catalog. Every subscription
    /// model must be in both, with its reasoning levels.
    #[test]
    fn every_subscription_model_is_offered_with_its_levels() {
        let catalog: serde_json::Value = serde_json::from_str(include_str!("../models/shipped-catalog.json")).unwrap();
        let offered: Vec<&str> = catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|model| model["providerId"] == "anthropic-cli")
            .filter_map(|model| model["id"].as_str())
            .collect();
        assert!(offered.contains(&"claude:claude-fable-5-2"), "{offered:?}");
        for (id, _) in MODELS.iter().filter(|(id, _)| *id != "codevalanche-harness-default") {
            assert!(offered.contains(&format!("claude:{id}").as_str()), "claude:{id} missing from the shipped catalog");
        }
        for id in &offered {
            assert!(supported(id).is_some(), "{id} has no reasoning levels in MODELS");
        }
        assert_eq!(normalize_effort("claude:claude-fable-5-2", Some("max")), Ok(Some("max".into())));
    }
}
