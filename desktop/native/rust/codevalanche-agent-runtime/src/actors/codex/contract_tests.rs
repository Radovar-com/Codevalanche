use super::{observed_permission_report, restated_approval};
use serde_json::json;

#[test]
fn observed_names_and_config_overrides_keep_their_own_alphabets() {
    let reply = json!({"activePermissionProfile":{"id":":workspace"},
        "approvalPolicy":"ask_first", "approvalsReviewer":"auto-review"});
    let report = observed_permission_report(&reply).unwrap();
    assert_eq!(report["approvalPolicy"], "ask_first");
    assert_eq!(report["approvalsReviewer"], "auto-review");
    let config = json!({"approval_policy":"ask_first", "approvals_reviewer":"auto-review"});
    assert_eq!(restated_approval(&json!({}), &config), json!({}));
    let valid = json!({"approval_policy":"on-request", "approvals_reviewer":"auto_review"});
    let overrides = restated_approval(&reply, &valid);
    assert_eq!(overrides, json!({"approvalPolicy":"on-request","approvalsReviewer":"auto_review"}));
    assert_eq!(restated_approval(&overrides, &valid), json!({}));
}

#[test]
fn granular_rules_are_never_in_the_observed_report() {
    let policy = json!({"granular":{"sandbox_approval":true}});
    let reply = json!({"activePermissionProfile":{"id":":work-1"}, "approvalPolicy":policy});
    let report = observed_permission_report(&reply).unwrap();
    assert_eq!(report["approvalPolicy"], "granular");
    assert_eq!(restated_approval(&reply, &json!({"approval_policy":policy})), json!({}));
    assert!(observed_permission_report(&json!({"activePermissionProfile":{"id":":bad/path"}})).is_none());
}
