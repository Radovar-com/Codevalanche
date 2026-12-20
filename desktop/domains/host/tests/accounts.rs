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
            json!({"user":{"id":USER},"policy":{"status":"active"},"sessions":[{"id":SESSION,"userAgent":"Test PC","createdAt":"2026-10-28","lastSeenAt":null,"current":true}]})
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
