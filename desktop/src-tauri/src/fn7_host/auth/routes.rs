//! The FN-7 auth routes behind ingress 131, as three rows because their
//! admissions differ: sign-in steps before any session ([`Entry`],
//! `Admission::PreSession`), the session projection ([`SessionRead`]) and
//! sign-out ([`SignOut`], `revokes_session`). Every refusal of a request this
//! shell cannot answer coherently relays before any effect.
use super::{admission, AccountAuthority};
use crate::proxy::{
    cookies,
    http_ingress::{
        extensions::{
            Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, PreSessionRequest,
        },
        session::SessionSource,
    },
};
use codevalanche_desktop_host_domain::{auth as domain, HttpReply};
use http::{HeaderMap, Method};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};

pub const DEV_SIGNIN: &str = "/api/codevalanche/auth/dev-signin";
pub const WEB_CAPABILITIES: &str = "/api/codevalanche/auth/web/capabilities";
pub const DESKTOP_OIDC: &str = "/api/codevalanche/auth/desktop/oidc";
pub const OIDC_ADMIT: &str = "/api/codevalanche/auth/oidc/admit";
pub const OIDC_SESSION: &str = "/api/codevalanche/auth/oidc/session";
pub const SESSION: &str = "/api/codevalanche/auth/session";
pub const LOGOUT: &str = "/api/codevalanche/auth/logout";
/// Every pre-session body Node bounds is at most 16 KiB.
pub const MAX_BODY: usize = 16 * 1024;
const DEV_SESSION_TTL_MS: i64 = 8 * 60 * 60 * 1000;
const NO_STORE: &str = "no-store, max-age=0";

fn json_response(status: u16, body: &Value, extra: Vec<(String, String)>) -> ExtensionResponse {
    let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
    headers.extend(extra);
    ExtensionResponse { status, headers, body: serde_json::to_vec(body).expect("JSON answer") }
}

fn no_store(status: u16, body: &Value) -> ExtensionResponse {
    json_response(status, body, vec![("cache-control".into(), NO_STORE.into())])
}

fn reply(answer: HttpReply) -> ExtensionResponse {
    ExtensionResponse {
        status: answer.status,
        headers: answer.headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), v.clone())).collect(),
        body: answer.encoded_body(),
    }
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

/// The request URL Next would report: the incoming Host, else the sidecar's.
pub(super) fn request_url(authority: &AccountAuthority, headers: &HeaderMap, path_and_query: &str) -> String {
    let host = header(headers, "host")
        .map(str::to_owned)
        .unwrap_or_else(|| format!("localhost:{}", authority.config.value("PORT").unwrap_or("")));
    format!("http://{host}{path_and_query}")
}

fn header_map(headers: &HeaderMap) -> HashMap<String, String> {
    headers
        .iter()
        .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned())))
        .collect()
}

pub struct Entry(pub Arc<AccountAuthority>);

