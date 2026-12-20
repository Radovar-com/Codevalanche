//! `accounts`, `accounts/events` and `accounts/feedback` against Node's: every
//! request of tests/fixtures/fn7-l7b/accounts-node.json (Node's real
//! `handleAccountOperation`, scripts/fn7/accounts-oracle.mjs) replayed over the
//! shell's custody with the same clock and the same scripted account service.
//! Status, headers, body bytes, the calls made to the account service and
//! whether the session's credential is still held must be Node's. Where the
//! shell relays on purpose (the server's own account service, a body only
//! JavaScript reads, a time only `Date.parse`'s legacy parser reads) the case
//! says so. No network, no real account: every token here is synthetic.
use super::{
    accounts::{retry_after_ms, Accounts, ClaimsOf, Environment, ACCOUNT, EVENTS, FEEDBACK},
    custody::{AccountService, Clock, ServiceConfig, ServiceRequest, ServiceResponse, Spawner, SupabaseCustody},
};
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest},
    session::{AdmittedSession, SessionSource},
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Uri};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};

const FIXTURE: &str = include_str!("../../../../../tests/fixtures/fn7-l7b/accounts-node.json");

type Effect = Arc<Mutex<Option<Box<dyn Fn() + Send + Sync>>>>;

/// The account service: what the step scripts, every call recorded as the
/// oracle records Node's.
struct Upstream {
    setup: AtomicBool,
    user: Value,
    access: String,
    answers: Mutex<VecDeque<Value>>,
    calls: Mutex<Vec<Value>>,
    effect: Effect,
}

impl AccountService for Upstream {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        if self.setup.load(Ordering::SeqCst) {
            // The identity check admission makes.
            return Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: serde_json::to_vec(&self.user).unwrap() });
        }
        let mut body: Option<Value> = if request.body.is_empty() { None } else { Some(serde_json::from_slice(request.body).unwrap()) };
        let request_id = body.as_ref().and_then(|body| body.get("requestId")).and_then(Value::as_str).map(str::to_owned);
        if let Some(id) = &request_id {
            assert!(uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.get_version_num() == 4), "request id {id}");
            body.as_mut().unwrap()["requestId"] = json!("<request-id>");
        }
        self.calls.lock().unwrap().push(json!({
            "method": request.method,
            "url": request.url,
            "apikey": request.apikey,
            "bearer": if request.bearer == self.access { "<access-token>" } else { "<other-token>" },
            "contentType": request.content_type,
            "body": body,
        }));
        // Node's fake threw on a call nobody scripted, which its code reads as a
        // transport failure; the recorded calls still say whether it was expected.
        let Some(answer) = self.answers.lock().unwrap().pop_front() else { return Err(()) };
        if answer["effect"] == "forget" {
            if let Some(effect) = self.effect.lock().unwrap().as_ref() {
                effect();
            }
        }
        if answer["throws"] == true {
            return Err(());
        }
        let substitute = |value: &Value| -> Value {
            fn walk(value: &Value, id: &Option<String>) -> Value {
                match value {
                    Value::String(text) if text == "{{requestId}}" => id.as_ref().map_or(Value::Null, |id| json!(id)),
                    Value::Array(items) => Value::Array(items.iter().map(|item| walk(item, id)).collect()),
                    Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), walk(item, id))).collect()),
                    other => other.clone(),
                }
            }
            walk(value, &request_id)
        };
        let body = if let Some(raw) = answer["raw"].as_str() {
            raw.as_bytes().to_vec()
        } else if let Some(size) = answer["big"].as_u64() {
            serde_json::to_vec(&json!({"apiVersion": 2, "requestId": request_id, "ok": true, "data": {"pad": "x".repeat(size as usize)}})).unwrap()
        } else if answer.get("body").is_some() {
            serde_json::to_vec(&substitute(&answer["body"])).unwrap()
        } else {
            vec![]
        };
        let retry_after = answer["headers"]["retry-after"].as_str().map(|value| value.trim().to_owned());
        Ok(ServiceResponse { status: answer["status"].as_u64().unwrap_or(200) as u16, content_type: None, retry_after, body })
    }
}

fn clock_of(at: &Arc<AtomicU64>) -> Clock {
    let at = at.clone();
    Arc::new(move || f64::from_bits(at.load(Ordering::SeqCst)))
}

fn inline() -> Spawner {
    Arc::new(|job| job())
}

fn base_environment(fixture: &Value) -> HashMap<String, String> {
    HashMap::from([
        ("NODE_ENV".into(), "production".into()),
        ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(), fixture["launch"].as_str().unwrap().into()),
        ("CODEVALANCHE_ACCOUNT_V2_ENABLED".into(), "1".into()),
        ("CODEVALANCHE_ACCOUNTS_BACKEND".into(), "supabase".into()),
        ("CODEVALANCHE_SUPABASE_URL".into(), "https://acct.test".into()),
        ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY".into(), fixture["key"].as_str().unwrap().into()),
        ("PORT".into(), "3999".into()),
    ])
}

fn environment(fixture: &Value, case: &Value) -> HashMap<String, String> {
    let mut values = base_environment(fixture);
    for (key, value) in case["env"].as_object().unwrap() {
        match value.as_str() {
            Some(text) => values.insert(key.clone(), text.to_owned()),
            None => values.remove(key),
        };
    }
    values
}

