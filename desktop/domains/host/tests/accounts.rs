use codevalanche_desktop_host_domain::accounts::*;
use serde_json::{json, Value};
use std::sync::Mutex;
const USER: &str = "11111111-1111-4111-8111-111111111111";
const SESSION: &str = "22222222-2222-4222-8222-222222222222";
struct Provider(Mutex<Vec<Value>>);
impl AccountProvider for Provider {
    fn request(&self, _: &AccountContext, body: Value) -> Result<Value, AccountError> {
        self.0.lock().unwrap().push(body.clone());
        Ok(if body["action"] == "account.overview" {
            overview()
        } else {
            json!({"ok":true})
        })
    }
    fn end_revoked_session(&self, _: &AccountContext, id: &str) -> Result<(), AccountError> {
        self.0.lock().unwrap().push(json!({"endRevoked":id}));
        Ok(())
    }
    fn feedback(
        &self,
        _: &AccountContext,
        category: &str,
        message: &str,
    ) -> Result<(), AccountError> {
        self.0
            .lock()
            .unwrap()
            .push(json!({"category":category,"message":message}));
        Ok(())
    }
}
fn overview() -> Value {
    json!({
        "user": {"id": USER, "email": null, "displayName": "Test", "bio": "", "emailVerified": true, "later": 1},
        "principal": {"userId": USER, "sessionId": SESSION, "clientId": null, "aal": "aal1", "mfaVerifiedAt": null, "emailVerified": true},
        "policy": {"status": "active", "suspendedUntil": null, "policyVersion": 1, "limits": {"enabled": true, "maxHosts": 1, "maxControllers": 1, "maxConcurrentRuns": 1}},
        "signInMethods": [{"id": "m1", "provider": "google", "createdAt": null}],
        "sessions": [{"id": SESSION, "userAgent": "Test PC", "createdAt": "2026-10-28", "lastSeenAt": null, "current": true}],
        "deletion": null, "analyticsConsent": false, "consentGeneration": null, "later": {"kept": false}
    })
}
struct Fixed(Value);
impl AccountProvider for Fixed {
    fn request(&self, _: &AccountContext, _: Value) -> Result<Value, AccountError> {
        Ok(self.0.clone())
    }
    fn end_revoked_session(&self, _: &AccountContext, _: &str) -> Result<(), AccountError> {
        unreachable!()
    }
    fn feedback(&self, _: &AccountContext, _: &str, _: &str) -> Result<(), AccountError> {
        unreachable!()
    }
}
fn shown(data: Value) -> (u16, Value) {
    let provider = Fixed(data);
    let reply = AccountsDomain::new(&provider, true).handle(AccountRoute::Account, "GET", None, Some(&context()), 1_000, None);
    (reply.status, reply.body)
}
fn context() -> AccountContext {
    AccountContext {
        source: "supabase-account".into(),
        user_id: USER.into(),
        session_id: SESSION.into(),
    }
}
fn identity() -> Value {
    json!({"userId":USER,"sessionId":SESSION})
}
#[test]
fn account_overview_retains_device_projection_and_public_json() {
    let provider = Provider(Mutex::new(vec![]));
    let domain = AccountsDomain::new(&provider, true);
    let reply = domain.handle(
        AccountRoute::Account,
        "GET",
        None,
        Some(&context()),
        1_000,
        None,
    );
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body["backend"], "supabase");
    assert_eq!(reply.body["user"]["status"], "active");
    assert_eq!(reply.body["user"]["createdAt"], Value::Null);
    assert_eq!(
        reply.body["devices"][0],
        json!({"id":SESSION,"displayName":"Test PC","startedAt":"2026-10-28","lastSeenAt":null,"current":true})
    );
}
/// Every overview the older Node server was recorded answering, byte for byte.
#[test]
fn the_overview_is_written_exactly_as_it_was_recorded() {
    let recorded: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/fn7-l7b/accounts-node.json")).unwrap();
    let steps = recorded["cases"].as_array().unwrap().iter().filter_map(|case| case["steps"].as_array()).flatten();
    let mut compared = 0;
    for body in steps.filter_map(|step| step["expected"]["body"].as_str()).filter(|body| body.contains("\"principal\"")) {
        let mut sent: Value = serde_json::from_str(body).unwrap();
        for added in ["ok", "backend", "devices", "connectedApplications", "manageUrl"] {
            sent.as_object_mut().unwrap().remove(added);
        }
        for added in ["status", "createdAt"] {
            sent["user"].as_object_mut().unwrap().remove(added);
        }
        let (status, reply) = shown(sent);
        assert_eq!((status, reply.to_string().as_str()), (200, body));
        compared += 1;
    }
    assert!(compared >= 20, "{compared}");
}
#[test]
fn an_overview_is_refused_whole_when_a_field_is_missing_and_leaves_newer_fields_out() {
    let (status, reply) = shown(overview());
    assert_eq!(status, 200);
    assert_eq!((reply.get("later"), reply["user"].get("later")), (None, None));
    for path in ["/user/id", "/user/displayName", "/principal/sessionId", "/policy/status", "/policy/limits/maxHosts", "/signInMethods", "/sessions/0/current", "/analyticsConsent"] {
        let (parent, key) = path.rsplit_once('/').unwrap();
        let mut data = overview();
        data.pointer_mut(parent).unwrap().as_object_mut().unwrap().remove(key).unwrap();
        let (status, reply) = shown(data);
        assert_eq!((status, &reply["ok"]), (503, &json!(false)), "{path}");
    }
}
#[test]
fn profile_mutation_checks_expected_identity_before_the_provider() {
    let provider = Provider(Mutex::new(vec![]));
    let domain = AccountsDomain::new(&provider, true);
    let context = context();
    let body = json!({"action":"update_profile","displayName":"Maintainer 🌨️","bio":"","expectedIdentity":identity()});
    let reply = domain.handle(
        AccountRoute::Account,
        "POST",
        Some(&body.to_string()),
        Some(&context),
        1_000,
        Some("application/json"),
    );
    assert_eq!(reply.status, 200);
    assert_eq!(
        provider.0.lock().unwrap()[0],
        json!({"action":"profile.update","displayName":"Maintainer 🌨️","bio":""})
    );
    let mut changed = body;
    changed["expectedIdentity"]["sessionId"] = json!(USER);
    let reply = domain.handle(
        AccountRoute::Account,
        "POST",
        Some(&changed.to_string()),
        Some(&context),
        1_000,
        Some("application/json"),
    );
    assert_eq!(reply.status, 409);
    assert_eq!(reply.body["reason"], "account_context_changed");
    assert_eq!(provider.0.lock().unwrap().len(), 1);
}
#[test]
fn device_revocation_reuses_the_existing_session_owner_after_provider_commit() {
    let provider = Provider(Mutex::new(vec![]));
    let domain = AccountsDomain::new(&provider, true);
    let body = json!({"action":"revoke_device","deviceId":SESSION,"expectedIdentity":identity()});
    let reply = domain.handle(
        AccountRoute::Account,
        "POST",
        Some(&body.to_string()),
        Some(&context()),
        1_000,
        Some("application/json"),
    );
    assert_eq!(reply.status, 200);
    assert_eq!(
        *provider.0.lock().unwrap(),
        vec![
            json!({"action":"sessions.revoke","sessionId":SESSION}),
            json!({"endRevoked":SESSION})
        ]
    );
}
#[test]
fn feedback_is_filtered_and_event_time_and_consent_are_checked() {
    let provider = Provider(Mutex::new(vec![]));
    let domain = AccountsDomain::new(&provider, true);
    let body = json!({"description":"Contact me at secret@example.com\u{0001}","category":"other","consent":true,"expectedIdentity":identity()});
    let reply = domain.handle(
        AccountRoute::Feedback,
        "POST",
        Some(&body.to_string()),
        Some(&context()),
        1_000,
        Some("application/json"),
    );
    assert_eq!(
        reply.body,
        json!({"ok":true,"backend":"supabase","delivery":"confirmed","id":null})
    );
    assert!(!provider.0.lock().unwrap()[0]["message"]
        .as_str()
        .unwrap()
        .contains("secret@example.com"));
    let event = json!({"event":{"eventId":USER,"installationId":SESSION,"eventName":"app_opened","occurredAt":"2026-10-28T00:00:00Z","appVersion":"1.0.1"},"consentGeneration":1,"expectedIdentity":identity()});
    let reply = domain.handle(
        AccountRoute::Events,
        "POST",
        Some(&event.to_string()),
        Some(&context()),
        1_000,
        Some("application/json"),
    );
    assert_eq!(reply.status, 400);
}

#[test]
fn integral_json_number_consent_generation_matches_javascript_safe_integer_semantics() {
    let provider = Provider(Mutex::new(vec![]));
    let domain = AccountsDomain::new(&provider, true);
    let body = json!({"event":{"eventId":USER,"installationId":SESSION,"eventName":"app_opened","occurredAt":"1970-01-01T00:00:01Z","appVersion":"1.0.1"},"consentGeneration":1.0,"expectedIdentity":identity()});
    let reply = domain.handle(
        AccountRoute::Events,
        "POST",
        Some(&body.to_string()),
        Some(&context()),
        1_000,
        Some("application/json"),
    );
    assert_eq!(reply.status, 200);
    assert_eq!(provider.0.lock().unwrap()[0]["consentGeneration"], 1);
}