impl ExtensionHandler for Entry {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "auth.entry.read"), ("POST", "auth.entry.write")]
    }
    fn matches(&self, path: &str) -> bool {
        matches!(path, DEV_SIGNIN | WEB_CAPABILITIES | DESKTOP_OIDC | OIDC_ADMIT | OIDC_SESSION)
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { MAX_BODY } else { 0 }
    }
    fn admission(&self, _: &Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Err("fn7_auth_pre_session_only")
    }
    fn serve_pre_session(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let authority = &*self.0;
        let path = request.uri.path();
        let now_ms = cookies::now_ms() as i64;
        match (request.method.as_str(), path) {
            ("GET", DEV_SIGNIN) => dev_signin(authority, request, now_ms),
            ("GET", WEB_CAPABILITIES) => Ok(web_capabilities(authority, request)),
            ("POST", DESKTOP_OIDC) => {
                if let Err((status, body)) = admission::verify_admission(authority, request.headers) {
                    return Ok(no_store(status, &body));
                }
                let answer = authority
                    .broker
                    .execute_bytes(request.body, now_ms as u64)
                    .ok_or("fn7_auth_custody_node")?;
                Ok(reply(answer.no_store(NO_STORE)))
            }
            ("POST", OIDC_ADMIT) => {
                if !authority.config.accounts_oidc {
                    return Ok(json_response(404, &json!({"ok":false,"reason":"accounts_mode_disabled"}), vec![]));
                }
                if authority.config.trusts_proxy_headers {
                    return Err("fn7_auth_trusted_proxy_node");
                }
                if let Err(retry_after) = authority.admit_limit.take(now_ms) {
                    return Ok(json_response(429, &admission::rate_limited_body(), vec![
                        ("retry-after".into(), retry_after.to_string()),
                        ("cache-control".into(), NO_STORE.into()),
                    ]));
                }
                if let Err((status, body)) = admission::verify_admission(authority, request.headers) {
                    return Ok(json_response(status, &body, vec![]));
                }
                // `TextDecoder('utf-8', {fatal: true})` drops a leading BOM.
                let bytes = request.body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(request.body);
                let Ok(body) = serde_json::from_slice::<Value>(bytes) else {
                    return Ok(json_response(400, &json!({"ok":false,"reason":"admission_request_invalid"}), vec![]));
                };
                let mode = body.get("mode").and_then(Value::as_str);
                if !matches!(mode, Some("online" | "offline")) {
                    return Ok(no_store(400, &json!({"ok":false,"reason":"admission_mode_invalid"})));
                }
                // A grant created while Node holds runs must be redeemed there.
                if authority.node_holds_runs() {
                    return Err("fn7_auth_node_runs");
                }
                let (status, answer) = match (mode, &authority.custody) {
                    (Some("offline"), _) => admission::admit_offline(authority, &body, now_ms),
                    // The online arms need the Supabase account's custody here;
                    // another backend provisions in Node.
                    (_, Some(custody)) if authority.config.supabase => {
                        admission::admit_online(custody, authority, &body, &|| cookies::now_ms() as i64)
                    }
                    _ => return Err("fn7_auth_online_node"),
                };
                Ok(no_store(status, &answer))
            }
            ("POST", OIDC_SESSION) => {
                if !authority.config.accounts_oidc {
                    return Ok(json_response(404, &json!({"ok":false,"reason":"accounts_mode_disabled"}), vec![]));
                }
                if let Err((status, body)) = admission::verify_admission(authority, request.headers) {
                    return Ok(json_response(status, &body, vec![]));
                }
                let body = serde_json::from_slice::<Value>(request.body).unwrap_or(Value::Null);
                let code = match admission::grant_code(&body) {
                    Ok(code) => code,
                    Err((status, answer)) => return Ok(json_response(status, &answer, vec![])),
                };
                match admission::redeem_grant(authority, code, now_ms) {
                    Ok(issued) => {
                        let mut response = no_store(200, &issued.body);
                        response.headers.push(("set-cookie".into(), issued.set_cookie));
                        Ok(response)
                    }
                    Err(Ok(((status, answer), true))) => Ok(no_store(status, &answer)),
                    Err(Ok(((status, answer), false))) => Ok(json_response(status, &answer, vec![])),
                    Err(Err(reason)) => Err(reason),
                }
            }
            _ => Err("fn7_auth_route"),
        }
    }
}

