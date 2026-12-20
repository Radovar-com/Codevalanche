//! `/api/codevalanche-desktop/web-remote`, answered by the shell (FN-7, L7d).
//!
//! The Web remote lets the signed-in owner reach this PC from a browser over
//! the phone link's encrypted relay. The feature is OFF in the public build:
//! `phoneCompanion` is off by default (`feature_flags`), and only the owner's
//! environment override turns it on. This file owns what Node's route and
//! `codevalancheDesktopWebRemoteRuntime.ts` answer when no relay session is
//! running: the owner's state (`GET`), the owner's commands (`POST`), the
//! gates in Node's order (compiled feature flag, then the signed-in online
//! account), the origin and body admission, and the command parser, with
//! Node's codes and status.
//!
//! THE SERVICE. The relay service itself (the encrypted transport to the
//! relay, the pairing protocol, the browser registry and the phone dispatch
//! table) is the Rust phone bridge's `web_remote` module
//! (`codevalanche-phone-bridge`, port of `desktop/bridge/webRemoteService.mjs`),
//! reached through [`WebRemoteService`] and installed once with
//! [`install_service`]. Without one, `enable` ends where Node ends in a build
//! that provisions no relay: the private `web-remote/` directory exists and
//! the owner is told `web_remote_unavailable`.
//!
//! The origin rule: Node compares the request's `Origin` with its own URL.
//! The proxy re-authors `Origin` and `Host` to the sidecar's own origin for
//! every request it forwards, so over this ingress the comparison holds by
//! construction and only `Sec-Fetch-Site` decides, which [`serve`] passes
//! through untouched. [`answer`] keeps Node's whole rule for the replay.
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse, BODY_CEILING},
    session::{AdmittedSession, SessionSource},
};
use http::Method;
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

/// Held: whether the phone link stays in the product is the owner's decision.
pub const FLAG: &str = "CODEVALANCHE_DESKTOP_NATIVE_WEB_REMOTE";
pub const PATH: &str = "/api/codevalanche-desktop/web-remote";
/// Node's `boundedJson` stops reading here.
const NODE_BODY_LIMIT: usize = 24_000;
const INVALID: &str = r#"{"ok":false,"error":"web_remote_request_invalid"}"#;
const UNAVAILABLE: &str = r#"{"ok":false,"error":"web_remote_unavailable"}"#;
const ACCOUNT_REQUIRED: &str = r#"{"ok":false,"error":"web_remote_account_required"}"#;

/// What only the host knows. Both answers are read at the moment of the request.
pub trait Host: Send + Sync {
    /// `isCodevalanchePhoneCompanionEnabled()`: remote kill switch, the
    /// environment override, the owner's stored choice, the build default.
    fn phone_enabled(&self) -> bool;
    /// `isSupabaseDesktopSessionPresent(claims)` for an online-account session:
    /// a reference, an unexpired session, the web-remote owner being this
    /// user, and the token custody still holding the entry for them.
    fn session_present(&self, session: &AdmittedSession) -> bool;
    /// `verifySupabaseDesktopWebRemoteOwner`: read again at the moment the
    /// service is created, after the availability check and before anything is
    /// made on disk. Where it fails the owner is told the service is unavailable.
    fn owner_verified(&self, session: &AdmittedSession) -> bool {
        self.session_present(session)
    }
}

/// The running Web remote, as the owner's commands reach it. The phone
/// bridge's `web_remote::OwnerService` has this exact shape; the integrator
/// forwards one to the other. Calls may block briefly (the relay connects).
pub trait WebRemoteService: Send + Sync {
    /// Starts Web remote: its state, or Node's error code.
    fn enable(&self) -> Result<Value, String>;
    fn disable(&self);
    /// `{enabled, pending, matching, browsers, relay}`.
    fn state(&self) -> Value;
    /// The code on screen: `{code, expiresAt}`.
    fn open_pairing(&self) -> Result<Value, String>;
    fn approve(&self, request_id: &str, code: &str) -> Result<(), String>;
    fn deny(&self, request_id: &str);
    fn revoke(&self, request_id: &str);
    fn sign_out_all_browsers(&self);
}

static SERVICE: OnceLock<Arc<dyn WebRemoteService>> = OnceLock::new();

/// Installs the process's Web remote service, before the route is built.
/// The first installation wins.
pub fn install_service(service: Arc<dyn WebRemoteService>) -> bool {
    SERVICE.set(service).is_ok()
}

