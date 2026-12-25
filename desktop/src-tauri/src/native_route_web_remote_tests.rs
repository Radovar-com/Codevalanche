//! Replays tests/fixtures/fn7-l7d/web-remote-node.json (scripts/fn7/web-remote-oracle.mjs):
//! Node's real route, parser and runtime answered every request below; the
//! native owner must answer the same status and bytes, and leave the same files.
use super::*;
use crate::proxy::http_ingress::extensions::ExtensionRequest;
use base64::Engine as _;
use http::{HeaderMap, HeaderName, HeaderValue, Uri};

const FIXTURE: &str = include_str!("../../../tests/fixtures/fn7-l7d/web-remote-node.json");

struct Fake {
    phone: bool,
    present: bool,
    owner: bool,
}
impl Host for Fake {
    fn phone_enabled(&self) -> bool {
        self.phone
    }
    fn session_present(&self, session: &AdmittedSession) -> bool {
        self.present && session.source == SessionSource::SupabaseAccount
    }
    fn owner_verified(&self, session: &AdmittedSession) -> bool {
        self.owner && self.session_present(session)
    }
}

fn session(claims: &Value) -> AdmittedSession {
    AdmittedSession {
        tenant_id: claims["tenantId"].as_str().unwrap().into(),
        user_id: claims["userId"].as_str().unwrap().into(),
        provider: "oracle".into(),
        source: match claims["source"].as_str().unwrap() {
            "supabase-account" => SessionSource::SupabaseAccount,
            "codevalanche-account-offline" => SessionSource::CodevalancheAccountOffline,
            _ => SessionSource::LocalDev,
        },
        jti: "jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: claims["sourceVersion"].as_str().map(str::to_owned),
        account_subject: None,
    }
}

fn body_bytes(request: &Value) -> Option<Vec<u8>> {
    match request.get("body")? {
        Value::String(text) => Some(text.clone().into_bytes()),
        other => Some(base64::engine::general_purpose::STANDARD.decode(other["base64"].as_str()?).unwrap()),
    }
}