/// `auth/dev-signin`: the five-condition fence, then a real signed session.
fn dev_signin(authority: &AccountAuthority, request: &PreSessionRequest<'_>, now_ms: i64) -> Result<ExtensionResponse, &'static str> {
    let path_and_query = request.uri.path_and_query().map(|value| value.as_str()).unwrap_or(DEV_SIGNIN);
    let url = request_url(authority, request.headers, path_and_query);
    if !domain::dev_signin_available(&url, &header_map(request.headers), &authority.config.values) {
        return Ok(ExtensionResponse { status: 404, headers: vec![], body: vec![] });
    }
    let next = url::Url::parse(&url)
        .ok()
        .and_then(|parsed| parsed.query_pairs().find(|(key, _)| key == "next").map(|(_, value)| value.into_owned()));
    let redirect = domain::dev_signin_redirect(&url, next.as_deref());
    let expires = super::store::iso_ms(now_ms + DEV_SESSION_TTL_MS).ok_or("fn7_auth_clock")?;
    let claims = json!({
        "tenantId": "local-dev", "userId": "local-user",
        "email": "local-dev@codevalanche.local", "displayName": "Local Dev",
        "avatarUrl": null, "groups": [], "provider": "local-dev",
        "expiresAt": expires, "source": "local-dev", "sourceVersion": "dev-signin-route",
    });
    // Node throws here (a 500 page) when the mirror cannot be repaired.
    let token = authority.store.sign(&claims, now_ms).map_err(|_| "fn7_auth_revocation_store")?;
    let cookie = admission::session_cookie(&token, Some((DEV_SESSION_TTL_MS / 1000) as u64), now_ms, authority.config.secure_cookie);
    let wants_json = header(request.headers, "accept").is_some_and(|accept| accept.contains("application/json"));
    let mut response = if wants_json {
        json_response(200, &json!(public_display::Acknowledged { ok: true }), vec![])
    } else {
        ExtensionResponse { status: 307, headers: vec![("location".into(), redirect)], body: vec![] }
    };
    response.headers.push(("set-cookie".into(), cookie));
    response.headers.push(("cache-control".into(), NO_STORE.into()));
    Ok(response)
}

/// `auth/web/capabilities`: what the welcome screen may offer outside the shell.
fn web_capabilities(authority: &AccountAuthority, request: &PreSessionRequest<'_>) -> ExtensionResponse {
    let path_and_query = request.uri.path_and_query().map(|value| value.as_str()).unwrap_or(WEB_CAPABILITIES);
    let url = request_url(authority, request.headers, path_and_query);
    let local_fallback = domain::dev_signin_available(&url, &header_map(request.headers), &authority.config.values);
    match &authority.broker.web_capabilities {
        Some(Value::Object(capabilities)) => {
            let mut body = capabilities.clone();
            body.insert("localFallback".into(), json!(local_fallback));
            no_store(200, &Value::Object(body))
        }
        _ => no_store(503, &json!({"enabledBrokers": [], "signup": false, "localFallback": local_fallback})),
    }
}

/// `GET auth/session` for a session the ingress admitted: the profile fields
/// come from the very cookie it admitted, read back from the jar.
pub struct SessionRead(pub Arc<AccountAuthority>, pub Arc<cookies::SessionCookieJar>);

impl ExtensionHandler for SessionRead {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "auth.session.read")]
    }
    fn matches(&self, path: &str) -> bool {
        path == SESSION
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let now_ms = cookies::now_ms();
        let (cookie, _, fenced) = self.1.native_snapshot(now_ms).ok_or("session_absent")?;
        let verified = self.0.store.verify(&cookie, now_ms as i64).ok_or("fn7_auth_session_unverified")?;
        if fenced || verified.jti != request.session.jti {
            return Err("state_changed");
        }
        let id = request_id(request.headers);
        let mut body = session_projection(&verified.claims, &id);
        if let Some(sole) = super::local_profile::sole_local_identity(&self.0, &request.session.tenant_id) {
            body["session"]["soleLocalIdentity"] = json!(sole);
        }
        if let Some(said) = super::local_profile::guest_projects(&self.0, &request.session.tenant_id) {
            body["session"]["guestProjects"] = json!(said);
        }
        let mut response = no_store(200, &body);
        response.headers.push(("x-request-id".into(), id));
        Ok(response)
    }
}

/// `resolveSession` under the desktop profile the ingress admits: desktop-cookie
/// identity, LocalDev entitlements, no enterprise requirement.
pub fn session_projection(claims: &serde_json::Map<String, Value>, request_id: &str) -> Value {
    let field = |key: &str| claims.get(key).cloned().filter(|value| !value.is_null()).unwrap_or(Value::Null);
    let display = public_display::SessionDisplay {
        tenant_id: field("tenantId"),
        user_id: field("userId"),
        display_name: field("displayName"),
        email: field("email"),
        avatar_url: field("avatarUrl"),
        auth_provider: field("provider"),
        identity_source: field("source"),
        entitlements_source: "local-dev".into(),
        source_version: None,
        global_roles: vec!["owner".into(), "tenant_admin".into()],
        project_roles: Default::default(),
        apps: vec!["codevalanche".into(), "codevalanche-studio".into(), "codevalanche-workspaces".into()],
        request_id: request_id.into(),
        identity_adapter: "desktop-cookie".into(),
        enterprise_required: false,
    };
    let mut body = json!({ "ok": true, "session": display });
    // The account itself, when its session opens the local projects.
    if let Some(subject) = claims.get(super::local_profile::ACCOUNT_SUBJECT).and_then(Value::as_str) {
        body["session"]["accountUserId"] = json!(subject);
        body["session"]["accountTenantId"] = json!(super::store::account_tenant_id(subject));
    }
    body
}