/// The part of the environment the route reads (`process.env` in Node).
#[derive(Clone, Debug, Default)]
pub struct Config {
    /// `CODEVALANCHE_DESKTOP_USER_DATA_DIR`, trimmed, when absolute.
    pub profile: Option<PathBuf>,
    /// `resolveSupabaseFeedbackService(process.env) !== null`.
    pub account_service: bool,
}

/// JavaScript `String.prototype.trim`.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

impl Config {
    pub fn from_values(values: &HashMap<String, String>) -> Self {
        let profile = values
            .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .map(|value| js_trim(value))
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .filter(|path| path.is_absolute());
        Self { profile, account_service: feedback_service(values) }
    }
}

/// `resolveSupabaseFeedbackService` (productAccountBackend.ts): present or not.
pub fn feedback_service(values: &HashMap<String, String>) -> bool {
    let get = |key: &str| values.get(key).map(String::as_str);
    if get("CODEVALANCHE_ACCOUNTS_BACKEND") != Some("supabase") {
        return false;
    }
    let base = url::Url::parse(get("CODEVALANCHE_SUPABASE_URL").unwrap_or("")).ok();
    let bare = |base: &url::Url| {
        base.scheme() == "https"
            && base.username().is_empty()
            && base.password().is_none()
            && base.path() == "/"
            && base.query().is_none()
            && base.fragment().is_none()
    };
    // `resolveSupabaseAccountPublishableKey`: `^sb_publishable_[A-Za-z0-9_-]+$` on the trimmed text.
    let publishable = |raw: Option<&str>| {
        raw.map(js_trim).is_some_and(|key| {
            key.strip_prefix("sb_publishable_")
                .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        })
    };
    if get("CODEVALANCHE_ACCOUNT_V2_ENABLED") == Some("1") {
        return base.is_some_and(|base| bare(&base)) && publishable(get("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY"));
    }
    base.is_some_and(|base| bare(&base))
        && get("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY").map(js_trim).is_some_and(|key| !key.is_empty())
}

/// What `WebRemoteOwnerCommand` can be once the parser has accepted it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Enable,
    /// Every accepted command that is not `enable`. With no relay session
    /// running they all end alike (`{ ok: true, state: off(true) }`), including
    /// an `action` that is an array JavaScript prints as a command name.
    Other,
}

/// `String(value)` for the shapes JSON can produce, as far as matching a
/// command name needs: arrays join their items with `,`, `null` is empty.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Null => String::new(),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

fn request_id(value: &Value) -> bool {
    let Some(text) = value.as_str() else { return false };
    let bytes = text.as_bytes();
    let shape = [8usize, 4, 4, 4, 12];
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    if bytes.len() != 36 {
        return false;
    }
    let mut at = 0;
    for (index, length) in shape.iter().enumerate() {
        if index > 0 {
            if bytes[at] != b'-' {
                return false;
            }
            at += 1;
        }
        for offset in 0..*length {
            let byte = bytes[at + offset];
            let ok = match (index, offset) {
                (2, 0) => byte == b'4',
                (3, 0) => matches!(byte, b'8' | b'9' | b'a' | b'b'),
                _ => hex(byte),
            };
            if !ok {
                return false;
            }
        }
        at += length;
    }
    true
}

/// `parseWebRemoteOwnerCommand`.
pub fn parse_command(input: &Value) -> Option<Command> {
    let object = input.as_object()?;
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let keys = keys.join(",");
    let action = object.get("action");
    let printed = action.map(js_string).unwrap_or_else(|| "undefined".into());
    if ["enable", "disable", "open-pairing", "logout-all"].contains(&printed.as_str()) {
        if keys != "action" {
            return None;
        }
        return Some(if action.and_then(Value::as_str) == Some("enable") { Command::Enable } else { Command::Other });
    }
    if !object.get("requestId").is_some_and(request_id) {
        return None;
    }
    let word = action.and_then(Value::as_str);
    if word == Some("approve") {
        let code = object.get("code").and_then(Value::as_str);
        return (keys == "action,code,requestId" && code.is_some_and(|code| code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit())))
            .then_some(Command::Other);
    }
    (matches!(word, Some("deny" | "revoke")) && keys == "action,requestId").then_some(Command::Other)
}

