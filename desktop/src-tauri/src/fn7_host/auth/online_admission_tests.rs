//! The shell's online (Supabase) account lifecycle against Node's: every step
//! of tests/fixtures/fn7/online-admission-vectors.json (Node's real
//! `admitCodevalancheOidcLogin`, `oidc/session` and `logout`,
//! scripts/fn7/generate-online-admission-vectors.mts) replayed through
//! `admission::admit_online`, `admission::redeem_grant` and `SignOut`, with the
//! same clock, ID tokens and scripted account service. Synthetic tokens only;
//! no network. The ID token is read, not verified (no key set, no signature),
//! so a scenario that expects a verification refusal (`id_token_rejected`,
//! `..._unavailable`, `..._misconfigured`) describes behavior that no longer
//! exists and is not replayed.
use super::{
    admission,
    custody::{AccountService, Clock, ServiceConfig, ServiceRequest, ServiceResponse, Spawner, SupabaseCustody},
    routes::SignOut,
    store::GrantPayload,
    AccountAuthority,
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
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

const VECTORS: &str = include_str!("../../../../../tests/fixtures/fn7/online-admission-vectors.json");

/// The scripted account service: the step's answers in order, every request
/// recorded as Node's stand-in fetcher records it.
#[derive(Default)]
struct Service {
    answers: Mutex<VecDeque<Value>>,
    requests: Mutex<Vec<Value>>,
}

impl AccountService for Service {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        self.requests.lock().unwrap().push(json!({
            "method": request.method, "url": request.url,
            "authorization": format!("Bearer {}", request.bearer), "apikey": request.apikey,
        }));
        let answer = self.answers.lock().unwrap().pop_front().ok_or(())?;
        if answer.get("throws").is_some() {
            return Err(());
        }
        Ok(ServiceResponse {
            status: answer["status"].as_u64().unwrap() as u16,
            content_type: None,
            retry_after: None,
            body: answer["body"].as_str().unwrap().as_bytes().to_vec(),
        })
    }
}

/// `peekCodevalancheLoginGrant`'s payload as Node holds it.
fn payload_json(payload: &GrantPayload) -> Value {
    let mut object = json!({
        "userId": payload.user_id, "tenantId": payload.tenant_id, "displayName": payload.display_name,
        "email": payload.email, "avatarUrl": payload.avatar_url, "roles": payload.roles, "issuer": payload.issuer,
        "source": payload.source, "sourceVersion": payload.source_version,
    });
    if let Some(id) = &payload.idp_session_id {
        object["idpSessionId"] = json!(id);
    }
    if let Some(until) = &payload.offline_grace_until {
        object["offlineGraceUntil"] = json!(until);
    }
    object
}

fn normalize(value: &Value, key: &str) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|item| normalize(item, "")).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(k, v)| (k.clone(), normalize(v, k))).collect()),
        Value::String(_) if key == "grantCode" => json!("<grant>"),
        Value::String(_) if key == "sourceVersion" => json!("<reference>"),
        Value::String(_) if key == "expiresAt" => json!("<time>"),
        other => other.clone(),
    }
}

fn normalize_cookie(cookie: &str) -> String {
    cookie
        .split("; ")
        .map(|part| match part {
            part if part.starts_with("codevalanche_session=") && part != "codevalanche_session=" => "codevalanche_session=<token>".to_owned(),
            part if part.starts_with("Expires=") => "Expires=<date>".to_owned(),
            part => part.to_owned(),
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn replace_all(value: &Value, from: &str, to: &str) -> Value {
    match value {
        Value::String(text) => json!(text.replace(from, to)),
        Value::Array(items) => Value::Array(items.iter().map(|item| replace_all(item, from, to)).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(k, v)| (k.clone(), replace_all(v, from, to))).collect()),
        other => other.clone(),
    }
}

struct Run {
    authority: Arc<AccountAuthority>,
    custody: Arc<SupabaseCustody>,
    service: Arc<Service>,
    at: Arc<AtomicU64>,
    _root: tempfile::TempDir,
}

fn setup(vectors: &Value, scenario: &Value) -> Run {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("user-data/auth")).unwrap();
    let mut values: HashMap<String, String> = vectors["env"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().replace("<profile>", &root.path().display().to_string())))
        .collect();
    values.insert("CODEVALANCHE_OIDC_ISSUER_URL".into(), vectors["issuer"].as_str().unwrap().into());
    for (key, value) in scenario.get("env").and_then(Value::as_object).into_iter().flatten() {
        values.insert(key.clone(), value.as_str().unwrap().into());
    }
    let at = Arc::new(AtomicU64::new(vectors["nowMs"].as_u64().unwrap()));
    let clock: Clock = {
        let at = at.clone();
        Arc::new(move || at.load(Ordering::SeqCst) as f64)
    };
    let inline: Spawner = Arc::new(|job| job());
    let service = Arc::new(Service::default());
    let custody = SupabaseCustody::new(ServiceConfig::from_values(&values), service.clone(), clock.clone(), inline);
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let authority = Arc::new(
        AccountAuthority::from_values(&refs, Arc::new(|| false))
            .unwrap()
            .with_custody(Some(custody.clone())),
    );
    Run { authority, custody, service, at, _root: root }
}

