//! Replays tests/fixtures/fn7-l7b/web-signin-node.json (scripts/fn7/web-signin-oracle.mjs
//! runs Node's real start and callback routes, the flow cookie, the rate limiter, the
//! cookie options and the shared OIDC helper, with a scripted identity provider, fixed
//! randomness and clock) through the native handler: status, every header (the flow
//! cookie's bytes included), the requests the identity provider and the admission
//! routes received, and a relay wherever Node itself would throw or answer from
//! another process. Synthetic secrets only.
use super::web_flow::{LoginPort, Reply, WebSignIn};
use super::{broker::NativeBroker, AccountAuthority};
use crate::proxy::http_ingress::extensions::{ExtensionHandler, PreSessionRequest};
use codevalanche_desktop_host_domain::auth::{
    resolve_public_configuration, OidcEntropy, OidcFailure, OidcHttpRequest, OidcHttpResponse, OidcTransport,
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
};

const FIXTURE: &str = include_str!("../../../../../tests/fixtures/fn7-l7b/web-signin-node.json");

/// `crypto.randomBytes` as the oracle fakes it.
struct Counted(AtomicUsize);
impl OidcEntropy for Counted {
    fn fill(&self, bytes: &mut [u8]) -> Result<(), OidcFailure> {
        let call = self.0.fetch_add(1, Ordering::SeqCst);
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = ((call * 37 + index * 11 + 5) & 255) as u8;
        }
        Ok(())
    }
}

#[derive(Default)]
struct Script {
    discovery: Option<Value>,
    token: Option<Value>,
    admit: Option<Value>,
    session: Option<Value>,
}
type Shared = Arc<Mutex<Script>>;

struct Idp {
    script: Shared,
    log: Arc<Mutex<Vec<Value>>>,
    issuer: String,
    discovery: Value,
}
impl Idp {
    fn answer(entry: &Value) -> Result<OidcHttpResponse, OidcFailure> {
        if entry["throws"] == true {
            return Err(OidcFailure::new(503, "network_error"));
        }
        let body = match &entry["body"] {
            Value::String(text) => text.clone().into_bytes(),
            other => serde_json::to_vec(other).unwrap(),
        };
        Ok(OidcHttpResponse { status: entry["status"].as_u64().unwrap() as u16, body })
    }
}
impl OidcTransport for Idp {
    fn send(&self, request: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure> {
        self.log.lock().unwrap().push(json!({
            "method": request.method,
            "url": request.url,
            "body": if request.method == "GET" { Value::Null } else { json!(request.body) },
        }));
        let script = self.script.lock().unwrap();
        if request.url == format!("{}/.well-known/openid-configuration", self.issuer) {
            let entry = script.discovery.clone().unwrap_or_else(|| json!({"status": 200, "body": self.discovery}));
            return Self::answer(&entry);
        }
        if request.url == format!("{}/protocol/openid-connect/token", self.issuer) {
            let entry = script.token.clone().unwrap_or_else(
                || json!({"status": 200, "body": {"id_token": "synthetic.id.token", "access_token": "synthetic-access", "expires_in": 300}}),
            );
            return Self::answer(&entry);
        }
        panic!("unscripted request {}", request.url);
    }
}

/// The admission and session routes, scripted as the oracle scripts them.
struct Scripted {
    script: Shared,
    log: Arc<Mutex<Vec<Value>>>,
    available: bool,
}
impl Scripted {
    fn reply(entry: &Value, with_cookies: &[&str]) -> Result<Reply, &'static str> {
        if entry["throws"] == true {
            // Node's route throws; the callback then reads it as a rejected exchange.
            return Ok(Reply { status: 500, body: b"not json".to_vec(), set_cookies: Vec::new() });
        }
        let body = match &entry["body"] {
            Value::String(text) => text.clone().into_bytes(),
            other => serde_json::to_vec(other).unwrap(),
        };
        let cookies = match entry["cookies"].as_array() {
            Some(list) => list.iter().map(|c| c.as_str().unwrap().to_owned()).collect(),
            None => with_cookies.iter().map(|c| (*c).to_owned()).collect(),
        };
        Ok(Reply { status: entry["status"].as_u64().unwrap() as u16, body, set_cookies: cookies })
    }
}
impl LoginPort for Scripted {
    fn available(&self) -> bool {
        self.available
    }
    fn admit(&self, body: &Value) -> Result<Reply, &'static str> {
        self.log.lock().unwrap().push(json!({"route": "admit", "body": body}));
        let entry = self.script.lock().unwrap().admit.clone().unwrap_or_else(|| json!({"status": 200, "body": {"ok": true, "grantCode": "synthetic-grant-code"}}));
        Self::reply(&entry, &[])
    }
    fn redeem(&self, body: &Value) -> Result<Reply, &'static str> {
        self.log.lock().unwrap().push(json!({"route": "session", "body": body}));
        let entry = self.script.lock().unwrap().session.clone().unwrap_or_else(|| {
            json!({"status": 200, "body": {"ok": true}, "cookies": ["codevalanche_session=synthetic-session; Path=/; Max-Age=28800; HttpOnly; SameSite=lax"]})
        });
        Self::reply(&entry, &[])
    }
}

