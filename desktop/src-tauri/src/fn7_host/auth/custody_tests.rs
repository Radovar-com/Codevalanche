//! The shell's online-account custody against Node's: every step of
//! tests/fixtures/fn7/account-custody-vectors.json (Node's real
//! `supabaseDesktopAccount.ts`, scripts/fn7/generate-account-custody-vectors.mts)
//! replayed with the same clock and the same scripted account service, plus
//! what the vectors cannot show (concurrency, the door, the broker). No
//! network, no real account: every token here is synthetic.
use super::custody::{
    codes, AccountService, BrokerCustody, Clock, ServiceConfig, ServiceDoor, ServiceRequest, ServiceResponse, Spawner,
    SupabaseCustody,
};

#[path = "custody_traffic_tests.rs"]
mod traffic_tests;
#[path = "custody_watch_tests.rs"]
mod watch_tests;
use base64::Engine;
use codevalanche_desktop_host_domain::auth::{
    OidcBroker, OidcConfig, OidcConfiguration, OidcEntropy, OidcFailure, OidcHttpRequest, OidcHttpResponse, OidcTransport,
};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Duration,
};

const VECTORS: &str = include_str!("../../../../../tests/fixtures/fn7/account-custody-vectors.json");

/// The scripted account service: one queue of answers per step, every request
/// recorded as Node's stand-in fetcher records it.
#[derive(Default)]
struct Scripted {
    answers: Mutex<VecDeque<Value>>,
    requests: Mutex<Vec<Value>>,
}

impl AccountService for Scripted {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        self.requests.lock().unwrap().push(json!({
            "method": request.method,
            "url": request.url,
            "authorization": format!("Bearer {}", request.bearer),
            "apikey": request.apikey,
        }));
        assert_eq!(request.timeout_ms, 8_000);
        let answer = self.answers.lock().unwrap().pop_front().ok_or(())?;
        if answer.get("throws").is_some() {
            return Err(());
        }
        let body = match (answer.get("bodyBase64"), answer.get("body")) {
            (Some(Value::String(encoded)), _) => base64::engine::general_purpose::STANDARD.decode(encoded).unwrap(),
            (_, Some(Value::String(text))) => text.as_bytes().to_vec(),
            _ => vec![],
        };
        assert!(body.len() <= request.max_response_bytes || request.max_response_bytes == 0);
        Ok(ServiceResponse { status: answer["status"].as_u64().unwrap() as u16, content_type: None, retry_after: answer["retryAfter"].as_str().map(str::to_owned), body })
    }
}

fn fixed_clock(at: &Arc<AtomicU64>) -> Clock {
    let at = at.clone();
    Arc::new(move || f64::from_bits(at.load(Ordering::SeqCst)))
}

fn inline() -> Spawner {
    Arc::new(|job| job())
}

/// Random references named in the order they first appear, as the generator names them.
#[derive(Default)]
struct Labels {
    known: Vec<(String, String)>,
    sessions: usize,
    refreshes: usize,
}

impl Labels {
    fn label(&mut self, raw: &str) -> String {
        if let Some((_, label)) = self.known.iter().find(|(known, _)| known == raw) {
            return label.clone();
        }
        let label = if raw.starts_with("refresh:") {
            self.refreshes += 1;
            format!("refresh#{}", self.refreshes)
        } else {
            self.sessions += 1;
            format!("session#{}", self.sessions)
        };
        self.known.push((raw.to_owned(), label.clone()));
        label
    }
    fn name(&self, raw: &str) -> String {
        self.known.iter().find(|(known, _)| known == raw).map(|(_, label)| label.clone()).unwrap_or_else(|| raw.to_owned())
    }
    fn resolve(&self, reference: &Value) -> Option<String> {
        match reference {
            Value::Null => None,
            Value::String(raw) => Some(raw.clone()),
            other => {
                let label = other["label"].as_str().unwrap();
                Some(
                    self.known
                        .iter()
                        .find(|(_, known)| known == label)
                        .map(|(raw, _)| raw.clone())
                        .unwrap_or_else(|| format!("missing-{label}")),
                )
            }
        }
    }
}

/// Numbers compared by value (Node writes `1800000015000`, serde `1800000015000.0`).
fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same(v, w))),
        _ => left == right,
    }
}

fn number(value: Option<f64>) -> Value {
    value.map_or(Value::Null, |n| json!(n))
}

/// Node's recorded error against the shell's: an unnamed Node exception is
/// the shell's `account_status_unavailable` (both an unavailability).
fn error_matches(expected: &str, actual: &str) -> bool {
    expected == actual || (expected == "unrecognized" && actual == codes::STATUS_UNAVAILABLE)
}

