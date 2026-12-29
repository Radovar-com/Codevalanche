//! Browser sign-in: `GET auth/web/start`, `GET auth/web/callback` and the
//! callback's registered alias `GET /codevalanche/oidc/callback`, as Node's
//! `webOidcFlow.ts` and the three route files answer them.
//!
//! * `start` asks the identity provider for its discovery, writes the
//!   authorization request (state, nonce, PKCE verifier; the browser flow never
//!   asks for offline access) and redirects to it, keeping the secrets in a
//!   signed, five-minute, HttpOnly flow cookie. Nothing is stored here.
//! * `callback` opens that cookie, compares the state, exchanges the code and
//!   hands the ID token to the shell's own admission and session routes
//!   ([`LoginPort`]); it ends in a redirect to the studio (or the account page),
//!   either with the new session cookie or with `?authError=<reason>`.
//!
//! Neither a code nor a token is ever logged or put in an answer: the only
//! values that leave are the redirect to the provider, the flow cookie and the
//! session cookie the admission issued.
//!
//! What stays Node's, because it cannot be answered coherently here and is
//! decided before any effect: the accounts service mode, a trusted proxy (the
//! callers are bucketed by an address only Node resolves), a configured web
//! origin Node would fail on, and an admission another process must answer
//! (Node holds agent runs, or the account backend is not Supabase).
use super::{admission, routes, trimmed, AccountAuthority};
use crate::proxy::{
    cookies,
    http_ingress::extensions::{Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, PreSessionRequest},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use http::{HeaderMap, HeaderValue, Method, Uri};
use serde_json::{json, Value};
use sha2::Sha256;
use std::sync::{Arc, Mutex, PoisonError};
use url::Url;

pub const START: &str = "/api/codevalanche/auth/web/start";
pub const CALLBACK: &str = "/api/codevalanche/auth/web/callback";
pub const ALIAS: &str = "/codevalanche/oidc/callback";
pub const FLOW_COOKIE: &str = "creator_oidc_flow";
const FLOW_TTL_MS: f64 = 5.0 * 60.0 * 1000.0;
const FLOW_FUTURE_SKEW_MS: f64 = 30_000.0;
const NO_STORE: &str = "no-store, max-age=0";
const START_PER_CALLER: u32 = 10;
const CALLBACK_PER_CALLER: u32 = 20;
const WINDOW_MS: i64 = 60_000;

type HmacSha256 = Hmac<Sha256>;

/// `checkCodevalancheAuthRateLimit` for one route. Without a trusted proxy
/// every caller is the one `untrusted-origin` bucket, so the route's own
/// ceiling (always higher) never binds first: a fixed window, one bucket.
pub struct Window {
    limit: u32,
    state: Mutex<Option<(i64, u32)>>,
}
impl Window {
    pub fn new(limit: u32) -> Self {
        Self { limit, state: Mutex::new(None) }
    }
    /// `Err(retry_after_seconds)` once the window's budget is spent.
    pub fn take(&self, now_ms: i64) -> Result<(), i64> {
        let mut window = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        match window.as_mut() {
            Some((started, count)) if now_ms - *started < WINDOW_MS => {
                if *count >= self.limit {
                    return Err(((WINDOW_MS - (now_ms - *started)) as f64 / 1000.0).ceil().max(1.0) as i64);
                }
                *count += 1;
            }
            _ => *window = Some((now_ms, 1)),
        }
        Ok(())
    }
}

/// What the callback asks of the shell's admission, in process.
pub struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
    pub set_cookies: Vec<String>,
}
pub trait LoginPort: Send + Sync {
    /// Whether the admission can be answered here at all; if not, the whole
    /// callback relays before the code is spent.
    fn available(&self) -> bool;
    /// `POST auth/oidc/admit`, or the reason Node answers it.
    fn admit(&self, body: &Value) -> Result<Reply, &'static str>;
    /// `POST auth/oidc/session`, or the reason Node answers it.
    fn redeem(&self, body: &Value) -> Result<Reply, &'static str>;
}