/// An accepted command with its arguments, for a running service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OwnerCommand {
    Enable,
    Disable,
    OpenPairing,
    LogoutAll,
    Approve { request_id: String, code: String },
    Deny(String),
    Revoke(String),
    /// Accepted by the parser but no command by strict equality (an array
    /// action that prints as a name): answered with the state.
    None,
}

/// `parseWebRemoteOwnerCommand`, then the runtime's `switch (action)`.
pub fn owner_command(input: &Value) -> Option<OwnerCommand> {
    parse_command(input)?;
    let field = |key: &str| input.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
    Some(match input.get("action").and_then(Value::as_str) {
        Some("enable") => OwnerCommand::Enable,
        Some("disable") => OwnerCommand::Disable,
        Some("open-pairing") => OwnerCommand::OpenPairing,
        Some("logout-all") => OwnerCommand::LogoutAll,
        Some("approve") => OwnerCommand::Approve { request_id: field("requestId"), code: field("code") },
        Some("deny") => OwnerCommand::Deny(field("requestId")),
        Some("revoke") => OwnerCommand::Revoke(field("requestId")),
        _ => OwnerCommand::None,
    })
}

/// The errors the owner's screen knows; anything else reads as unavailable.
fn owner_error(code: &str) -> (u16, String) {
    let known = ["web_remote_unavailable", "web_remote_account_required", "web_remote_rate_limited", "web_remote_pairing_expired", "web_remote_offline"];
    let code = if known.contains(&code) { code } else { "web_remote_unavailable" };
    let status = if code == "web_remote_rate_limited" { 429 } else { 409 };
    (status, format!(r#"{{"ok":false,"error":"{code}"}}"#))
}

/// The service's state with `available`, in the "off" state's key order.
fn service_state(available: bool, state: &Value) -> String {
    let field = |key: &str, fallback: &str| state.get(key).map(Value::to_string).unwrap_or_else(|| fallback.into());
    format!(
        r#"{{"available":{available},"enabled":{},"relay":{},"pending":{},"matching":{},"browsers":{}}}"#,
        field("enabled", "false"),
        field("relay", r#""off""#),
        field("pending", "[]"),
        field("matching", "[]"),
        field("browsers", "[]"),
    )
}

/// Escapes that JavaScript's `JSON.parse` accepts and `serde_json` refuses: a
/// lone UTF-16 surrogate. No accepted command can contain one, but a repeated
/// key keeps only its last value in both parsers, so an earlier occurrence
/// must not decide the answer. Written as U+FFFD, which matches nothing.
fn without_lone_surrogates(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") && !text.contains("\\U") {
        return text.into();
    }
    let bytes = text.as_bytes();
    let unit = |at: usize| -> Option<u16> {
        let hex = bytes.get(at + 2..at + 6)?;
        if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let (mut index, mut copied) = (0, 0);
    while index < bytes.len() {
        if bytes[index] != b'\\' {
            index += 1;
            continue;
        }
        match unit(index) {
            Some(first @ 0xd800..=0xdbff) if matches!(unit(index + 6), Some(0xdc00..=0xdfff)) => {
                let _ = first;
                index += 12;
            }
            Some(0xd800..=0xdfff) => {
                out.push_str(&text[copied..index]);
                out.push_str("\\ufffd");
                index += 6;
                copied = index;
            }
            Some(_) => index += 6,
            None => index += 2,
        }
    }
    out.push_str(&text[copied..]);
    out.into()
}

/// `boundedJson` then `JSON.parse`, or nothing for any of Node's refusals.
fn bounded_json(content_type: Option<&str>, body: Option<&[u8]>) -> Option<Value> {
    if !content_type?.starts_with("application/json") {
        return None;
    }
    let body = body?;
    if body.len() > NODE_BODY_LIMIT {
        return None;
    }
    let text = String::from_utf8_lossy(body);
    serde_json::from_str(&without_lone_surrogates(&text)).ok()
}

/// `isWebRemoteOwnerOriginAllowed`.
pub fn origin_allowed(origin: Option<&str>, url_origin: &str, sec_fetch_site: Option<&str>) -> bool {
    origin == Some(url_origin) && sec_fetch_site.is_none_or(|site| site.is_empty() || site == "same-origin")
}

fn off(available: bool) -> String {
    format!(r#"{{"available":{available},"enabled":false,"relay":"off","pending":[],"matching":[],"browsers":[]}}"#)
}

/// What the route answers.
pub struct Answer {
    pub status: u16,
    pub body: String,
}

/// One request as Node's route sees it.
pub struct Req<'a> {
    pub method: &'a Method,
    /// The request's `Origin`, and the origin of its own URL.
    pub origin: Option<&'a str>,
    pub url_origin: &'a str,
    pub sec_fetch_site: Option<&'a str>,
    pub content_type: Option<&'a str>,
    /// `None` when the request carries no body stream at all.
    pub body: Option<&'a [u8]>,
}

pub struct WebRemote {
    config: Config,
    host: Arc<dyn Host>,
    service: Option<Arc<dyn WebRemoteService>>,
}

impl WebRemote {
    pub fn new(config: Config, host: Arc<dyn Host>) -> Self {
        Self { config, host, service: None }
    }

    /// The route with a running Web remote behind it.
    pub fn with_service(mut self, service: Arc<dyn WebRemoteService>) -> Self {
        self.service = Some(service);
        self
    }

    /// `available(session)` of the runtime.
    fn available(&self, session: &AdmittedSession) -> bool {
        self.host.phone_enabled()
            && self.config.profile.is_some()
            && session.source == SessionSource::SupabaseAccount
            && self.host.session_present(session)
            && self.config.account_service
    }

    /// `create(session, request)` up to where this build ends: the private
    /// directory Node makes before it reads the relay configuration.
    fn create(&self) -> Result<(), ()> {
        let root = self.config.profile.as_ref().ok_or(())?.join("web-remote");
        private_directory(&root).map_err(|_| ())
    }

    pub fn answer(&self, session: &AdmittedSession, request: &Req<'_>) -> Answer {
        let json = |status: u16, body: String| Answer { status, body };
        if *request.method == Method::GET {
            let available = self.available(session);
            let state = match &self.service {
                Some(service) => service_state(available, &service.state()),
                None => off(available),
            };
            return json(200, format!(r#"{{"ok":true,"state":{state}}}"#));
        }
        if !origin_allowed(request.origin, request.url_origin, request.sec_fetch_site) {
            return json(403, INVALID.into());
        }
        let parsed = bounded_json(request.content_type, request.body);
        let Some(command) = parsed.as_ref().and_then(parse_command) else {
            return json(400, INVALID.into());
        };
        if !self.host.phone_enabled() {
            return json(409, UNAVAILABLE.into());
        }
        if !self.available(session) {
            return json(409, ACCOUNT_REQUIRED.into());
        }
        let Some(service) = self.service.as_ref() else {
            return match command {
                Command::Enable if !self.host.owner_verified(session) => json(409, UNAVAILABLE.into()),
                // No relay service in this build: the directory, then unavailable.
                Command::Enable => match self.create() {
                    Ok(()) | Err(()) => json(409, UNAVAILABLE.into()),
                },
                Command::Other => json(200, format!(r#"{{"ok":true,"state":{}}}"#, off(true))),
            };
        };
        let ok = |state: &Value| json(200, format!(r#"{{"ok":true,"state":{}}}"#, service_state(true, state)));
        let failed = |code: &str| {
            let (status, body) = owner_error(code);
            json(status, body)
        };
        match parsed.as_ref().and_then(owner_command).unwrap_or(OwnerCommand::None) {
            OwnerCommand::Enable => {
                if !self.host.owner_verified(session) || self.create().is_err() {
                    return json(409, UNAVAILABLE.into());
                }
                match service.enable() {
                    Ok(state) => ok(&state),
                    Err(code) => failed(&code),
                }
            }
            OwnerCommand::OpenPairing => match service.open_pairing() {
                Ok(invitation) => json(200, format!(r#"{{"ok":true,"state":{},"invitation":{invitation}}}"#, service_state(true, &service.state()))),
                Err(code) => failed(&code),
            },
            OwnerCommand::Approve { request_id, code } => match service.approve(&request_id, &code) {
                Ok(()) => ok(&service.state()),
                Err(code) => failed(&code),
            },
            other => {
                match other {
                    OwnerCommand::Disable => service.disable(),
                    OwnerCommand::LogoutAll => service.sign_out_all_browsers(),
                    OwnerCommand::Deny(id) => service.deny(&id),
                    OwnerCommand::Revoke(id) => service.revoke(&id),
                    _ => {}
                }
                ok(&service.state())
            }
        }
    }
}

/// `ensureCodevalancheDesktopPrivateDirectory`: created owner-only, a link refused.
fn private_directory(directory: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(directory)?;
    if std::fs::symlink_metadata(directory)?.file_type().is_symlink() {
        return Err(std::io::Error::other("private_directory_indirection"));
    }
    codevalanche_claude_permission_bridge::harden_private_directory(directory)
}

struct Route {
    inner: WebRemote,
}

fn single<'a>(request: &'a ExtensionRequest<'_>, name: &str) -> Option<String> {
    let mut values = request.headers.get_all(name).iter();
    let first = values.next()?;
    let mut joined = String::from_utf8_lossy(first.as_bytes()).into_owned();
    for next in values {
        joined.push_str(", ");
        joined.push_str(&String::from_utf8_lossy(next.as_bytes()));
    }
    Some(joined)
}

impl ExtensionHandler for Route {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read"), ("POST", "desktop.settings_write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { BODY_CEILING } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        // Over this ingress Node would see the sidecar's own origin as both.
        let host = single(request, "host").ok_or("web_remote_host")?;
        let url_origin = format!("http://{host}");
        let site = single(request, "sec-fetch-site");
        let content_type = single(request, "content-type");
        let answer = self.inner.answer(
            request.session,
            &Req {
                method: request.method,
                origin: Some(&url_origin),
                url_origin: &url_origin,
                sec_fetch_site: site.as_deref(),
                content_type: content_type.as_deref(),
                body: (*request.method == Method::POST && !request.body.is_empty()).then_some(request.body),
            },
        );
        Ok(ExtensionResponse {
            status: answer.status,
            headers: vec![
                ("content-type".into(), "application/json".into()),
                ("cache-control".into(), "no-store".into()),
                ("x-content-type-options".into(), "nosniff".into()),
            ],
            body: answer.body.into_bytes(),
        })
    }
}

/// The host of a running shell: the phone-companion gate and the account custody.
struct ShellHost {
    profile: Option<PathBuf>,
    authority: Arc<crate::fn7_auth::AccountAuthority>,
}

impl Host for ShellHost {
    fn phone_enabled(&self) -> bool {
        crate::feature_flags::is_phone_companion_enabled_for(self.profile.as_deref())
    }
    fn session_present(&self, session: &AdmittedSession) -> bool {
        let Some(custody) = self.authority.custody.as_ref() else { return false };
        let reference = session.source_version.as_deref().unwrap_or("");
        let now = crate::proxy::cookies::now_ms() as i64;
        session.source == SessionSource::SupabaseAccount
            && !reference.is_empty()
            && session.expires_at_ms > now
            && custody.web_remote_owner().as_deref() == Some(session.user_id.as_str())
            && custody.entry(reference, &session.user_id).is_some_and(|entry| entry.expires > now as f64)
    }
}

pub fn build(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let authority = crate::fn7_auth::installed()?;
    // Without the shell's custody the account's session is Node's to judge.
    authority.custody.as_ref()?;
    let config = Config::from_values(&authority.config.values);
    let host = ShellHost { profile: config.profile.clone(), authority };
    let mut inner = WebRemote::new(config, Arc::new(host));
    if let Some(service) = SERVICE.get() {
        inner = inner.with_service(Arc::clone(service));
    }
    Some(Arc::new(Route { inner }))
}

/// The public build, where the phone link is left out: no relay, no account
/// to verify, so the owner is always told the feature is off.
struct Excluded;

impl Host for Excluded {
    fn phone_enabled(&self) -> bool {
        false
    }
    fn session_present(&self, _: &AdmittedSession) -> bool {
        false
    }
}

/// The route as Node answers it with the phone link off (FN-8, L9): GET is
/// the "off" state, a command passes Node's origin and body checks and is
/// told `web_remote_unavailable`. Nothing is read from or made on disk.
pub fn build_excluded(environment: &HashMap<&str, &str>) -> Arc<dyn ExtensionHandler> {
    let values: HashMap<String, String> = environment.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    let config = Config::from_values(&values);
    Arc::new(Route { inner: WebRemote::new(config, Arc::new(Excluded)) })
}

#[cfg(test)]
#[path = "native_route_web_remote_tests.rs"]
mod tests;