/// The original vectors describe the nonblocking Node reader. Project only
/// the changed waiting result and publication window for the native reader.
/// The service script, requests, identity, expiry and strikes stay identical.
fn waiting_step(name: &str, step: &Value) -> Value {
    let mut next = step.clone();
    if step["op"] != "verify" || !step["result"]["user"].is_object() { return next; }
    if step["store"][0]["strikes"] == 1 {
        next["result"] = json!({"error":codes::STATUS_UNAVAILABLE});
        next["store"][0]["verifiedUntil"] = Value::Null;
        next["published"] = json!({});
    } else if step["store"] == json!([]) {
        next["result"] = json!({"error":match name {
            "verify-identity-ends-at-once" | "verify-session-id-gone-ends-at-once" => codes::SUBJECT_MISMATCH,
            "verify-email-ends-at-once" => codes::EMAIL_VERIFICATION_REQUIRED,
            "verify-two-strikes-end-session" | "verify-transient-keeps-strike" => codes::SESSION_REVOKED,
            _ => panic!("unexpected change in {name}"),
        }});
    } else if name == "verify-window-over-swr-confirms" {
        next["result"]["user"] = step["store"][0]["user"].clone();
    }
    // Leave room between the scripted outages for each bounded retry delay.
    if name == "verify-transient-keeps-strike" {
        next["at"] = json!(step["at"].as_u64().unwrap() + (step["at"].as_u64().unwrap() - 1_800_000_000_000) * 4);
    }
    next
}

fn replay(vector: &Value) -> usize {
    let name = vector["name"].as_str().unwrap();
    let env: HashMap<String, String> = vector["env"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned()))
        .collect();
    let service = Arc::new(Scripted::default());
    let at = Arc::new(AtomicU64::new(0));
    let custody = SupabaseCustody::new(ServiceConfig::from_values(&env), service.clone(), fixed_clock(&at), inline());
    let mut labels = Labels::default();
    let compact = vector["compact"].as_bool().unwrap();
    let steps = vector["steps"].as_array().unwrap();
    for (index, original) in steps.iter().enumerate() {
        let step = &waiting_step(name, original);
        let context = format!("{name} step {index} ({})", step["op"]);
        at.store(step["at"].as_f64().unwrap().to_bits(), Ordering::SeqCst);
        *service.answers.lock().unwrap() = step["service"].as_array().cloned().unwrap_or_default().into();
        service.requests.lock().unwrap().clear();
        let text = |key: &str| step[key].as_str();
        let subject = text("subject").unwrap_or("");
        let failed = |code: &str| json!({"error": code});
        let result = match step["op"].as_str().unwrap() {
            "remember" => {
                custody.remember_tokens(text("idToken"), text("accessToken"), &step["expiresInSeconds"]);
                Value::Null
            }
            "fill" => {
                let from = step["from"].as_u64().unwrap();
                for n in from..from + step["count"].as_u64().unwrap() {
                    custody.remember_tokens(Some(&format!("fill-{n}")), Some(&format!("access-fill-{n}")), &json!(3600));
                }
                Value::Null
            }
            "rememberRefresh" => {
                let reference = custody.remember_refresh(text("accessToken"), &step["expiresInSeconds"]);
                json!({"reference": reference.map(|raw| labels.label(&raw))})
            }
            "admitIdentity" => match custody.admit_identity(text("idToken").unwrap(), subject) {
                Ok(admitted) => json!({"user": admitted.user, "reference": labels.label(&admitted.reference)}),
                Err(code) => failed(code),
            },
            "admitRefresh" => {
                let reference = labels.resolve(&step["reference"]).unwrap_or_default();
                match custody.admit_refresh(&reference, subject) {
                    Ok(admitted) => json!({"user": admitted.user, "reference": labels.label(&admitted.reference)}),
                    Err(code) => failed(code),
                }
            }
            "verify" => match custody.verify(labels.resolve(&step["reference"]).as_deref(), subject) {
                Ok(user) => json!({"user": user}),
                Err(code) => failed(code),
            },
            "verifyAccess" => match custody.verify_access(text("token").unwrap(), subject) {
                Ok(user) => json!({"user": user}),
                Err(code) => failed(code),
            },
            "forget" => {
                custody.forget(&labels.resolve(&step["reference"]).unwrap_or_default());
                Value::Null
            }
            "endRevoked" => {
                let outcome = custody.end_revoked(labels.resolve(&step["reference"]).as_deref(), subject, text("sessionId").unwrap());
                json!({"outcome": outcome})
            }
            "revoke" => match custody.revoke_at_provider(text("accessToken").unwrap()) {
                Ok(outcome) => json!({"outcome": outcome}),
                Err(code) => failed(code),
            },
            "dropUser" => {
                custody.drop_confirmation(&labels.resolve(&step["reference"]).unwrap_or_default());
                Value::Null
            }
            other => panic!("{context}: unknown op {other}"),
        };
        match (step["result"].get("error").and_then(Value::as_str), result.get("error").and_then(Value::as_str)) {
            (Some(expected), Some(actual)) => assert!(error_matches(expected, actual), "{context}: error {actual}, Node {expected}"),
            _ => assert!(same(&step["result"], &result), "{context}: result {result}, Node {}", step["result"]),
        }
        let requests = Value::Array(service.requests.lock().unwrap().clone());
        assert!(same(&step["requests"], &requests), "{context}: requests {requests}, Node {}", step["requests"]);
        assert_eq!(step["unused"].as_u64().unwrap() as usize, service.answers.lock().unwrap().len(), "{context}: unused answers");
        let held = custody.snapshot();
        if compact {
            let sessions: Vec<String> = held.iter().filter(|entry| entry.subject.is_some()).map(|entry| labels.name(&entry.key)).collect();
            assert_eq!(step["size"].as_u64().unwrap() as usize, held.len(), "{context}: size");
            assert_eq!(step["first"].as_str().map(str::to_owned), held.first().map(|entry| labels.name(&entry.key)), "{context}: first");
            assert_eq!(step["last"].as_str().map(str::to_owned), held.last().map(|entry| labels.name(&entry.key)), "{context}: last");
            assert_eq!(step["sessions"], json!(sessions), "{context}: sessions");
        } else {
            let store: Vec<Value> = held
                .iter()
                .map(|entry| {
                    json!({
                        "key": labels.name(&entry.key), "subject": entry.subject, "user": entry.user,
                        "verifiedUntil": number(entry.verified_until), "lastVerifiedAt": number(entry.last_verified_at),
                        "strikes": entry.strikes, "expires": entry.expires,
                    })
                })
                .collect();
            assert!(same(&step["store"], &Value::Array(store.clone())), "{context}: store {store:?}, Node {}", step["store"]);
        }
        let published: Map<String, Value> =
            custody.published(None).into_iter().map(|(key, value)| (labels.name(&key), value)).collect();
        assert!(same(&step["published"], &Value::Object(published.clone())), "{context}: published {published:?}, Node {}", step["published"]);
    }
    steps.len()
}