/// The shell's own admission and session routes, called with the per-launch
/// secrets the sidecar's callback sent to itself.
pub struct InProcess(pub Arc<AccountAuthority>);
impl InProcess {
    fn post(&self, path: &'static str, body: &Value) -> Result<Reply, &'static str> {
        use crate::proxy::policy;
        let config = &self.0.config;
        let mut headers = HeaderMap::new();
        headers.insert("content-type", HeaderValue::from_static("application/json"));
        for (name, value) in [(policy::LAUNCH_TOKEN_HEADER, &config.launch_token), (policy::ADMISSION_HEADER, &config.admission_secret)] {
            headers.insert(
                http::HeaderName::from_static(name),
                HeaderValue::from_str(value).unwrap_or(HeaderValue::from_static("")),
            );
        }
        let uri: Uri = path.parse().map_err(|_| "fn7_auth_web_route")?;
        let bytes = serde_json::to_vec(body).map_err(|_| "fn7_auth_web_route")?;
        let answer = routes::Entry(self.0.clone()).serve_pre_session(&PreSessionRequest {
            method: &Method::POST,
            uri: &uri,
            headers: &headers,
            action: "auth.entry.write",
            body: &bytes,
        })?;
        Ok(Reply {
            status: answer.status,
            set_cookies: answer.headers.iter().filter(|(name, _)| name.eq_ignore_ascii_case("set-cookie")).map(|(_, value)| value.clone()).collect(),
            body: answer.body,
        })
    }
}
impl LoginPort for InProcess {
    fn available(&self) -> bool {
        let authority = &self.0;
        !authority.config.trusts_proxy_headers
            && !authority.node_holds_runs()
            && authority.config.supabase
            && authority.custody.is_some()
    }
    fn admit(&self, body: &Value) -> Result<Reply, &'static str> {
        self.post(routes::OIDC_ADMIT, body)
    }
    fn redeem(&self, body: &Value) -> Result<Reply, &'static str> {
        self.post(routes::OIDC_SESSION, body)
    }
}

pub struct WebSignIn {
    authority: Arc<AccountAuthority>,
    port: Box<dyn LoginPort>,
    clock: Box<dyn Fn() -> i64 + Send + Sync>,
    start_limit: Window,
    callback_limit: Window,
}

impl WebSignIn {
    pub fn new(authority: Arc<AccountAuthority>) -> Self {
        let port = Box::new(InProcess(authority.clone()));
        Self::with_ports(authority, port, || cookies::now_ms() as i64)
    }
    pub fn with_ports(
        authority: Arc<AccountAuthority>,
        port: Box<dyn LoginPort>,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        Self {
            authority,
            port,
            clock: Box::new(clock),
            start_limit: Window::new(START_PER_CALLER),
            callback_limit: Window::new(CALLBACK_PER_CALLER),
        }
    }
}

// --- JavaScript spellings -------------------------------------------------

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `encodeURIComponent`.
fn encode_uri_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `decodeURIComponent`: `None` where it throws (a bad escape or bad UTF-8).
fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let pair = bytes.get(at + 1..at + 3)?;
            let value = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
            if !pair.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(value);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

// --- the flow cookie ------------------------------------------------------

/// A sign-in attempt, as the cookie carries it.
struct Flow {
    state: String,
    nonce: String,
    code_verifier: String,
    redirect_uri: String,
    issued_at_ms: f64,
    return_to_account: bool,
    /// `returnTo` as sealed (anything but `/account` is read as the studio).
    return_to: Option<String>,
}
enum Inspection {
    Ok(Flow),
    Absent,
    Expired,
    Invalid,
}

fn mac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

impl AccountAuthority {
    /// `getFlowSecret`: derived from the session secret, which Node trims and
    /// requires to be at least 16 characters; `None` where it throws.
    fn flow_secret(&self) -> Option<String> {
        let secret = trimmed(self.store.secret());
        (units(secret) >= 16).then(|| URL_SAFE_NO_PAD.encode(mac(secret.as_bytes(), b"codevalanche-web-oidc-flow-v1")))
    }
}