/// Cases Node answers from the server's own account service (Keycloak and the
/// insights database): the shell leaves them to Node.
const SERVICE_CASES: [&str; 7] = [
    "overview_v2_not_enabled",
    "overview_backend_not_supabase",
    "legacy_account_is_the_old_service",
    "legacy_events_is_the_old_service",
    "legacy_backend_not_supabase",
    "legacy_feedback_for_a_local_session_is_the_old_service",
    // No feedback service resolves from a URL that has a path: the old service.
    "legacy_feedback_url_with_path",
];

/// Whether the shell relays this request on purpose, and why.
fn relays_on_purpose(case: &Value, step: &Value) -> Option<&'static str> {
    if step["method"] != "OPTIONS" && SERVICE_CASES.contains(&case["name"].as_str().unwrap()) {
        return Some("the server's account service");
    }
    if let Some(text) = step["body"].as_str() {
        if text.contains("\\ud800") {
            return Some("a lone surrogate escape only JSON.parse reads");
        }
        // The event time is read by `Date.parse`: only the ECMAScript format is the shell's.
        if step["path"] == EVENTS {
            let shaped = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$").unwrap();
            let parsed: Value = serde_json::from_str(text).unwrap_or(Value::Null);
            if parsed["event"]["occurredAt"].as_str().is_some_and(|time| !shaped.is_match(time)) {
                return Some("an event time outside the ECMAScript format");
            }
        }
        return None;
    }
    if step["path"] == EVENTS {
        let shaped = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$").unwrap();
        if step["body"]["event"]["occurredAt"].as_str().is_some_and(|time| !shaped.is_match(time)) {
            return Some("an event time outside the ECMAScript format");
        }
    }
    None
}

fn pairs(headers: &[(String, String)]) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = headers.iter().map(|(name, value)| (name.to_ascii_lowercase(), value.clone())).collect();
    pairs.sort();
    pairs
}

fn platform_normalised(mut calls: Vec<Value>) -> Vec<Value> {
    for call in &mut calls {
        if call["body"]["event"]["platform"].is_string() {
            call["body"]["event"]["platform"] = json!("<platform>");
        }
    }
    calls
}

#[test]
fn the_retry_after_hint_reads_what_node_reads() {
    // 2026-11-03T00:00:00Z
    let now = 1_793_664_000_000.0;
    assert_eq!(retry_after_ms(Some("120"), now), Some(120_000));
    assert_eq!(retry_after_ms(Some("  7 "), now), Some(7_000));
    assert_eq!(retry_after_ms(Some("0"), now), Some(0));
    assert_eq!(retry_after_ms(Some("1.5"), now), None);
    assert_eq!(retry_after_ms(Some("-1"), now), None);
    assert_eq!(retry_after_ms(Some(""), now), None);
    assert_eq!(retry_after_ms(None, now), None);
    assert_eq!(retry_after_ms(Some("99999999999999999999"), now), Some(9_007_199_254_740_991));
    assert_eq!(retry_after_ms(Some(&"9".repeat(129)), now), None);
    assert_eq!(retry_after_ms(Some("Tue, 03 Nov 2026 00:01:00 GMT"), now), Some(60_000));
    assert_eq!(retry_after_ms(Some("Tuesday, 03-Nov-26 00:01:00 GMT"), now), Some(60_000));
    assert_eq!(retry_after_ms(Some("Tue Nov  3 00:01:00 2026"), now), Some(60_000));
    assert_eq!(retry_after_ms(Some("Tue, 03 Nov 2026 00:00:60 GMT"), now), Some(60_000));
    assert_eq!(retry_after_ms(Some("Mon, 02 Nov 2026 00:00:00 GMT"), now), Some(0));
    assert_eq!(retry_after_ms(Some("Tue, 31 Nov 2026 00:00:00 GMT"), now), None);
    assert_eq!(retry_after_ms(Some("Tue, 03 Nov 2026 24:00:00 GMT"), now), None);
    assert_eq!(retry_after_ms(Some("Tue, 03 Xyz 2026 00:00:00 GMT"), now), None);
    // A two digit year more than 50 years ahead is the century before.
    assert_eq!(retry_after_ms(Some("Sunday, 06-Nov-94 08:49:37 GMT"), now), Some(0));
}

#[test]
fn the_row_matches_the_three_paths_and_the_methods_next_exports() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let upstream = Arc::new(Upstream {
        setup: AtomicBool::new(false),
        user: Value::Null,
        access: String::new(),
        answers: Mutex::default(),
        calls: Mutex::default(),
        effect: Arc::default(),
    });
    let at = Arc::new(AtomicU64::new(1.0f64.to_bits()));
    let custody = SupabaseCustody::new(ServiceConfig::default(), upstream, clock_of(&at), inline());
    let claims: ClaimsOf = Arc::new(|_| None);
    let route = Accounts::new(custody, Environment::from_values(&base_environment(&fixture)), claims, clock_of(&at));
    for path in [ACCOUNT, EVENTS, FEEDBACK] {
        assert!(route.matches(path));
    }
    assert!(!route.matches("/api/codevalanche/accounts/admin"));
    assert!(!route.matches("/api/codevalanche/accounts/adoption"));
    assert!(!route.matches("/api/codevalanche/accounts/"));
    assert_eq!(route.methods().iter().map(|(method, _)| *method).collect::<Vec<_>>(), ["GET", "POST", "OPTIONS"]);
    assert_eq!(route.max_body(&Method::GET, "accounts.read"), 0);
    assert!(route.max_body(&Method::POST, "accounts.write") > 24_000);
}