/// An account service whose answer waits for the test, counting calls.
struct Gate {
    open: Mutex<bool>,
    opened: Condvar,
    calls: AtomicUsize,
    answer: Mutex<Value>,
}

impl Gate {
    fn new(answer: Value) -> Arc<Self> {
        Arc::new(Self { open: Mutex::new(false), opened: Condvar::new(), calls: AtomicUsize::new(0), answer: Mutex::new(answer) })
    }
    fn release(&self) {
        *self.open.lock().unwrap() = true;
        self.opened.notify_all();
    }
}

impl AccountService for Gate {
    fn send(&self, _: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let mut open = self.open.lock().unwrap();
        while !*open {
            open = self.opened.wait(open).unwrap();
        }
        Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: serde_json::to_vec(&*self.answer.lock().unwrap()).unwrap() })
    }
}

fn confirmed_user(subject: &str) -> Value {
    json!({"sub": subject, "session_id": "session-1", "email": "a@example.invalid", "email_verified": true})
}

const V1: [(&str, &str); 2] =
    [("CODEVALANCHE_SUPABASE_URL", "https://accounts.invalid/"), ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_tests")];

fn v1() -> ServiceConfig {
    ServiceConfig::from_values(&V1.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect())
}

/// One session admitted with the gate open, which then closes.
fn admitted(gate: &Arc<Gate>, at: &Arc<AtomicU64>, spawner: Spawner) -> (Arc<SupabaseCustody>, String) {
    let custody = SupabaseCustody::new(v1(), gate.clone(), fixed_clock(at), spawner);
    gate.release();
    custody.remember_tokens(Some("id"), Some("access"), &Value::Null);
    let reference = custody.admit_identity("id", "s").unwrap().reference;
    *gate.open.lock().unwrap() = false;
    gate.calls.store(0, Ordering::SeqCst);
    (custody, reference)
}

#[test]
fn concurrent_waiting_verifications_share_one_recheck() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let (custody, reference) = admitted(&gate, &at, inline());
    custody.drop_confirmation(&reference);
    let waiters: Vec<_> = (0..4)
        .map(|_| {
            let (custody, reference) = (custody.clone(), reference.clone());
            std::thread::spawn(move || custody.verify(Some(&reference), "s"))
        })
        .collect();
    while gate.calls.load(Ordering::SeqCst) == 0 {
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_millis(50));
    gate.release();
    for waiter in waiters {
        assert_eq!(waiter.join().unwrap().unwrap(), confirmed_user("s"));
    }
    assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn stale_while_revalidate_answers_at_once_and_rechecks_once() {
    // The nonblocking reader answers at once with UNCONFIRMED. All three
    // readers defer their data until the same outstanding job settles.
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let jobs: Arc<Mutex<Vec<Box<dyn FnOnce() + Send>>>> = Arc::default();
    let deferred: Spawner = {
        let jobs = jobs.clone();
        Arc::new(move |job| jobs.lock().unwrap().push(job))
    };
    let (custody, reference) = admitted(&gate, &at, deferred);
    at.store(1_020_000f64.to_bits(), Ordering::SeqCst);
    for _ in 0..3 {
        assert_eq!(custody.verify_without_waiting(Some(&reference), "s"), Err(super::custody::UNCONFIRMED));
    }
    assert_eq!(jobs.lock().unwrap().len(), 1, "one recheck in flight, shared");
    gate.release();
    let job = jobs.lock().unwrap().pop().unwrap();
    job();
    assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
    let view = custody.snapshot().into_iter().find(|entry| entry.key == reference).unwrap();
    assert_eq!(view.verified_until, Some(1_035_000.0));
    assert!(custody.present(&reference, "s"));
    assert!(!custody.present(&reference, "other"));
}

#[test]
fn a_recheck_never_touches_a_session_replaced_while_it_ran() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let jobs: Arc<Mutex<Vec<Box<dyn FnOnce() + Send>>>> = Arc::default();
    let deferred: Spawner = {
        let jobs = jobs.clone();
        Arc::new(move |job| jobs.lock().unwrap().push(job))
    };
    let (custody, reference) = admitted(&gate, &at, deferred);
    *gate.answer.lock().unwrap() = confirmed_user("other");
    at.store(1_020_000f64.to_bits(), Ordering::SeqCst);
    assert_eq!(custody.verify_without_waiting(Some(&reference), "s"), Err(super::custody::UNCONFIRMED));
    // Signed out while the recheck ran: its identity failure removes nothing new.
    custody.forget(&reference);
    gate.release();
    let job = jobs.lock().unwrap().pop().unwrap();
    job();
    assert!(custody.snapshot().is_empty());
    assert_eq!(custody.verify(Some(&reference), "s"), Err(codes::SESSION_EXPIRED));
}