fn seal(authority: &AccountAuthority, flow: &Flow) -> Option<String> {
    let key = authority.flow_secret()?;
    let text = |value: &str| serde_json::to_string(value).expect("a string serializes");
    let mut payload = format!(
        r#"{{"state":{},"nonce":{},"codeVerifier":{},"redirectUri":{},"issuedAtMs":{}"#,
        text(&flow.state),
        text(&flow.nonce),
        text(&flow.code_verifier),
        text(&flow.redirect_uri),
        flow.issued_at_ms as i64,
    );
    if flow.return_to_account {
        payload.push_str(r#","returnTo":"/account""#);
    }
    payload.push('}');
    let payload = URL_SAFE_NO_PAD.encode(payload);
    let signature = URL_SAFE_NO_PAD.encode(mac(key.as_bytes(), payload.as_bytes()));
    Some(format!("{payload}.{signature}"))
}

/// `inspectCodevalancheWebOidcFlow`; `Err` where Node throws (no flow secret).
fn inspect(authority: &AccountAuthority, token: &str, now_ms: f64) -> Result<Inspection, ()> {
    if token.is_empty() {
        return Ok(Inspection::Absent);
    }
    let mut parts = token.split('.');
    let (payload, signature, extra) = (parts.next().unwrap_or(""), parts.next(), parts.next());
    let signature = match signature {
        Some(signature) if !payload.is_empty() && !signature.is_empty() && extra.is_none_or(str::is_empty) => signature,
        _ => return Ok(Inspection::Invalid),
    };
    // The secret is asked for only once the shape is plausible, as Node does.
    let key = authority.flow_secret().ok_or(())?;
    let expected = URL_SAFE_NO_PAD.encode(mac(key.as_bytes(), payload.as_bytes()));
    if !constant_time_eq(signature.as_bytes(), expected.as_bytes()) {
        return Ok(Inspection::Invalid);
    }
    let Some(parsed) = URL_SAFE_NO_PAD
        .decode(payload)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return Ok(Inspection::Invalid);
    };
    let text = |key: &str| parsed.get(key).and_then(Value::as_str).filter(|value| !value.is_empty()).map(str::to_owned);
    let (Some(state), Some(nonce), Some(code_verifier), Some(redirect_uri), Some(issued_at_ms)) = (
        text("state"),
        text("nonce"),
        text("codeVerifier"),
        text("redirectUri"),
        parsed.get("issuedAtMs").and_then(Value::as_f64),
    ) else {
        return Ok(Inspection::Invalid);
    };
    // A cookie stamped in the future is a bad cookie, not an expiry.
    if issued_at_ms > now_ms + FLOW_FUTURE_SKEW_MS {
        return Ok(Inspection::Invalid);
    }
    if now_ms - issued_at_ms > FLOW_TTL_MS {
        return Ok(Inspection::Expired);
    }
    let return_to = parsed.get("returnTo").and_then(Value::as_str).map(str::to_owned);
    Ok(Inspection::Ok(Flow {
        state,
        nonce,
        code_verifier,
        redirect_uri,
        issued_at_ms,
        return_to_account: return_to.as_deref() == Some("/account"),
        return_to,
    }))
}

// --- answers --------------------------------------------------------------

/// What Next's `response.cookies.set(...)` writes for the flow cookie.
fn cookie_line(value: &str, max_age: u64, now_ms: i64, secure: bool) -> String {
    let mut attributes = vec!["Path=/".to_owned()];
    if max_age > 0 {
        attributes.push(format!("Expires={}", admission::utc_string(now_ms.saturating_add(max_age as i64 * 1000))));
    }
    attributes.push(format!("Max-Age={max_age}"));
    if secure {
        attributes.push("Secure".into());
    }
    attributes.push("HttpOnly".into());
    attributes.push("SameSite=lax".into());
    format!("{FLOW_COOKIE}={value}; {}", attributes.join("; "))
}

/// `NextResponse.redirect(url)`: a 307 with the URL as the browser must read it.
fn redirect(location: &Url, extra: Vec<(String, String)>) -> ExtensionResponse {
    let mut headers = vec![("location".to_owned(), location.as_str().to_owned())];
    headers.extend(extra);
    ExtensionResponse { status: 307, headers, body: Vec::new() }
}