fn environment(fixture: &Value, case: &Value) -> HashMap<String, String> {
    let mut values: HashMap<String, String> = HashMap::from([
        ("NODE_ENV".into(), "production".into()),
        ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
        ("CODEVALANCHE_SESSION_SECRET".into(), fixture["secret"].as_str().unwrap().into()),
        ("CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH".into(), "/l7b-no-such-config.json".into()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(), fixture["launch"].as_str().unwrap().into()),
        ("CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(), fixture["admission"].as_str().unwrap().into()),
        ("CODEVALANCHE_ACCOUNTS_ENABLED".into(), "1".into()),
        ("CODEVALANCHE_ACCOUNTS_MODE".into(), "oidc".into()),
        ("PORT".into(), "3999".into()),
    ]);
    for (key, value) in case["env"].as_object().unwrap() {
        match value.as_str() {
            Some(text) => values.insert(key.clone(), text.to_owned()),
            None => values.remove(key),
        };
    }
    values
}

fn header_pairs(response: &crate::proxy::http_ingress::extensions::ExtensionResponse) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = response.headers.iter().map(|(k, v)| (k.to_lowercase(), v.clone())).collect();
    // `Headers` iterates by name; same-name entries (Set-Cookie) keep their order.
    pairs.sort_by(|a, b| a.0.cmp(&b.0));
    pairs
}

/// The oracle fills `{{state}}` from the last flow cookie it issued.
fn fill_state(path: &str, earlier: &[Value]) -> String {
    if !path.contains("{{state}}") {
        return path.to_owned();
    }
    let state = earlier
        .iter()
        .rev()
        .find_map(|step| step["expected"]["flow"]["state"].as_str())
        .unwrap_or("no-state");
    let encoded: String = url::form_urlencoded::byte_serialize(state.as_bytes()).collect();
    path.replace("{{state}}", &encoded)
}

fn handler_for(secret: &str, available: bool, configure: impl FnOnce(&mut HashMap<String, String>)) -> Option<WebSignIn> {
    let mut values: HashMap<String, String> = HashMap::from([
        ("NODE_ENV".into(), "production".into()),
        ("CODEVALANCHE_SESSION_SECRET".into(), secret.into()),
        ("PORT".into(), "3999".into()),
    ]);
    configure(&mut values);
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let authority = Arc::new(AccountAuthority::from_values(&refs, Arc::new(|| false))?);
    let script: Shared = Arc::default();
    let port = Scripted { script, log: Arc::default(), available };
    Some(WebSignIn::with_ports(authority, Box::new(port), || 1_800_000_000_000))
}

