//! Browser identity projection (moved from tests/adapters/fn5-browser-ingress).
use super::*;
use serde_json::json;
use std::collections::HashMap;
#[test]
fn native_guest_requires_existing_jar_provenance() {
    let env = HashMap::from([(
        "CODEVALANCHE_IDENTITY_ADAPTER".into(),
        "desktop-cookie".into(),
    )]);
    let auth = BrowserAuth::from_values(&env).unwrap();
    assert!(auth.local_native_subject(false).is_none());
    let guest = auth.local_native_subject(true).unwrap();
    assert_eq!(guest.tenant_id, "local-dev");
    assert_eq!(guest.user_id, "local-user");
    assert_eq!(guest.roles, vec!["owner", "tenant_admin"]);
    let mut enterprise = env;
    enterprise.insert(
        "CODEVALANCHE_ENTITLEMENTS_ADAPTER".into(),
        "enterprise-api".into(),
    );
    assert!(BrowserAuth::from_values(&enterprise)
        .unwrap()
        .local_native_subject(true)
        .is_none());
}
#[test]
fn existing_session_projection_is_used_without_account_token_parsing() {
    let reply = json!({"ok":true,"session":{"tenantId":"acct-fixture","userId":"fixture-user","globalRoles":["viewer"],"identitySource":"supabase-account","entitlementsSource":"local-dev"}});
    let account = session_reply(200, &reply).unwrap();
    assert_eq!(account.roles, vec!["viewer"]);
    assert_eq!(account.tenant_id, "acct-fixture");
    for reason in [
        "identity-session-invalid",
        "central-account-session-expired",
        "central-account-session-revoked",
    ] {
        let denied = session_reply(
            401,
            &json!({"ok":false,"error":"Canonical session refusal","reasons":[reason]}),
        )
        .unwrap_err();
        assert_eq!(denied.status, 401);
        assert_eq!(denied.reason, reason);
    }
    let mut enterprise = reply.clone();
    enterprise["session"]["entitlementsSource"] = json!("enterprise-api");
    assert_eq!(
        session_reply(200, &enterprise).unwrap_err().reason,
        "browser_session_constraints_unavailable"
    );
    let mut offline = reply;
    offline["session"]["identitySource"] = json!("codevalanche-account-offline");
    offline["session"]["entitlementsSource"] = json!("database");
    assert!(session_reply(200, &offline)
        .unwrap()
        .disabled_actions
        .contains(&"audit.read".into()));
}
#[test]
fn auditor_editor_and_local_constraints_keep_action_rules() {
    let mut subject = AuthenticatedBrowserSubject {
        tenant_id: "fixture".into(),
        user_id: "fixture-user".into(),
        roles: vec!["owner".into(), "auditor".into()],
        disabled_actions: vec![],
        project_roles: HashMap::new(),
        constraints_available: true,
    };
    assert!(authorize(&subject, "GET", "/api/codevalanche-desktop/browser/consent").is_ok());
    assert!(authorize(
        &subject,
        "POST",
        "/api/codevalanche-desktop/browser/consent"
    )
    .is_err());
    subject.roles = vec!["editor".into()];
    assert!(authorize(
        &subject,
        "POST",
        "/api/codevalanche-desktop/browser/screenshot"
    )
    .is_ok());
    assert!(authorize(
        &subject,
        "POST",
        "/api/codevalanche-desktop/browser/history"
    )
    .is_err());
    subject.roles = vec!["tenant_admin".into(), "auditor".into()];
    assert!(authorize(
        &subject,
        "POST",
        "/api/codevalanche-desktop/browser/screenshot"
    )
    .is_err());
    subject.roles = vec!["owner".into()];
    subject.disabled_actions = vec!["workspace.read".into()];
    assert_eq!(
        authorize(
            &subject,
            "HEAD",
            "/api/codevalanche-desktop/browser/history"
        )
        .unwrap_err()
        .reason,
        "local-constraint"
    );
}

#[test]
fn canonical_project_membership_is_kept_without_escalating_global_roles() {
    let reply = json!({"ok":true,"session":{"tenantId":"tenant","userId":"actor","globalRoles":["viewer"],"projectRoles":{"project":["editor"]},"entitlementsSource":"local-dev"}});
    let subject = session_reply(200, &reply).unwrap();
    assert_eq!(subject.roles, vec!["viewer"]);
    assert_eq!(
        subject.project_roles.get("project").unwrap(),
        &vec!["editor"]
    );
    assert!(authorize(
        &subject,
        "POST",
        "/api/codevalanche-desktop/browser/screenshot"
    )
    .is_err());
    let mut enterprise = reply;
    enterprise["session"]["entitlementsSource"] = json!("enterprise-api");
    assert!(
        !session_identity_reply(200, &enterprise)
            .unwrap()
            .constraints_available
    );
    assert_eq!(session_reply(200, &enterprise).unwrap_err().status, 503);
}