#[test]
fn tokens_never_leave_custody() {
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let service = Arc::new(Scripted::default());
    service.answers.lock().unwrap().push_back(json!({"status": 200, "body": confirmed_user("s").to_string()}));
    let custody = SupabaseCustody::new(v1(), service, fixed_clock(&at), inline());
    custody.remember_tokens(Some("private-id-token"), Some("private-access-token"), &json!(60));
    let admitted = custody.admit_identity("private-id-token", "s").unwrap();
    let visible = format!(
        "{:?} {} {} {:?}",
        custody.snapshot(),
        Value::Object(custody.published(None)),
        admitted.user,
        admitted.reference
    );
    assert!(!visible.contains("private-access-token") && !visible.contains("private-id-token"));
}

#[test]
fn the_door_refuses_before_any_connection() {
    let door = ServiceDoor::system().expect("tls");
    let request = |url: &'static str, bearer: &'static str| ServiceRequest {
        method: "GET",
        url,
        bearer,
        apikey: "sb_publishable_tests",
        content_type: None,
        body: &[],
        timeout_ms: 50,
        max_response_bytes: 1024,
    };
    for url in [
        "http://1.1.1.1/functions/v1/codevalanche-account",
        "https://127.0.0.1/functions/v1/codevalanche-account",
        "https://10.0.0.1/",
        "https://192.168.1.1/",
        "https://169.254.169.254/",
        "https://[::1]/",
        "https://user:pw@1.1.1.1/",
        "https://localhost/",
    ] {
        assert!(door.send(&request(url, "token")).is_err(), "{url}");
    }
    // A header `fetch` would refuse never reaches the wire either.
    assert!(door.send(&request("https://1.1.1.1/", "tok\nen")).is_err());
    assert!(door.send(&request("https://1.1.1.1/", "tokén")).is_err());
}

