//! Replays the frozen Node route oracle (tests/settings/fn7-auth-route-oracle.json)
//! through the native handlers: status, JSON body, cache and redirect headers
//! and set-cookie attributes, with the same per-run placeholders.
use super::{
    admission,
    routes::{self, Entry, SessionRead, SignOut},
    store::{account_tenant_id, iso_ms},
    AccountAuthority,
};
use crate::proxy::{
    cookies::{self, SessionAuthority as JarAuthority, SessionCookieJar},
    http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse, PreSessionRequest},
        session::{self, Admission, SessionConfig},
    },
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Uri};
use serde_json::{json, Map, Value};
use std::{collections::HashMap, sync::Arc};

const ORACLE: &str = include_str!("../../../../../tests/settings/fn7-auth-route-oracle.json");
const ISSUER: &str = "https://accounts.example.test";

struct Profile {
    root: tempfile::TempDir,
}
impl Profile {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("kernel-host"), b"").unwrap();
        std::fs::create_dir_all(root.path().join("user-data/auth")).unwrap();
        Self { root }
    }
    /// The oracle's packaged profile, with `overrides` as the case set them.
    fn values(&self, oracle: &Value, overrides: &Map<String, Value>) -> HashMap<String, String> {
        let path = |name: &str| self.root.path().join(name).display().to_string();
        let mut values = HashMap::from([
            ("CODEVALANCHE_IDENTITY_ADAPTER".to_owned(), "desktop-cookie".to_owned()),
            ("NODE_ENV".into(), "production".into()),
            ("CODEVALANCHE_SESSION_SECRET".into(), oracle["secret"].as_str().unwrap().into()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(), path("kernel-host")),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), path("user-data")),
            ("CODEVALANCHE_ACCOUNTS_MODE".into(), "oidc".into()),
            ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(), oracle["launch"].as_str().unwrap().into()),
            ("CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(), oracle["admission"].as_str().unwrap().into()),
            ("PORT".into(), "3999".into()),
            // Node read the auth config beside its module, under the repository
            // root it ran from; the shell reads it under the sidecar's cwd.
            ("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY".into(), concat!(env!("CARGO_MANIFEST_DIR"), "/../..").into()),
        ]);
        for (key, value) in overrides {
            values.insert(key.clone(), value.as_str().unwrap().to_owned());
        }
        values
    }
    fn authority(&self, values: &HashMap<String, String>) -> Arc<AccountAuthority> {
        let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        Arc::new(AccountAuthority::from_values(&refs, Arc::new(|| false)).unwrap())
    }
    fn verifier(&self, values: &HashMap<String, String>) -> SessionConfig {
        let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        SessionConfig::from_values(&refs)
    }
}

fn now() -> i64 {
    cookies::now_ms() as i64
}

/// The oracle's snapshot for user-7, sealed a minute ago, `change` applied after.
fn fresh_snapshot(authority: &AccountAuthority, change: &Map<String, Value>) -> Value {
    let sealed_at = iso_ms(now() - 60_000).unwrap();
    let tenant = account_tenant_id("user-7");
    let roles = vec!["owner".to_owned()];
    let seal = authority.store.offline_seal("user-7", "user-7", &tenant, ISSUER, &roles, Some("Ada"), Some("ada@example.test"), None, &sealed_at);
    let mut snapshot = json!({
        "sub": "user-7", "userId": "user-7", "tenantId": tenant, "issuer": ISSUER, "roles": roles,
        "displayName": "Ada", "email": "ada@example.test", "avatarUrl": null,
        "offlineSeal": seal, "offlineSealedAt": sealed_at, "lastOnlineAuthAt": sealed_at,
    });
    snapshot.as_object_mut().unwrap().extend(change.clone());
    snapshot
}

fn request_body(authority: &AccountAuthority, body: &Value) -> Vec<u8> {
    match body {
        Value::Null => Vec::new(),
        Value::String(text) => text.clone().into_bytes(),
        Value::Object(fields) => {
            let mut fields = fields.clone();
            if let Some(change) = fields.get("snapshot").and_then(|s| s.get("<fresh>")).and_then(Value::as_object) {
                let snapshot = fresh_snapshot(authority, change);
                fields.insert("snapshot".into(), snapshot);
            }
            if fields.get("grantCode") == Some(&json!("<fresh>")) {
                let admitted = admission::admit_offline(authority, &json!({"mode": "offline", "snapshot": fresh_snapshot(authority, &Map::new())}), now());
                fields.insert("grantCode".into(), admitted.1["grantCode"].clone());
            }
            serde_json::to_vec(&fields).unwrap()
        }
        other => serde_json::to_vec(other).unwrap(),
    }
}

