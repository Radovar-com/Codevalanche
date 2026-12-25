//! Validation and normalization of workspace Git preferences.
use super::{
    Value, json, normalize_overrides,
};

pub(super) fn default_settings() -> Value {
    json!({"branchPrefix":"","pullRequestMergeMethod":"merge","forcePushWithLease":false,"createDraftPullRequests":true,"watchAndFixPullRequests":false,"autoMergeWhenReady":false,"watchInstructions":"","commitInstructions":"","pullRequestInstructions":""})
}
pub(super) fn instructions(v: &Value) -> String {
    String::from_utf16_lossy(
        &v.as_str()
            .unwrap_or("")
            .replace('\0', "")
            .encode_utf16()
            .take(4000)
            .collect::<Vec<_>>(),
    )
}
fn valid_override(defaults: &Value, key: &str, value: &Value) -> bool {
    if key == "reviewDelivery" {
        return true;
    }
    let Some(default) = defaults.get(key) else {
        return false;
    };
    if default.is_boolean() {
        return value.is_boolean();
    }
    // Zod's string limits are in code points.
    value.as_str().is_some_and(|text| match key {
        "pullRequestMergeMethod" => ["merge", "squash", "rebase"].contains(&text),
        "branchPrefix" => text.chars().count() <= 64,
        _ => text.chars().count() <= 4000,
    })
}

pub(crate) fn valid_overrides(raw: &Value) -> bool {
    let Some(overrides) = raw.as_object() else {
        return false;
    };
    let defaults = default_settings();
    overrides.iter().all(|(key, value)| valid_override(&defaults, key, value))
}

pub(super) fn recover_workspace_overrides(raw: &Value) -> Value {
    if valid_overrides(raw) {
        return normalize_overrides(raw);
    }
    let defaults = default_settings();
    let mut overrides = raw.as_object().cloned().unwrap_or_default();
    overrides.retain(|key, value| valid_override(&defaults, key, value));
    normalize_overrides(&Value::Object(overrides))
}

pub(super) fn normalize_prefix(s: &str) -> String {
    let s = s.trim();
    if s.is_empty()
        || s.encode_utf16().count() > 64
        || s.starts_with(['-', '/'])
        || s.contains("..")
        || s.contains("//")
        || s.contains("@{")
        || s.ends_with(".lock")
        || s.chars()
            .any(|c| c <= ' ' || c == '\u{7f}' || "~^:?*[\\".contains(c))
        || s.split('/')
            .any(|s| s.starts_with('.') || s.ends_with(".lock"))
    {
        String::new()
    } else {
        s.into()
    }
}
pub(super) fn prefixed(prefix: &str, name: &str) -> String {
    let name = name.trim();
    let prefix = normalize_prefix(prefix);
    if prefix.is_empty() || name.is_empty() {
        return name.into();
    }
    let full = format!("{}/", prefix.trim_end_matches('/'));
    if name.starts_with(&full) {
        name.into()
    } else {
        format!("{full}{}", name.trim_start_matches('/'))
    }
}

pub(super) fn normalize_entry(result: &mut Value, k: &str, d: &Value, v: &Value) {
    if k == "branchPrefix" {
        if let Some(s) = v.as_str() {
            result[k] = json!(normalize_prefix(s));
        }
    } else if k == "pullRequestMergeMethod" {
        if v.as_str()
            .is_some_and(|s| ["merge", "squash", "rebase"].contains(&s))
        {
            result[k] = v.clone();
        }
    } else if d.is_boolean() {
        if v.is_boolean() {
            result[k] = v.clone();
        }
    } else if v.is_string() {
        result[k] = json!(instructions(v));
    }
}