/// A synthetic identity provider for the broker: discovery, then scripted token answers.
struct Idp(Mutex<VecDeque<Value>>);
impl OidcTransport for Idp {
    fn send(&self, request: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure> {
        let body = if request.method == "GET" {
            json!({
                "issuer": "https://accounts.example.test/realm",
                "authorization_endpoint": "https://accounts.example.test/authorize",
                "token_endpoint": "https://accounts.example.test/token",
                "jwks_uri": "https://accounts.example.test/jwks",
            })
        } else {
            self.0.lock().unwrap().pop_front().ok_or_else(|| OidcFailure::new(503, "network_error"))?
        };
        Ok(OidcHttpResponse { status: 200, body: serde_json::to_vec(&body).unwrap() })
    }
}
struct Entropy;
impl OidcEntropy for Entropy {
    fn fill(&self, bytes: &mut [u8]) -> Result<(), OidcFailure> {
        bytes.fill(7);
        Ok(())
    }
}

#[test]
fn the_broker_parks_and_revokes_through_the_shells_custody() {
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let service = Arc::new(Scripted::default());
    let custody = SupabaseCustody::new(v1(), service.clone(), fixed_clock(&at), inline());
    let idp = Idp(Mutex::new(
        [
            json!({"access_token": "private-access-1", "id_token": "id-1", "refresh_token": "r-1", "expires_in": 3600}),
            json!({"access_token": "private-access-2", "refresh_token": "r-2", "expires_in": 600}),
            json!({"access_token": "private-access-3", "refresh_token": "r-3"}),
        ]
        .into(),
    ));
    let holder = BrokerCustody(custody.clone());
    let broker = OidcBroker::new(
        OidcConfiguration::configured(OidcConfig {
            issuer_url: "https://accounts.example.test/realm".into(),
            client_id: "desktop".into(),
            scopes: vec!["openid".into()],
            registration_path: None,
            start_url: None,
            enabled_brokers: vec![],
            idp_hints: HashMap::new(),
            fixed_callback_port: None,
            packaged: true,
        }),
        &idp,
        &Entropy,
        &holder,
        true,
    );
    let exchange = broker.execute(
        &serde_json::to_vec(&json!({"action":"exchange","code":"c","codeVerifier":"v","redirectUri":"http://127.0.0.1:41837/callback"})).unwrap(),
        1_000_000,
    );
    assert_eq!(exchange.status, 200, "{}", exchange.body);
    let refresh = broker.execute(&serde_json::to_vec(&json!({"action":"refresh","refreshToken":"r-1"})).unwrap(), 1_000_000);
    assert_eq!(refresh.status, 200);
    let reference = refresh.body["refreshReference"].as_str().unwrap().to_owned();
    assert!(reference.starts_with("refresh:"));
    for reply in [&exchange, &refresh] {
        assert!(!reply.body.to_string().contains("private-access"), "the access token never leaves custody");
    }
    let held = custody.snapshot();
    assert_eq!(held.len(), 2);
    assert_eq!(held[1].expires, 1_600_000.0);
    // Both parked credentials admit through the shell.
    let answers = [json!({"status": 200, "body": confirmed_user("s").to_string()}), json!({"status": 200, "body": confirmed_user("s").to_string()})];
    service.answers.lock().unwrap().extend(answers);
    custody.admit_identity("id-1", "s").unwrap();
    custody.admit_refresh(&reference, "s").unwrap();
    let bearers: Vec<Value> = service.requests.lock().unwrap().iter().map(|r| r["authorization"].clone()).collect();
    assert_eq!(bearers, [json!("Bearer private-access-1"), json!("Bearer private-access-2")]);
    // Revocation: the refreshed access token signs the session out at the provider.
    service.requests.lock().unwrap().clear();
    service.answers.lock().unwrap().push_back(json!({"status": 204, "body": ""}));
    let revoke = broker.execute(&serde_json::to_vec(&json!({"action":"revoke","refreshToken":"r-2"})).unwrap(), 1_000_000);
    assert_eq!(revoke.body, json!({"ok": true, "outcome": "revoked"}));
    let logout = service.requests.lock().unwrap()[0].clone();
    assert_eq!(logout["url"], "https://accounts.invalid/auth/v1/logout?scope=local");
    assert_eq!(logout["authorization"], "Bearer private-access-3");
}

#[test]
fn broker_revocation_reasons_are_nodes() {
    let at = Arc::new(AtomicU64::new(0));
    let unconfigured = BrokerCustody(SupabaseCustody::new(ServiceConfig::default(), Arc::new(Scripted::default()), fixed_clock(&at), inline()));
    use codevalanche_desktop_host_domain::auth::AccountTokenCustody;
    assert_eq!(unconfigured.revoke_access_token("t").unwrap_err().reason, codes::SERVICE_UNCONFIGURED);
    let down = BrokerCustody(SupabaseCustody::new(v1(), Arc::new(Scripted::default()), fixed_clock(&at), inline()));
    let failure = down.revoke_access_token("t").unwrap_err();
    assert_eq!((failure.status, failure.reason.as_str()), (503, "revocation_unavailable"));
}

/// One admitted session in a fresh custody, its service then scripted by the test.
fn relay_fixture() -> (Arc<SupabaseCustody>, Arc<Scripted>, Arc<AtomicU64>, String) {
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let service = Arc::new(Scripted::default());
    let custody = SupabaseCustody::new(v1(), service.clone(), fixed_clock(&at), inline());
    service.answers.lock().unwrap().push_back(json!({"status": 200, "body": confirmed_user("s").to_string()}));
    custody.remember_tokens(Some("private-id"), Some("private-access"), &json!(3600));
    let reference = custody.admit_identity("private-id", "s").unwrap().reference;
    service.requests.lock().unwrap().clear();
    (custody, service, at, reference)
}

fn relay(custody: &Arc<SupabaseCustody>, message: Value) -> (u16, Value) {
    let mut message = message;
    let object = message.as_object_mut().unwrap();
    object.insert("kind".into(), json!("accountCustody"));
    object.entry("protocolVersion").or_insert(json!(1));
    object.entry("generation").or_insert(json!("gen-1"));
    super::custody_relay::answer(Some(custody), &message, "gen-1")
}

#[test]
fn the_relay_refuses_what_is_not_a_custody_request() {
    let (custody, _, _, reference) = relay_fixture();
    assert_eq!(super::custody_relay::handle(br#"{"kind":"liveStateLease"}"#, "gen-1"), None);
    assert_eq!(super::custody_relay::answer(None, &json!({"kind":"accountCustody","protocolVersion":1,"generation":"gen-1","op":"verify","reference":"r","subject":"s"}), "gen-1").0, 503);
    for (message, status) in [
        (json!({"op": "verify", "reference": reference, "subject": "s", "protocolVersion": 2}), 400),
        (json!({"op": "verify", "reference": reference, "subject": "s", "generation": "gen-0"}), 403),
        (json!({"op": "steal", "reference": reference, "subject": "s"}), 400),
        (json!({"op": "verify", "reference": reference, "subject": "s", "token": "x"}), 400),
        (json!({"op": "verify", "reference": reference}), 400),
        (json!({"op": "verify", "reference": 5, "subject": "s"}), 400),
        (json!({"op": "entry", "reference": null, "subject": "s"}), 400),
        (json!({"op": "admitIdentity", "idTokenKey": "not-a-key", "subject": "s"}), 400),
        (json!({"op": "fetch", "reference": reference, "subject": "s", "entryGeneration": 1, "method": "DELETE", "url": "https://accounts.invalid/functions/v1/codevalanche-account", "apikey": "sb_publishable_tests", "contentType": null, "body": null}), 400),
        (json!({"op": "fetch", "reference": reference, "subject": "s", "entryGeneration": 1, "method": "POST", "url": "https://accounts.invalid/functions/v1/codevalanche-account", "apikey": "sb_publishable_tests", "contentType": "text/plain", "body": null}), 400),
    ] {
        assert_eq!(relay(&custody, message.clone()).0, status, "{message}");
    }
}

#[test]
fn the_relay_answers_custody_operations_token_free() {
    let (custody, service, at, reference) = relay_fixture();
    let (status, verified) = relay(&custody, json!({"op": "verify", "reference": reference, "subject": "s"}));
    // The web-remote owner the admission published rides along.
    assert_eq!((status, &verified), (200, &json!({"ok": true, "user": confirmed_user("s"), "expires": 4_600_000.0, "owner": "s"})));
    assert_eq!(relay(&custody, json!({"op": "verify", "reference": reference, "subject": "other"})).1, json!({"ok": false, "error": "account_session_expired"}));
    assert_eq!(relay(&custody, json!({"op": "verify", "reference": null, "subject": "s"})).1["error"], "account_session_expired");
    let (_, held) = relay(&custody, json!({"op": "entry", "reference": reference, "subject": "s"}));
    assert_eq!(held["entry"]["user"], confirmed_user("s"));
    assert_eq!(held["entry"]["expires"], json!(4_600_000.0));
    let generation = held["entry"]["generation"].as_u64().unwrap();
    assert_eq!(relay(&custody, json!({"op": "entry", "reference": reference, "subject": "other"})).1, json!({"ok": true, "entry": null}));
    // Admission by the ID token's key: the ID token itself never crosses.
    custody.remember_tokens(Some("private-id-2"), Some("private-access-2"), &json!(60));
    service.answers.lock().unwrap().push_back(json!({"status": 200, "body": confirmed_user("s").to_string()}));
    let key: String = <sha2::Sha256 as sha2::Digest>::digest(b"private-id-2").iter().map(|b| format!("{b:02x}")).collect();
    let (_, admitted) = relay(&custody, json!({"op": "admitIdentity", "idTokenKey": key, "subject": "s"}));
    assert_eq!(admitted["ok"], true, "{admitted}");
    assert_eq!(admitted["expires"], json!(1_060_000.0));
    let second = admitted["reference"].as_str().unwrap().to_owned();
    assert_eq!(relay(&custody, json!({"op": "admitIdentity", "idTokenKey": key, "subject": "s"})).1["error"], "account_access_token_missing");
    assert_eq!(relay(&custody, json!({"op": "admitRefresh", "reference": "refresh:none", "subject": "s"})).1["error"], "account_access_token_missing");
    // An account call: only the configured function, only its key, the entry's own token.
    let call = |url: &str, apikey: &str, generation: u64| json!({
        "op": "fetch", "reference": reference, "subject": "s", "entryGeneration": generation, "method": "POST",
        "url": url, "apikey": apikey, "contentType": "application/json", "body": "{\"action\":\"account.overview\"}",
    });
    let function = "https://accounts.invalid/functions/v1/codevalanche-account";
    service.answers.lock().unwrap().push_back(json!({"status": 429, "body": "{\"ok\":false}"}));
    let (_, fetched) = relay(&custody, call(function, "sb_publishable_tests", generation));
    assert_eq!((fetched["ok"].clone(), fetched["status"].clone(), fetched["current"].clone()), (json!(true), json!(429), json!(true)));
    assert_eq!(fetched["bodyBase64"], json!(base64::engine::general_purpose::STANDARD.encode("{\"ok\":false}")));
    let sent = service.requests.lock().unwrap().pop().unwrap();
    assert_eq!(sent["authorization"], "Bearer private-access");
    service.requests.lock().unwrap().clear();
    for (url, apikey, generation) in [
        ("https://attacker.invalid/functions/v1/codevalanche-account", "sb_publishable_tests", generation),
        ("https://accounts.invalid/functions/v1/codevalanche-account?x=1", "sb_publishable_tests", generation),
        ("https://accounts.invalid/auth/v1/admin/users", "sb_publishable_tests", generation),
        (function, "sb_publishable_other", generation),
    ] {
        assert_eq!(relay(&custody, call(url, apikey, generation)).1["error"], "fn7_account_relay_refused", "{url}");
    }
    assert_eq!(relay(&custody, call(function, "sb_publishable_tests", generation + 100)).1["error"], "fn7_account_relay_session_gone");
    assert!(service.requests.lock().unwrap().is_empty(), "a refused call never reaches the service");
    // Expired, the entry is gone for every reader.
    at.store(4_600_000f64.to_bits(), Ordering::SeqCst);
    assert_eq!(relay(&custody, call(function, "sb_publishable_tests", generation)).1["error"], "fn7_account_relay_session_gone");
    at.store(1_000_000f64.to_bits(), Ordering::SeqCst);
    // A withdrawal keeps the owner; a sign-out (`forget` naming the subject)
    // withdraws and clears it, and only for that subject.
    assert_eq!(relay(&custody, json!({"op": "forget", "reference": "none"})).1, json!({"ok": true}));
    assert_eq!(custody.web_remote_owner().as_deref(), Some("s"));
    assert_eq!(relay(&custody, json!({"op": "forget", "reference": "none", "subject": 5})).0, 400);
    assert_eq!(relay(&custody, json!({"op": "forget", "reference": "none", "subject": "other"})).1, json!({"ok": true}));
    assert_eq!(custody.web_remote_owner().as_deref(), Some("s"));
    // Sign-out and this device revoked.
    assert_eq!(relay(&custody, json!({"op": "forget", "reference": second, "subject": "s"})).1, json!({"ok": true}));
    assert_eq!(custody.web_remote_owner(), None);
    service.answers.lock().unwrap().push_back(json!({"status": 204, "body": ""}));
    let (_, ended) = relay(&custody, json!({"op": "endRevoked", "reference": reference, "subject": "s", "sessionId": "SESSION-1"}));
    assert_eq!(ended, json!({"ok": true, "outcome": "revoked"}));
    assert!(custody.snapshot().is_empty());
    let everything = format!("{verified}{held}{admitted}{fetched}{ended}");
    assert!(!everything.contains("private-access") && !everything.contains("private-id"));
}

#[test]
fn the_relay_holds_at_most_three_service_calls() {
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let (custody, reference) = admitted(&gate, &at, inline());
    for n in 0..4 {
        custody.remember_tokens(Some(&format!("id-{n}")), Some(&format!("access-{n}")), &Value::Null);
    }
    let callers: Vec<_> = (0..3)
        .map(|n| {
            let custody = custody.clone();
            std::thread::spawn(move || {
                let key: String = <sha2::Sha256 as sha2::Digest>::digest(format!("id-{n}").as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
                relay(&custody, json!({"op": "admitIdentity", "idTokenKey": key, "subject": "s"}))
            })
        })
        .collect();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while gate.calls.load(Ordering::SeqCst) < 3 {
        assert!(std::time::Instant::now() < deadline, "the three admissions never reached the service");
        std::thread::sleep(Duration::from_millis(5));
    }
    let key: String = <sha2::Sha256 as sha2::Digest>::digest(b"id-3").iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(relay(&custody, json!({"op": "admitIdentity", "idTokenKey": key, "subject": "s"})), (503, json!({"ok": false, "error": "account_custody_busy"})));
    // Reads from memory never wait for a slot.
    assert_eq!(relay(&custody, json!({"op": "verify", "reference": reference, "subject": "s"})).0, 200);
    gate.release();
    for caller in callers {
        assert_eq!(caller.join().unwrap().1["ok"], true);
    }
}

/// Waits, without a fixed pause, until `count` hold the recheck in flight.
fn holders_reach(custody: &Arc<SupabaseCustody>, reference: &str, count: usize) {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while custody.recheck_holders(reference) < count {
        assert!(std::time::Instant::now() < deadline, "{count} never held the recheck");
        std::thread::yield_now();
    }
}

/// Etapa 3 / 1: a recheck whose thread is refused still ends. Every caller
/// waiting on it gets an answer (a failure), and the next verification starts
/// afresh and confirms.
#[test]
fn e3_1_a_refused_recheck_thread_still_answers_every_waiter() {
    use super::custody::{thread_spawner, REFUSE_RECHECK_THREAD, UNCONFIRMED};
    use std::sync::mpsc;
    let gate = Gate::new(confirmed_user("s"));
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    // The production spawner, refused once, after the waiters joined the recheck.
    let (go, go_wait) = mpsc::channel::<()>();
    let go_wait = Arc::new(Mutex::new(go_wait));
    let refusing: Spawner = Arc::new(move |job| {
        let _ = go_wait.lock().unwrap().recv_timeout(Duration::from_secs(10));
        REFUSE_RECHECK_THREAD.with(|refuse| refuse.set(true));
        (thread_spawner())(job);
    });
    let (custody, reference) = admitted(&gate, &at, refusing);
    custody.drop_confirmation(&reference);
    let starter = {
        let (custody, reference) = (custody.clone(), reference.clone());
        std::thread::spawn(move || custody.verify_without_waiting(Some(&reference), "s"))
    };
    // The starter's recheck is in flight: the entry, its job and the starter hold it.
    holders_reach(&custody, &reference, 3);
    let (answers, answered) = mpsc::channel();
    for _ in 0..2 {
        let (custody, reference, answers) = (custody.clone(), reference.clone(), answers.clone());
        std::thread::spawn(move || answers.send(custody.verify(Some(&reference), "s")).unwrap());
    }
    // Both waiters joined that recheck before its thread is refused.
    holders_reach(&custody, &reference, 5);
    go.send(()).unwrap();
    assert_eq!(starter.join().unwrap(), Err(UNCONFIRMED));
    for waiter in 0..2 {
        let answer = answered
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|_| panic!("waiter {waiter} never woke: the refused recheck was never finished"));
        assert_eq!(answer, Err(codes::STATUS_UNAVAILABLE), "waiter {waiter}");
    }
    assert_eq!(gate.calls.load(Ordering::SeqCst), 0, "the refused recheck never reached the service");
    // The next verification starts its own recheck and confirms.
    gate.release();
    assert_eq!(custody.verify(Some(&reference), "s").unwrap(), confirmed_user("s"));
    assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
}

/// One admitted session whose next account-function and provider answers are scripted.
fn rechecked(answers: &[(u16, &str)]) -> (Arc<SupabaseCustody>, Arc<Scripted>, Arc<AtomicU64>, String) {
    let service = Arc::new(Scripted::default());
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let custody = SupabaseCustody::new(v1(), service.clone(), fixed_clock(&at), inline());
    custody.remember_tokens(Some("id"), Some("access"), &Value::Null);
    let answer = |status: u16, body: &str| json!({"status": status, "body": body});
    service.answers.lock().unwrap().push_back(answer(200, &confirmed_user("s").to_string()));
    let reference = custody.admit_identity("id", "s").unwrap().reference;
    service.answers.lock().unwrap().extend(answers.iter().map(|(status, body)| answer(*status, body)));
    (custody, service, at, reference)
}

const UNSETTLED: &str = r#"{"error":"Invalid authentication"}"#;

/// The live account function answers 401 whenever its question to the
/// provider fails, an outage included. Three of those in a row used to end the
/// session (and at a renewal, clear the saved sign-in).
#[test]
fn a_provider_outage_behind_the_account_function_never_signs_out() {
    let outage = (503, r#"{"msg":"upstream"}"#);
    let (custody, _, at, reference) =
        rechecked(&[(401, UNSETTLED), outage, (401, UNSETTLED), outage, (401, UNSETTLED), (200, "{}")]);
    for step in 1..=4 {
        at.store((1_000_000f64 + 20_000.0 * f64::from(step)).to_bits(), Ordering::SeqCst);
        assert_eq!(custody.verify(Some(&reference), "s").unwrap(), confirmed_user("s"), "signed out at recheck {step}");
    }
}

#[test]
fn a_renewal_during_a_provider_outage_reports_unavailable_and_revokes_nothing() {
    let (custody, service, _, _) = rechecked(&[(401, UNSETTLED), (502, "<html>")]);
    custody.remember_tokens(Some("renewed"), Some("fresh"), &Value::Null);
    service.requests.lock().unwrap().clear();
    assert_eq!(custody.admit_identity("renewed", "s").err(), Some(codes::STATUS_UNAVAILABLE));
    assert!(service.requests.lock().unwrap().iter().all(|request| request["method"] == "GET"), "the renewed session was revoked");
}

/// Signed out from another computer: the provider itself says so, and it holds.
#[test]
fn a_session_the_provider_ended_is_still_signed_out() {
    let ended = (403, r#"{"error_code":"session_not_found"}"#);
    let (custody, _, at, reference) = rechecked(&[(401, UNSETTLED), ended, (401, UNSETTLED), ended]);
    for step in 1..=2 {
        at.store((1_000_000f64 + 20_000.0 * f64::from(step)).to_bits(), Ordering::SeqCst);
        let _ = custody.verify(Some(&reference), "s");
    }
    assert_eq!(custody.verify(Some(&reference), "s").err(), Some(codes::SESSION_EXPIRED));
    let (custody, _, at, reference) = rechecked(&[(401, r#"{"error":"Session revoked"}"#), (401, r#"{"error":"Session revoked"}"#)]);
    for step in 1..=2 {
        at.store((1_000_000f64 + 20_000.0 * f64::from(step)).to_bits(), Ordering::SeqCst);
        let _ = custody.verify(Some(&reference), "s");
    }
    assert_eq!(custody.verify(Some(&reference), "s").err(), Some(codes::SESSION_EXPIRED));
}