fn normalize_body(value: &Value, key: &str) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|item| normalize_body(item, "")).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(k, v)| (k.clone(), normalize_body(v, k))).collect()),
        Value::String(_) if key == "grantCode" => json!("<grant>"),
        Value::String(_) if key == "offlineGraceUntil" || key == "expiresAt" => json!("<time>"),
        other => other.clone(),
    }
}

/// `normalizeCookie`: the token and the expiry date are per run.
fn normalize_cookie(cookie: &str) -> String {
    let mut parts: Vec<String> = cookie.split("; ").map(str::to_owned).collect();
    if let Some(value) = parts[0].strip_prefix("codevalanche_session=").filter(|value| !value.is_empty()) {
        let _ = value;
        parts[0] = "codevalanche_session=<token>".into();
    }
    for part in parts.iter_mut().skip(1) {
        if part.starts_with("Expires=") {
            *part = "Expires=<date>".into();
        }
    }
    parts.join("; ")
}

fn observed(response: &ExtensionResponse) -> Value {
    let header = |name: &str| response.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    json!({
        "status": response.status,
        "body": if response.body.is_empty() { Value::Null } else { normalize_body(&serde_json::from_slice(&response.body).unwrap(), "") },
        "cacheControl": header("cache-control"),
        "location": header("location"),
        "retryAfter": header("retry-after").map(|_| "<seconds>"),
        "setCookie": response.headers.iter().filter(|(k, _)| k == "set-cookie").map(|(_, v)| normalize_cookie(v)).collect::<Vec<_>>(),
    })
}

fn header_map(headers: &Map<String, Value>) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        map.append(HeaderName::from_bytes(name.as_bytes()).unwrap(), HeaderValue::from_str(value.as_str().unwrap()).unwrap());
    }
    map
}

fn replay(profile: &Profile, oracle: &Value, case: &Value) -> Value {
    let values = profile.values(oracle, case["env"].as_object().unwrap());
    let authority = profile.authority(&values);
    let route = case["route"].as_str().unwrap();
    let url = case["url"].as_str().unwrap();
    let query = url.split_once('?').map(|(_, query)| format!("?{query}")).unwrap_or_default();
    let uri: Uri = format!("/api/codevalanche/auth/{route}{query}").parse().unwrap();
    let method = Method::from_bytes(case["method"].as_bytes_or_panic()).unwrap();
    let headers = header_map(case["headers"].as_object().unwrap());
    if case["name"] == "admit_rate_limited" {
        // The twenty admissions before it, as the oracle spent them.
        for _ in 0..20 {
            authority.admit_limit.take(now()).unwrap();
        }
    }
    let body = request_body(&authority, &case["body"]);
    let verifier = profile.verifier(&values);
    // Every sign-out is answered for a session 131 admitted; the oracle's
    // refused ones carried none, which the CSRF guard judges first.
    let session = case.get("session").and_then(Value::as_str).or((route == "logout").then_some("signed-in"));
    let answer = match session {
        Some("signed-in") => {
            let claims = json!({"tenantId": account_tenant_id("user-3"), "userId": "user-3", "email": null, "displayName": null, "avatarUrl": null, "groups": ["owner"], "provider": ISSUER, "expiresAt": iso_ms(now() + 3_600_000).unwrap(), "source": "codevalanche-account-offline", "sourceVersion": null});
            let token = authority.store.sign(&claims, now()).unwrap();
            let Admission::Admit(admitted) = session::admit(&verifier, &token, cookies::now_ms()) else { panic!("native token") };
            SignOut(authority.clone()).serve(&ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "auth.logout", session: &admitted, body: &body })
        }
        Some("redeemed") => {
            let grant = admission::admit_offline(&authority, &json!({"mode": "offline", "snapshot": fresh_snapshot(&authority, &Map::new())}), now()).1;
            let issued = admission::redeem_grant(&authority, grant["grantCode"].as_str().unwrap(), now()).ok().unwrap();
            let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
            assert!(jar.adopt_set_cookie(&issued.set_cookie, cookies::now_ms()));
            let Admission::Admit(admitted) = session::admit(&verifier, &jar.current(cookies::now_ms()).unwrap(), cookies::now_ms()) else { panic!("redeemed") };
            SessionRead(authority.clone(), jar).serve(&ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "auth.session.read", session: &admitted, body: &body })
        }
        _ => Entry(authority.clone()).serve_pre_session(&PreSessionRequest { method: &method, uri: &uri, headers: &headers, action: "auth.entry", body: &body }),
    };
    observed(&answer.unwrap_or_else(|reason| panic!("{}: relayed ({reason})", case["name"])))
}

trait Bytes {
    fn as_bytes_or_panic(&self) -> &[u8];
}
impl Bytes for Value {
    fn as_bytes_or_panic(&self) -> &[u8] {
        self.as_str().unwrap().as_bytes()
    }
}