fn tree(root: &Path) -> Vec<(String, String)> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, String)>) {
        let mut names: Vec<_> = std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().path()).collect();
        names.sort();
        for path in names {
            let meta = std::fs::symlink_metadata(&path).unwrap();
            let relative = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            if meta.is_dir() {
                out.push((relative, "dir".into()));
                walk(&path, root, out);
            } else {
                out.push((relative, format!("file {}", meta.len())));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

#[test]
fn array_actions_that_print_as_a_command_name_are_accepted_as_javascript_does() {
    for (body, expected) in [
        (r#"{"action":["enable"]}"#, Some(Command::Other)),
        (r#"{"action":[["disable"]]}"#, Some(Command::Other)),
        (r#"{"action":["enable","x"]}"#, None),
        (r#"{"action":{"toString":1}}"#, None),
        (r#"{"action":"enable"}"#, Some(Command::Enable)),
        (r#"{"action":"approve","requestId":"0b6f2d3e-52a1-4c1e-9a43-6a3b1f0c2d11","code":"000000"}"#, Some(Command::Other)),
    ] {
        assert_eq!(parse_command(&serde_json::from_str(body).unwrap()), expected, "{body}");
    }
}

#[test]
fn a_lone_surrogate_in_an_overwritten_key_does_not_decide_the_answer() {
    let body = br#"{"action":"\ud800","action":"enable"}"#;
    assert_eq!(bounded_json(Some("application/json"), Some(body)).as_ref().and_then(parse_command), Some(Command::Enable));
    let pair = br#"{"action":"enable","x":"\ud83d\ude00"}"#;
    assert!(bounded_json(Some("application/json"), Some(pair)).as_ref().and_then(parse_command).is_none());
    let escaped = br#"{"action":"enable","x":"\\ud800"}"#;
    assert!(bounded_json(Some("application/json"), Some(escaped)).is_some());
}

#[test]
fn the_public_build_stays_off_by_default_and_names_the_flag_gate_first() {
    let values: HashMap<String, String> = HashMap::new();
    let route = WebRemote::new(Config::from_values(&values), Arc::new(Fake { phone: false, present: true, owner: true }));
    let admitted = session(&serde_json::json!({"tenantId":"t","userId":"u","source":"supabase-account","sourceVersion":"r"}));
    let method = Method::GET;
    let state = route.answer(&admitted, &Req { method: &method, origin: None, url_origin: "http://h", sec_fetch_site: None, content_type: None, body: None });
    assert_eq!(state.body, r#"{"ok":true,"state":{"available":false,"enabled":false,"relay":"off","pending":[],"matching":[],"browsers":[]}}"#);
}

/// A running Web remote, as the phone bridge's `OwnerService` answers.
#[derive(Default)]
struct FakeService {
    enabled: std::sync::Mutex<bool>,
    fail_with: Option<&'static str>,
    calls: std::sync::Mutex<Vec<String>>,
}
impl FakeService {
    fn record(&self, call: &str) {
        self.calls.lock().unwrap().push(call.into());
    }
}
impl WebRemoteService for FakeService {
    fn enable(&self) -> Result<Value, String> {
        self.record("enable");
        if let Some(code) = self.fail_with {
            return Err(code.into());
        }
        *self.enabled.lock().unwrap() = true;
        Ok(self.state())
    }
    fn disable(&self) {
        self.record("disable");
        *self.enabled.lock().unwrap() = false;
    }
    fn state(&self) -> Value {
        serde_json::json!({"enabled": *self.enabled.lock().unwrap(), "pending": [], "matching": [], "browsers": [], "relay": "connected"})
    }
    fn open_pairing(&self) -> Result<Value, String> {
        self.record("open-pairing");
        Ok(serde_json::json!({"code": "ABCD-EFGH", "expiresAt": 120_000}))
    }
    fn approve(&self, request_id: &str, code: &str) -> Result<(), String> {
        self.record(&format!("approve {request_id} {code}"));
        Err("web_remote_not_pending".into())
    }
    fn deny(&self, request_id: &str) {
        self.record(&format!("deny {request_id}"));
    }
    fn revoke(&self, request_id: &str) {
        self.record(&format!("revoke {request_id}"));
    }
    fn sign_out_all_browsers(&self) {
        self.record("logout-all");
    }
}

fn owner_route(profile: &Path, service: Option<Arc<FakeService>>) -> WebRemote {
    let config = Config { profile: Some(profile.to_path_buf()), account_service: true };
    let route = WebRemote::new(config, Arc::new(Fake { phone: true, present: true, owner: true }));
    match service {
        Some(service) => route.with_service(service),
        None => route,
    }
}

fn post(route: &WebRemote, body: &str) -> Answer {
    let admitted = session(&serde_json::json!({"tenantId":"t","userId":"u","source":"supabase-account","sourceVersion":"r"}));
    let method = Method::POST;
    route.answer(
        &admitted,
        &Req {
            method: &method,
            origin: Some("http://h"),
            url_origin: "http://h",
            sec_fetch_site: Some("same-origin"),
            content_type: Some("application/json"),
            body: Some(body.as_bytes()),
        },
    )
}

#[test]
fn enable_starts_the_service_when_one_is_present_and_stays_409_without_it() {
    let profile = tempfile::tempdir().unwrap();
    let without = post(&owner_route(profile.path(), None), r#"{"action":"enable"}"#);
    assert_eq!((without.status, without.body.as_str()), (409, UNAVAILABLE));
    assert!(profile.path().join("web-remote").is_dir(), "Node makes the private directory before it reads the relay");

    let service = Arc::new(FakeService::default());
    let route = owner_route(profile.path(), Some(service.clone()));
    let enabled = post(&route, r#"{"action":"enable"}"#);
    assert_eq!(enabled.status, 200);
    assert_eq!(
        enabled.body,
        r#"{"ok":true,"state":{"available":true,"enabled":true,"relay":"connected","pending":[],"matching":[],"browsers":[]}}"#
    );
    assert_eq!(*service.calls.lock().unwrap(), vec!["enable".to_owned()]);
    let admitted = session(&serde_json::json!({"tenantId":"t","userId":"u","source":"supabase-account","sourceVersion":"r"}));
    let method = Method::GET;
    let state = route.answer(&admitted, &Req { method: &method, origin: None, url_origin: "http://h", sec_fetch_site: None, content_type: None, body: None });
    assert!(state.body.contains(r#""enabled":true"#), "{}", state.body);
}

#[test]
fn every_gate_still_stands_in_front_of_a_present_service() {
    let profile = tempfile::tempdir().unwrap();
    let service = Arc::new(FakeService::default());
    let config = || Config { profile: Some(profile.path().to_path_buf()), account_service: true };
    for (host, expected) in [
        (Fake { phone: false, present: true, owner: true }, UNAVAILABLE),
        (Fake { phone: true, present: false, owner: true }, ACCOUNT_REQUIRED),
        (Fake { phone: true, present: true, owner: false }, UNAVAILABLE),
    ] {
        let route = WebRemote::new(config(), Arc::new(host)).with_service(service.clone());
        let answer = post(&route, r#"{"action":"enable"}"#);
        assert_eq!((answer.status, answer.body.as_str()), (409, expected));
    }
    let route = WebRemote::new(config(), Arc::new(Fake { phone: true, present: true, owner: true })).with_service(service.clone());
    let admitted = session(&serde_json::json!({"tenantId":"t","userId":"u","source":"supabase-account","sourceVersion":"r"}));
    let method = Method::POST;
    let cross_site = route.answer(
        &admitted,
        &Req { method: &method, origin: Some("http://h"), url_origin: "http://h", sec_fetch_site: Some("cross-site"), content_type: Some("application/json"), body: Some(br#"{"action":"enable"}"#) },
    );
    assert_eq!((cross_site.status, cross_site.body.as_str()), (403, INVALID));
    assert!(service.calls.lock().unwrap().is_empty(), "no gate let a command through");
}

#[test]
fn owner_commands_reach_the_service_and_its_errors_read_as_the_screen_knows_them() {
    let profile = tempfile::tempdir().unwrap();
    let service = Arc::new(FakeService { fail_with: Some("web_remote_configuration_required"), ..FakeService::default() });
    let route = owner_route(profile.path(), Some(service.clone()));
    let failed = post(&route, r#"{"action":"enable"}"#);
    assert_eq!((failed.status, failed.body.as_str()), (409, UNAVAILABLE));
    let opened = post(&route, r#"{"action":"open-pairing"}"#);
    assert_eq!(opened.status, 200);
    assert!(opened.body.ends_with(r#""invitation":{"code":"ABCD-EFGH","expiresAt":120000}}"#), "{}", opened.body);
    let id = "0b6f2d3e-52a1-4c1e-9a43-6a3b1f0c2d11";
    let approve = post(&route, &format!(r#"{{"action":"approve","requestId":"{id}","code":"123456"}}"#));
    assert_eq!((approve.status, approve.body.as_str()), (409, UNAVAILABLE));
    for body in [
        format!(r#"{{"action":"deny","requestId":"{id}"}}"#),
        format!(r#"{{"action":"revoke","requestId":"{id}"}}"#),
        r#"{"action":"logout-all"}"#.to_owned(),
        r#"{"action":"disable"}"#.to_owned(),
        r#"{"action":["disable"]}"#.to_owned(),
    ] {
        assert_eq!(post(&route, &body).status, 200, "{body}");
    }
    assert_eq!(
        *service.calls.lock().unwrap(),
        ["enable", "open-pairing", &format!("approve {id} 123456"), &format!("deny {id}"), &format!("revoke {id}"), "logout-all", "disable"]
    );
}