/// The first value of each query name (`readCodevalancheRouteQuery`).
fn first_values(url: &Url) -> Vec<(String, String)> {
    let mut seen: Vec<(String, String)> = Vec::new();
    for (name, value) in url.query_pairs() {
        if !seen.iter().any(|(known, _)| known == name.as_ref()) {
            seen.push((name.into_owned(), value.into_owned()));
        }
    }
    seen
}
fn value_of<'a>(values: &'a [(String, String)], name: &str) -> Option<&'a str> {
    values.iter().find(|(known, _)| known == name).map(|(_, value)| value.as_str())
}

impl WebSignIn {
    fn config_value(&self, key: &str) -> &str {
        self.authority.config.value(key).unwrap_or("")
    }

    /// `/account` in the accounts service, `/studio` in the desktop.
    fn landing(&self) -> &'static str {
        if self.authority.config.service_accounts { "/account" } else { "/studio" }
    }

    /// What no coherent native answer exists for; decided before any effect.
    fn relay_before_effects(&self) -> Result<(), &'static str> {
        let config = &self.authority.config;
        if config.service_accounts || config.trusts_proxy_headers {
            return Err("fn7_auth_web_node");
        }
        Ok(())
    }

    /// `resolveCodevalancheWebAuthOrigin`, with Node's throw as `Err`.
    fn auth_origin(&self, request_url: &Url) -> Result<String, &'static str> {
        let configured = trimmed(self.config_value("CODEVALANCHE_WEB_AUTH_ORIGIN"));
        let parsed = if configured.is_empty() {
            request_url.clone()
        } else {
            Url::parse(configured).map_err(|_| "web_oidc_unconfigured")?
        };
        if !matches!(parsed.scheme(), "http" | "https") || !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("web_oidc_unconfigured");
        }
        Ok(parsed.origin().ascii_serialization())
    }

    /// `resolveCodevalancheWebAuthUrl`.
    fn auth_url(&self, request_url: &Url, path: &str) -> Result<Url, &'static str> {
        let origin = self.auth_origin(request_url)?;
        Url::parse(&format!("{origin}/")).and_then(|base| base.join(path)).map_err(|_| "web_oidc_unconfigured")
    }

    /// `start`'s refusals: relative to the request's own URL.
    fn start_failure(&self, request_url: &Url, reason: &str) -> ExtensionResponse {
        let target = request_url.join(&format!("{}?authError={reason}", self.landing())).unwrap_or_else(|_| request_url.clone());
        redirect(&target, Vec::new())
    }

    fn start(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        self.relay_before_effects()?;
        let authority = &*self.authority;
        let now = (self.clock)();
        let path_and_query = request.uri.path_and_query().map(|value| value.as_str()).unwrap_or(START);
        let request_url = Url::parse(&routes::request_url(authority, request.headers, path_and_query)).map_err(|_| "fn7_auth_web_url")?;
        if let Err(retry_after) = self.start_limit.take(now) {
            let target = request_url.join(&format!("{}?authError=rate_limited", self.landing())).map_err(|_| "fn7_auth_web_url")?;
            return Ok(redirect(&target, vec![
                ("retry-after".into(), retry_after.to_string()),
                ("cache-control".into(), NO_STORE.into()),
            ]));
        }
        let query = first_values(&request_url);
        // `z.string().max(32).optional().catch(undefined)`.
        let requested = value_of(&query, "mode").filter(|mode| units(mode) <= 32);
        let mode = match requested {
            Some(ENTRY_SIGNUP) => ENTRY_SIGNUP,
            Some(broker @ (ENTRY_GOOGLE | ENTRY_APPLE | ENTRY_GITHUB)) => broker,
            _ => ENTRY_SIGNIN,
        };
        let reauthenticate = value_of(&query, "reauthenticate") == Some("1");
        let return_to_account = value_of(&query, "returnTo") == Some("account");
        let redirect_uri = || {
            self.auth_origin(&request_url)
                .map(|origin| format!("{origin}{ALIAS}"))
                .map_err(|_| "idp_misconfigured")
        };
        let authorization = match authority.broker.web_authorization(mode, redirect_uri, reauthenticate, now as u64) {
            Ok(authorization) => authorization,
            Err(reason @ ("idp_unreachable" | "sign_in_method_unavailable")) => return Ok(self.start_failure(&request_url, reason)),
            Err(_) => return Ok(self.start_failure(&request_url, "idp_misconfigured")),
        };
        let flow = Flow {
            state: authorization.state,
            nonce: authorization.nonce,
            code_verifier: authorization.code_verifier,
            redirect_uri: query_param(&authorization.url, "redirect_uri").unwrap_or_default(),
            issued_at_ms: now as f64,
            return_to_account,
            return_to: None,
        };
        let Some(sealed) = seal(authority, &flow) else {
            return Ok(self.start_failure(&request_url, "idp_misconfigured"));
        };
        Ok(redirect(&authorization.url, vec![
            ("set-cookie".into(), cookie_line(&sealed, 5 * 60, now, authority.config.secure_cookie)),
            ("cache-control".into(), NO_STORE.into()),
        ]))
    }

    /// `callback`'s `failure`: the flow cookie is cleared unless `keep_flow`.
    fn callback_failure(&self, request_url: &Url, reason: &str, keep_flow: bool) -> Result<ExtensionResponse, &'static str> {
        let target = self.auth_url(request_url, &format!("{}?authError={}", self.landing(), encode_uri_component(reason)))?;
        let mut extra = Vec::new();
        if !keep_flow {
            // `{ httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 }`.
            extra.push(("set-cookie".into(), cookie_line("", 0, 0, false)));
        }
        Ok(redirect(&target, extra))
    }

    fn callback(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        self.relay_before_effects()?;
        let authority = &*self.authority;
        let now = (self.clock)();
        let path_and_query = request.uri.path_and_query().map(|value| value.as_str()).unwrap_or(CALLBACK);
        let request_url = Url::parse(&routes::request_url(authority, request.headers, path_and_query)).map_err(|_| "fn7_auth_web_url")?;
        // Node cannot build its own refusal for an origin it throws on.
        self.auth_origin(&request_url).map_err(|_| "fn7_auth_web_origin")?;
        if self.callback_limit.take(now).is_err() {
            return self.callback_failure(&request_url, "rate_limited", true);
        }
        let joined: Vec<&str> = request.headers.get_all("cookie").iter().filter_map(|value| value.to_str().ok()).collect();
        let cookie_header = (!joined.is_empty()).then(|| joined.join(", "));
        let flow_cookie = cookie_header.as_deref().and_then(|header| {
            header
                .split(';')
                .map(trimmed)
                .find(|part| part.starts_with(&format!("{FLOW_COOKIE}=")))
                .map(str::to_owned)
        });
        let raw_flow = match flow_cookie {
            Some(part) => match decode_uri_component(&part[FLOW_COOKIE.len() + 1..]) {
                Some(value) => value,
                None => return self.callback_failure(&request_url, "exchange_rejected", false),
            },
            None => String::new(),
        };
        let flow = match inspect(authority, &raw_flow, now as f64) {
            Err(()) => return self.callback_failure(&request_url, "idp_misconfigured", false),
            Ok(Inspection::Absent) => return self.callback_failure(&request_url, "callback_already_used", false),
            Ok(Inspection::Expired) => return self.callback_failure(&request_url, "callback_expired", false),
            Ok(Inspection::Invalid) => return self.callback_failure(&request_url, "exchange_rejected", false),
            Ok(Inspection::Ok(flow)) => flow,
        };
        // Only the three parameters the callback reads, each bounded.
        let query = first_values(&request_url);
        let bounded = [("state", 2_048), ("error", 512), ("code", 8_192)]
            .iter()
            .all(|(name, max)| value_of(&query, name).is_none_or(|value| units(value) <= *max));
        if !bounded || value_of(&query, "state") != Some(flow.state.as_str()) {
            return self.callback_failure(&request_url, "exchange_rejected", true);
        }
        let idp_error = value_of(&query, "error").unwrap_or("");
        if idp_error == "access_denied" {
            return self.callback_failure(&request_url, "sign_in_cancelled", false);
        }
        let code = value_of(&query, "code").unwrap_or("");
        if code.is_empty() || !idp_error.is_empty() {
            return self.callback_failure(&request_url, "idp_declined", false);
        }
        // From here the code is spent: the admission must be one this shell answers.
        if !self.port.available() {
            return Err("fn7_auth_online_node");
        }
        let id_token = match authority.broker.web_exchange(code, &flow.code_verifier, &flow.redirect_uri, now as u64) {
            Ok(token) => token,
            Err(reason @ ("idp_unreachable" | "exchange_rejected" | "callback_already_used")) => {
                return self.callback_failure(&request_url, reason, false)
            }
            Err(_) => return self.callback_failure(&request_url, "exchange_rejected", false),
        };
        let admitted = self.port.admit(&json!({
            "mode": "online", "flow": "interactive", "idToken": id_token, "expectedNonce": flow.nonce,
        }))?;
        let admission = match serde_json::from_slice::<Value>(&admitted.body) {
            Ok(Value::Null) | Err(_) => return self.callback_failure(&request_url, "exchange_rejected", false),
            Ok(value) => value,
        };
        let grant = admission.get("grantCode");
        if !(200..300).contains(&admitted.status) || !truthy(admission.get("ok")) || !truthy(grant) {
            let reason = match admission.get("reason") {
                Some(Value::String(text)) if !text.is_empty() => text.clone(),
                value if !truthy(value) => "exchange_rejected".to_owned(),
                // JavaScript writes whatever truthy value it was given into the
                // address as text; the shapes with an unambiguous text are the
                // ones answered here, the rest stay with Node.
                Some(Value::Number(number)) if number.as_i64().is_some_and(|n| n.unsigned_abs() <= (1 << 53)) || number.as_u64().is_some_and(|n| n <= (1 << 53)) => number.to_string(),
                Some(Value::Bool(true)) => "true".to_owned(),
                Some(Value::Object(_)) => "[object Object]".to_owned(),
                Some(_) => return Err("fn7_auth_web_reason"),
                None => "exchange_rejected".to_owned(),
            };
            return self.callback_failure(&request_url, &reason, false);
        }
        let session = self.port.redeem(&json!({ "grantCode": grant }))?;
        if !(200..300).contains(&session.status) {
            let redeemed = serde_json::from_slice::<Value>(&session.body).ok();
            let reason = redeemed.as_ref().and_then(|value| value.get("reason")).and_then(Value::as_str);
            let reason = if reason == Some("account_status_unavailable") || session.status == 503 {
                "idp_unreachable"
            } else {
                match reason {
                    Some(text) if !text.is_empty() => text,
                    _ => "exchange_rejected",
                }
            };
            return self.callback_failure(&request_url, reason, false);
        }
        let landing = if flow.return_to.as_deref() == Some("/account") { "/account" } else { "/studio" };
        let target = self.auth_url(&request_url, landing)?;
        // Node clears the flow cookie on success with `secure: true` whatever the session cookie carries.
        let mut extra = vec![("set-cookie".into(), cookie_line("", 0, 0, true))];
        extra.extend(session.set_cookies.into_iter().map(|cookie| ("set-cookie".to_owned(), cookie)));
        extra.push(("cache-control".into(), NO_STORE.into()));
        Ok(redirect(&target, extra))
    }
}

fn query_param(url: &Url, name: &str) -> Option<String> {
    url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
}

impl ExtensionHandler for WebSignIn {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "auth.entry.read")]
    }
    fn matches(&self, path: &str) -> bool {
        matches!(path, START | CALLBACK | ALIAS)
    }
    fn admission(&self, _: &Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Err("fn7_auth_pre_session_only")
    }
    fn serve_pre_session(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        match request.uri.path() {
            START => self.start(request),
            CALLBACK | ALIAS => self.callback(request),
            _ => Err("fn7_auth_route"),
        }
    }
}

const ENTRY_SIGNIN: &str = "signin";
const ENTRY_SIGNUP: &str = "signup";
const ENTRY_GOOGLE: &str = "google";
const ENTRY_APPLE: &str = "apple";
const ENTRY_GITHUB: &str = "github";