/// The session 131 admits for `cookie` (a `codevalanche_session=` pair).
fn admitted(authority: &AccountAuthority, cookie: &str, now_ms: i64) -> AdmittedSession {
    let token = cookie.strip_prefix("codevalanche_session=").unwrap();
    let verified = authority.store.verify(token, now_ms).expect("the issued cookie");
    let text = |key: &str| verified.claims.get(key).and_then(Value::as_str).map(str::to_owned);
    AdmittedSession {
        tenant_id: text("tenantId").unwrap(),
        user_id: text("userId").unwrap(),
        provider: text("provider").unwrap(),
        source: SessionSource::SupabaseAccount,
        jti: verified.jti.clone(),
        issued_at_ms: verified.issued_at_ms.unwrap() as i64,
        expires_at_ms: verified.expires_at_ms,
        source_version: text("sourceVersion"),
        account_subject: text("accountSubject"),
    }
}

fn replay(vectors: &Value, scenario: &Value) -> Vec<String> {
    let run = setup(vectors, scenario);
    let name = scenario["name"].as_str().unwrap();
    let (mut refresh, mut session, mut grant, mut cookie) = (String::new(), String::new(), String::new(), String::new());
    let mut mismatches = Vec::new();
    let expected = scenario["expect"].as_array().unwrap();
    for (index, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
        run.at.fetch_add(step["advanceMs"].as_u64().unwrap_or(0), Ordering::SeqCst);
        let now = run.at.load(Ordering::SeqCst) as i64;
        *run.service.answers.lock().unwrap() = step["service"].as_array().cloned().unwrap_or_default().into();
        run.service.requests.lock().unwrap().clear();
        let mut result = Map::new();
        match step["op"].as_str().unwrap() {
            "remember" => run.custody.remember_tokens(step["token"].as_str(), step["accessToken"].as_str(), &json!(3600)),
            "rememberRefresh" => refresh = run.custody.remember_refresh(step["accessToken"].as_str(), &json!(3600)).unwrap(),
            "admit" => {
                let body = replace_all(&replace_all(&step["body"], "<refresh>", &refresh), "<session>", &session);
                let (status, answer) = admission::admit_online(&run.custody, &run.authority, &body, &|| now);
                let held = (status == 200).then(|| {
                    grant = answer["grantCode"].as_str().unwrap().to_owned();
                    session = answer["user"]["sourceVersion"].as_str().unwrap().to_owned();
                    payload_json(&run.authority.store.peek_grant(&grant, now as u64).unwrap())
                });
                result.insert("status".into(), json!(status));
                result.insert("body".into(), normalize(&answer, ""));
                result.insert("grant".into(), held.map_or(Value::Null, |payload| normalize(&payload, "")));
            }
            "redeem" => {
                let (status, body, cache, cookies) = match admission::redeem_grant(&run.authority, &grant, now) {
                    Ok(issued) => {
                        cookie = issued.set_cookie.split(';').next().unwrap().to_owned();
                        (200, issued.body, json!("no-store, max-age=0"), vec![normalize_cookie(&issued.set_cookie)])
                    }
                    Err(Ok(((status, body), no_store))) => (status, body, if no_store { json!("no-store, max-age=0") } else { Value::Null }, vec![]),
                    // Not this authority's grant: Node's store holds none either.
                    Err(Err(admission::GRANT_NOT_HELD)) => (401, json!({"ok": false, "reason": "grant_invalid"}), Value::Null, vec![]),
                    Err(Err(reason)) => panic!("{name}: relayed ({reason})"),
                };
                result.insert("status".into(), json!(status));
                result.insert("body".into(), normalize(&body, ""));
                result.insert("cacheControl".into(), cache);
                result.insert("setCookie".into(), json!(cookies));
            }
            "forget" => run.custody.sign_out(&session, "subject-0001"),
            "logout" => {
                let session = admitted(&run.authority, &cookie, now);
                let mut headers = HeaderMap::new();
                for (name, value) in [("host", "127.0.0.1:3999"), ("origin", "http://127.0.0.1:3999"), ("sec-fetch-site", "same-origin")] {
                    headers.insert(HeaderName::from_static(name), HeaderValue::from_static(value));
                }
                let uri: Uri = super::routes::LOGOUT.parse().unwrap();
                let request = ExtensionRequest { method: &Method::POST, uri: &uri, headers: &headers, action: "auth.logout", session: &session, body: b"" };
                let response = SignOut(run.authority.clone()).serve(&request).unwrap_or_else(|reason| panic!("{name}: relayed ({reason})"));
                result.insert("status".into(), json!(response.status));
                result.insert("body".into(), serde_json::from_slice(&response.body).unwrap());
                let cookies: Vec<String> = response.headers.iter().filter(|(k, _)| k == "set-cookie").map(|(_, v)| normalize_cookie(v)).collect();
                result.insert("setCookie".into(), json!(cookies));
            }
            other => panic!("{name}: unknown step {other}"),
        }
        result.insert("requests".into(), json!(*run.service.requests.lock().unwrap()));
        result.insert("unused".into(), json!(run.service.answers.lock().unwrap().len()));
        let sessions = run.custody.snapshot().iter().filter(|entry| entry.subject.is_some()).count();
        result.insert("sessions".into(), json!(sessions));
        result.insert("owner".into(), json!(run.custody.web_remote_owner()));
        let actual = Value::Object(result);
        if actual != expected[index] {
            mismatches.push(format!("{name}[{index}]:\n  node  {}\n  shell {actual}", expected[index]));
        }
    }
    mismatches
}

/// `classifyCodevalancheSessionVerificationFailure` decides whether a grant
/// redeemed against an unconfirmed session is revoked (401) or unavailable
/// (503); the shell's list is Node's, code for code.
#[test]
fn fn7_auth_redemption_classifies_verification_failures_as_node() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for (code, outcome) in vectors["classification"].as_object().unwrap() {
        let definitive = outcome != "unavailable";
        assert_eq!(admission::verification_failure_is_definitive(code), definitive, "{code}");
    }
}