/// `resolveRequestId`; the same id the envelope puts on the answer, so a
/// fresh one is minted here and kept by the envelope.
pub fn request_id(headers: &HeaderMap) -> String {
    header(headers, "x-request-id")
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b)))
        .map(str::to_owned)
        .unwrap_or_else(|| format!("req_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]))
}

mod public_display;

/// `POST auth/logout` for a session the ingress admitted, under the fence
/// 131 holds for a sign-out.
pub struct SignOut(pub Arc<AccountAuthority>);

impl ExtensionHandler for SignOut {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "auth.logout")]
    }
    fn matches(&self, path: &str) -> bool {
        path == LOGOUT
    }
    fn max_body(&self, _: &Method, _: &'static str) -> usize {
        MAX_BODY
    }
    fn revokes_session(&self, _: &Method, _: &'static str) -> bool {
        true
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let authority = &*self.0;
        // An online account's sign-out also withdraws its credential
        // (`forgetSupabaseDesktopSession`): here when the shell holds the
        // custody, else where the credential is.
        let online = request.session.source == SessionSource::SupabaseAccount;
        if online && authority.custody.is_none() {
            return Err("fn7_auth_online_node");
        }
        // Node's agent runs for this identity must end with it; only Node can.
        if authority.node_holds_runs() {
            return Err("fn7_auth_node_runs");
        }
        let url = request_url(authority, request.headers, LOGOUT);
        if let Err(reason) = domain::logout_same_origin(
            &url,
            header(request.headers, "host"),
            header(request.headers, "origin"),
            header(request.headers, "sec-fetch-site"),
        ) {
            return Ok(json_response(
                403,
                &json!(public_display::Refused {
                    ok: false,
                    error: "Codevalanche logout request was rejected.",
                    reasons: [reason],
                }),
                vec![],
            ));
        }
        let session = request.session;
        // The custody's withdrawal and the web-remote `logout` (its owner
        // cleared); no Node runs, so no listener of Node's is left to tell.
        if let (true, Some(custody), Some(reference)) =
            (online, &authority.custody, session.source_version.as_deref().filter(|reference| !reference.is_empty()))
        {
            custody.sign_out(reference, session.account_subject());
        }
        let now_ms = cookies::now_ms() as i64;
        let revoked = authority.store.revoke_jti(&session.user_id, &session.jti, session.expires_at_ms, now_ms);
        let mut response = json_response(200, &json!(public_display::SignedOut { ok: true, revoked }), vec![]);
        response
            .headers
            .push(("set-cookie".into(), admission::session_cookie("", Some(0), now_ms, authority.config.secure_cookie)));
        Ok(response)
    }
}

/// The registration builders: each row exists only when this launch installed
/// the account authority (`fn7_auth::compose_at_boot`).
pub fn build_entry(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    super::installed().map(|authority| Arc::new(Entry(authority)) as Arc<dyn ExtensionHandler>)
}
pub fn build_web(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    super::installed().map(|authority| Arc::new(super::web_flow::WebSignIn::new(authority)) as Arc<dyn ExtensionHandler>)
}
pub fn build_session(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let (authority, jar) = (super::installed()?, super::installed_jar()?);
    Some(Arc::new(SessionRead(authority, jar)) as Arc<dyn ExtensionHandler>)
}
pub fn build_sign_out(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    super::installed().map(|authority| Arc::new(SignOut(authority)) as Arc<dyn ExtensionHandler>)
}
