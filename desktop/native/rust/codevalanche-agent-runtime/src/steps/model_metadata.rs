//! Codex's own note about a model it has no catalogue entry for.

/// `/^Model metadata for `[^`\n]*` not found\b/u`.
pub(super) fn fallback_model_metadata(message: &str) -> bool {
    let Some(rest) = message.strip_prefix("Model metadata for `") else { return false };
    let Some(end) = rest.find(['`', '\n']) else { return false };
    if rest.as_bytes()[end] != b'`' {
        return false;
    }
    let Some(after) = rest[end + 1..].strip_prefix(" not found") else { return false };
    after.chars().next().is_none_or(|c| !(c.is_alphanumeric() || c == '_'))
}
#[cfg(test)]
mod fallback_model_metadata_tests {
    use crate::steps::state::native_warning;
    use serde_json::{json, Map, Value};
    fn raw(message: &str) -> Map<String, Value> {
        json!({"threadId": "t", "message": message}).as_object().unwrap().clone()
    }
    #[test]
    fn f105_codex_fallback_model_metadata_note_is_not_a_step() {
        let note = "Model metadata for `f6-synthetic-provider` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
        assert_eq!(native_warning("warning", &raw(note)), None);
        assert_eq!(native_warning("warning", &raw("The workspace configuration could not be loaded.")).as_deref(), Some("The workspace configuration could not be loaded."));
        // Only that note: other words about model metadata are still said.
        assert!(native_warning("warning", &raw("Model metadata for `x` not foundation.")).is_some());
        assert!(native_warning("warning", &raw("Model metadata for `x\n` not found.")).is_some());
    }
}
