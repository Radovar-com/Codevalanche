//! When a conversation was last used, and a sweep planned on that time.
use super::Summary;
use serde_json::Value;

/// The row is still the one an archiving sweep was planned on. Pinning keeps
/// the row's time (below), so it is asked separately.
pub(super) fn is_as_planned(input: &Value, row: &Summary) -> bool {
    input.get("expectedUpdatedAt").is_none_or(|planned| row.rest["updatedAt"] == *planned)
        && !(input["archived"] == true && input.get("expectedUpdatedAt").is_some() && row.rest["pinned"] == true)
}

/// Renaming, pinning and read marks are not activity: stamping them moved an
/// old chat to the top of "Last updated" and showed it as just used.
pub(super) fn is_activity(input: &Value) -> bool {
    ["archived", "modelId", "modelPreference", "reasoningEffort", "permissionMode"].iter().any(|key| input.get(*key).is_some())
}

#[cfg(test)]
#[path = "row_time_tests.rs"]
mod tests;
