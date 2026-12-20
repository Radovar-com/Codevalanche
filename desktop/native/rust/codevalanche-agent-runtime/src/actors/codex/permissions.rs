//! Native permission discovery and the two directions of policy translation.
use serde_json::{json, Value};

/// A matching denial ends discovery, even if the server advertises another page.
pub(super) fn catalog_cursor<'a>(response: &'a Value, permission: Option<&str>, page: usize) -> Result<Option<&'a str>, &'static str> {
    let data = response["data"].as_array().ok_or("codex_cli_permission_catalog_invalid")?;
    let found = data.iter().find(|p| {
        p["id"].as_str() == permission && (p["description"].is_string() || p["description"].is_null())
    });
    if let Some(profile) = found {
        return if profile["allowed"] == true { Ok(None) } else { Err("codex_cli_native_permission_unavailable") };
    }
    let cursor = response.get("nextCursor").or_else(|| response.get("next_cursor"))
        .filter(|v| !v.is_null()).ok_or("codex_cli_native_permission_unavailable")?;
    if page >= 10 {
        return Err("codex_cli_permission_catalog_page_limit");
    }
    cursor.as_str().filter(|s| !s.is_empty()).map(Some).ok_or("codex_cli_permission_catalog_invalid")
}

/// Observed names admit both separators. Each configuration key permits only one.
fn approval_name<'a>(value: &'a Value, separators: &[u8]) -> Option<&'a str> {
    value.as_str().filter(|name| {
        name.len() <= 32
            && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && name.bytes().all(|byte| byte.is_ascii_lowercase() || separators.contains(&byte))
    })
}

/// Only bounded, observed thread facts cross the renderer's mode-report seam.
pub(super) fn observed_permission_report(response: &Value) -> Option<Value> {
    let mode = response["activePermissionProfile"]["id"].as_str()?;
    let identifier = mode.strip_prefix(':').unwrap_or(mode);
    if identifier.is_empty()
        || identifier.len() > 64
        || !identifier.as_bytes()[0].is_ascii_alphanumeric()
        || !identifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    {
        return None;
    }
    let mut report = json!({"format":"codevalanche.harness_permission_mode.v1","harnessId":"codex","modeId":mode});
    if response["approvalPolicy"].is_object() {
        report["approvalPolicy"] = json!("granular");
    } else if let Some(policy) = approval_name(&response["approvalPolicy"], b"_-") {
        report["approvalPolicy"] = json!(policy);
    }
    if let Some(reviewer) = approval_name(&response["approvalsReviewer"], b"_-") {
        report["approvalsReviewer"] = json!(reviewer);
    }
    Some(report)
}

/// Pure normalization/restatement matches the incumbent native config helper.
pub fn restated_approval(response: &Value, config: &Value) -> Value {
    let mut result = json!({});
    let policy = &config["approval_policy"];
    let valid = approval_name(policy, b"-").is_some() || policy
        .as_object()
        .is_some_and(|o| o.len() == 1 && policy["granular"].is_object());
    if valid && policy != &response["approvalPolicy"] {
        result["approvalPolicy"] = policy.clone();
    }
    let reviewer = &config["approvals_reviewer"];
    if approval_name(reviewer, b"_").is_some() && reviewer != &response["approvalsReviewer"]
    {
        result["approvalsReviewer"] = reviewer.clone();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_discovery_distinguishes_denial_bad_data_and_page_limit() {
        let check = |reply: Value, page| catalog_cursor(&reply, Some(":work"), page).map(|c| c.map(str::to_owned));
        let page = json!({"data":[], "next_cursor":"more"});
        assert_eq!(check(page.clone(), 9), Ok(Some("more".into())));
        assert_eq!(check(page, 10), Err("codex_cli_permission_catalog_page_limit"));
        assert_eq!(check(json!({"data":[], "nextCursor":""}), 1), Err("codex_cli_permission_catalog_invalid"));
        let mut reply = json!({"data":[{"id":":work","description":null,"allowed":false}], "nextCursor":"more"});
        assert_eq!(check(reply.clone(), 1), Err("codex_cli_native_permission_unavailable"));
        reply["data"][0]["allowed"] = json!(true);
        assert_eq!(check(reply, 10), Ok(None));
    }
}