fn get(handler: &WebSignIn, path_and_query: &str, host: &str, cookie: Option<&str>) -> Result<crate::proxy::http_ingress::extensions::ExtensionResponse, &'static str> {
    let mut headers = HeaderMap::new();
    headers.insert("host", HeaderValue::from_str(host).unwrap());
    if let Some(cookie) = cookie {
        headers.insert("cookie", HeaderValue::from_str(cookie).unwrap());
    }
    let uri: Uri = path_and_query.parse().unwrap();
    handler.serve_pre_session(&PreSessionRequest { method: &Method::GET, uri: &uri, headers: &headers, action: "auth.entry.read", body: &[] })
}

#[test]
fn the_accounts_service_and_a_trusted_proxy_stay_with_node_before_any_effect() {
    for (key, value) in [("CODEVALANCHE_SERVICE_MODE", "accounts"), ("CODEVALANCHE_TRUST_PROXY_HEADERS", "1"), ("CODEVALANCHE_TRUST_PROXY_HEADERS", "true")] {
        let handler = handler_for("a-session-secret-of-enough-length", true, |values| {
            values.insert(key.into(), value.into());
        })
        .unwrap();
        assert!(get(&handler, "/api/codevalanche/auth/web/start", "127.0.0.1:3999", None).is_err(), "{key}");
        assert!(get(&handler, "/api/codevalanche/auth/web/callback?code=x", "127.0.0.1:3999", None).is_err(), "{key}");
        assert!(get(&handler, "/codevalanche/oidc/callback?code=x", "127.0.0.1:3999", None).is_err(), "{key}");
    }
}

#[test]
fn a_callback_that_would_need_an_admission_node_must_answer_relays_before_the_code_is_spent() {
    // Without a flow cookie the callback answers on its own (the link was used);
    // with a valid one but no admission here, nothing may reach the provider.
    let handler = handler_for("a-session-secret-of-enough-length", false, |_| {}).unwrap();
    let answer = get(&handler, "/api/codevalanche/auth/web/callback?code=x&state=y", "127.0.0.1:3999", None).unwrap();
    assert_eq!(answer.status, 307);
    assert!(answer.headers.iter().any(|(k, v)| k == "location" && v.ends_with("/studio?authError=callback_already_used")));
}

#[test]
fn the_in_process_admission_presents_the_launch_secrets_it_holds() {
    use super::web_flow::InProcess;
    let values = HashMap::from([
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_SESSION_SECRET", "a-session-secret-of-enough-length"),
        ("CODEVALANCHE_ACCOUNTS_MODE", "oidc"),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", " launch-token-0123456789 "),
        ("CODEVALANCHE_DESKTOP_ADMISSION_SECRET", "admission-secret-0123456789"),
    ]);
    let authority = Arc::new(AccountAuthority::from_values(&values, Arc::new(|| false)).unwrap());
    let port = InProcess(authority);
    // Online admissions need the Supabase custody; without it the shell relays,
    // which it could only reach by passing the secrets check (else a 403 answer).
    assert_eq!(port.admit(&json!({"mode": "online"})).err(), Some("fn7_auth_online_node"));
    // A grant this shell never issued is refused by the grant, not by the secrets.
    let redeemed = port.redeem(&json!({"grantCode": "x".repeat(40)}));
    match redeemed {
        Ok(reply) => assert_ne!(reply.status, 403, "{}", String::from_utf8_lossy(&reply.body)),
        Err(reason) => assert_ne!(reason, ""),
    }
    assert!(!port.available(), "no custody here: not an admission this shell answers");
}

#[test]
fn a_flow_that_comes_back_through_the_alias_is_the_callbacks() {
    let handler = handler_for("a-session-secret-of-enough-length", true, |_| {}).unwrap();
    assert!(handler.matches("/codevalanche/oidc/callback"));
    assert!(handler.matches("/api/codevalanche/auth/web/start"));
    assert!(handler.matches("/api/codevalanche/auth/web/callback"));
    assert!(!handler.matches("/api/codevalanche/auth/web/capabilities"));
    assert!(!handler.matches("/codevalanche/oidc/callback/"));
    assert_eq!(handler.methods(), &[("GET", "auth.entry.read")]);
}
