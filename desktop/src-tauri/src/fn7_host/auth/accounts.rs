//! `accounts`, `accounts/events` and `accounts/feedback` for a signed-in
//! Supabase account, answered in the shell over the account token custody it
//! already holds (`custody`), where Node's `handleAccountOperation` answered
//! with the custody it asked the shell for (`custody_relay`).
//!
//! One row owns the three paths. In front of the domain
//! (`codevalanche_desktop_host_domain::accounts`) it keeps what Node's handler
//! did around it: which backend answers, the CORS headers, the origin a
//! mutation must come from, and the answer to `OPTIONS`. Behind it, the
//! provider is `requestSupabaseDesktopAccountV2` and
//! `submitSupabaseDesktopFeedback` over the custody: the entry, the call to the
//! account function with the entry's token (never leaving the custody), the v2
//! envelope, the overview projection and the `Retry-After` hint.
//!
//! Relays (Node answers, before any effect): the account service of the server
//! (v2 off: Keycloak and the insights database; only a Supabase account's
//! feedback has a native owner without v2), a method Next answers with 405, a
//! body only JavaScript's `JSON.parse` reads, and an event time in a spelling
//! only `Date.parse`'s legacy parser reads.
use super::{
    custody::{self, codes, js_trim, AccountCall, Clock, ServiceResponse, SupabaseCustody, MAX_SERVICE_RESPONSE_BYTES},
    AccountAuthority,
};
use crate::proxy::{
    cookies,
    http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
        session::AdmittedSession,
    },
};
use codevalanche_desktop_host_domain::accounts::{
    iso_ms, iso_shape, AccountContext, AccountError, AccountProvider, AccountRoute, AccountsDomain,
};
use codevalanche_desktop_route_domains::studio_app_ui_state::js_json;
use http::HeaderMap;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{collections::HashMap, sync::Arc};

pub const ACCOUNT: &str = "/api/codevalanche/accounts";
pub const EVENTS: &str = "/api/codevalanche/accounts/events";
pub const FEEDBACK: &str = "/api/codevalanche/accounts/feedback";
/// Node reads at most 24 000 bytes of a request body and answers 413 above;
/// a body this much larger relays so Node says so.
pub const MAX_BODY: usize = 32 * 1024;
const FUNCTION_PATH: &str = "/functions/v1/codevalanche-account";
const MAX_DELAY_MS: u64 = 9_007_199_254_740_991;
const SESSION_REVOKED: &str = "session_revoked";

/// The public account configuration Node's handler reads from its environment.
#[derive(Clone, Default)]
pub struct Environment {
    v2_enabled: bool,
    backend: Option<String>,
    supabase_url: Option<String>,
    publishable_key: Option<String>,
    allowed_origins: Vec<String>,
    web_auth_origin: Option<String>,
    adapter: Option<String>,
    launch_token: Option<String>,
}

impl Environment {
    pub fn from_values(values: &HashMap<String, String>) -> Self {
        let get = |key: &str| values.get(key).cloned();
        Self {
            v2_enabled: values.get("CODEVALANCHE_ACCOUNT_V2_ENABLED").map(String::as_str) == Some("1"),
            backend: get("CODEVALANCHE_ACCOUNTS_BACKEND"),
            supabase_url: get("CODEVALANCHE_SUPABASE_URL"),
            publishable_key: get("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY"),
            allowed_origins: values
                .get("CODEVALANCHE_ACCOUNTS_ALLOWED_ORIGINS")
                .map(|list| list.split(',').map(|origin| js_trim(origin).to_owned()).filter(|origin| !origin.is_empty()).collect())
                .unwrap_or_default(),
            web_auth_origin: get("CODEVALANCHE_WEB_AUTH_ORIGIN"),
            adapter: get("CODEVALANCHE_IDENTITY_ADAPTER"),
            launch_token: get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"),
        }
    }

    /// `isProductAccountV2Enabled(env) && CODEVALANCHE_ACCOUNTS_BACKEND === 'supabase'`.
    fn account_v2(&self) -> bool {
        self.v2_enabled && self.backend.as_deref() == Some("supabase")
    }

    /// `resolveSupabaseAccountPublishableKey`.
    fn v2_key(&self) -> Option<String> {
        let key = js_trim(self.publishable_key.as_deref()?);
        let shaped = key.strip_prefix("sb_publishable_").is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        });
        shaped.then(|| key.to_owned())
    }

    fn bare(base: &url::Url) -> bool {
        base.scheme() == "https"
            && base.username().is_empty()
            && base.password().is_none()
            && base.path() == "/"
            && base.query().unwrap_or("").is_empty()
            && base.fragment().unwrap_or("").is_empty()
    }

    /// `resolveSupabaseAccountOrigin`.
    fn v2_origin(&self) -> Option<url::Url> {
        let base = url::Url::parse(self.supabase_url.as_deref().unwrap_or("")).ok()?;
        (Self::bare(&base) && self.v2_key().is_some()).then(|| url::Url::parse(&base.origin().ascii_serialization()).ok())?
    }

    /// `resolveProductAccountBackend(env) === 'supabase'`.
    fn backend_resolved(&self) -> bool {
        self.account_v2() && self.v2_origin().is_some()
    }

    /// `resolveSupabaseFeedbackService`: the account function's origin and the key it takes.
    fn feedback_service(&self) -> Option<(url::Url, String)> {
        if self.backend.as_deref() != Some("supabase") {
            return None;
        }
        if self.v2_enabled {
            return Some((self.v2_origin()?, self.v2_key()?));
        }
        let base = url::Url::parse(self.supabase_url.as_deref().unwrap_or("")).ok()?;
        let key = js_trim(self.publishable_key.as_deref()?).to_owned();
        (Self::bare(&base) && !key.is_empty()).then(|| (url::Url::parse(&base.origin().ascii_serialization()).ok(), key))
            .and_then(|(origin, key)| origin.map(|origin| (origin, key)))
    }

    /// `isTrustedProductAccountMutationOrigin`, the whole of it inside Node's one
    /// `try`: a configured web origin that is not a URL ends the check.
    fn trusted_origin(&self, origin: Option<&str>, target: &url::Url) -> bool {
        let Some(origin) = origin.filter(|origin| !origin.is_empty()) else { return false };
        if let Some(configured) = self.web_auth_origin.as_deref().filter(|value| !value.is_empty()) {
            let Ok(configured) = url::Url::parse(configured) else { return false };
            if configured.username().is_empty()
                && configured.password().is_none()
                && configured.query().unwrap_or("").is_empty()
                && configured.fragment().unwrap_or("").is_empty()
                && configured.scheme() == "https"
                && origin == configured.origin().ascii_serialization()
            {
                return true;
            }
        }
        if self.adapter.as_deref() != Some("desktop-cookie") || self.launch_token.as_deref().is_none_or(str::is_empty) {
            return false;
        }
        target.scheme() == "http"
            && matches!(target.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
            && target.username().is_empty()
            && target.password().is_none()
            && origin == target.origin().ascii_serialization()
    }

    /// `cors`: the headers an allowed origin gets.
    fn cors(&self, origin: Option<&str>, native_account: bool, target: &url::Url) -> Vec<(String, String)> {
        let Some(value) = origin.filter(|origin| !origin.is_empty()) else { return vec![] };
        let allowed = self.allowed_origins.iter().any(|known| known == value)
            || self.web_auth_origin.as_deref() == Some(value)
            || (native_account && self.trusted_origin(Some(value), target));
        if !allowed {
            return vec![];
        }
        vec![
            ("access-control-allow-origin".into(), value.to_owned()),
            ("access-control-allow-methods".into(), "GET, POST, OPTIONS".into()),
            ("access-control-allow-headers".into(), "Content-Type, Authorization".into()),
            ("vary".into(), "Origin".into()),
        ]
    }
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn failure(code: &str, status: u16, retry_after_ms: Option<u64>) -> AccountError {
    AccountError { status, reason: code.into(), retry_after_ms }
}
fn revoked() -> AccountError {
    failure(SESSION_REVOKED, 401, None)
}
fn unavailable(retry_after_ms: Option<u64>) -> AccountError {
    failure("account_service_unavailable", 503, retry_after_ms)
}
fn invalid_response(retry_after_ms: Option<u64>) -> AccountError {
    failure("account_response_invalid", 503, retry_after_ms)
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let year_of_era = y - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn year_of(ms: f64) -> i64 {
    let days = (ms / 86_400_000.0).floor() as i64;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    year_of_era + era * 400 + i64::from(month <= 2)
}

/// `parseAccountRetryAfter` (accountRetryAfter.ts): an HTTP-date or a
/// non-negative integer number of seconds, in milliseconds; `None` when the
/// hint is absent or unreadable. Only a delay: it grants nothing.
pub fn retry_after_ms(value: Option<&str>, now_ms: f64) -> Option<u64> {
    let raw = value?;
    if utf16_len(raw) > 128 || !now_ms.is_finite() {
        return None;
    }
    let text = js_trim(raw);
    if text.is_empty() {
        return None;
    }
    if text.bytes().all(|byte| byte.is_ascii_digit()) {
        let seconds: f64 = text.parse().ok()?;
        return Some((seconds * 1000.0).min(MAX_DELAY_MS as f64) as u64);
    }
    let standard = Regex::new(r"^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$").unwrap();
    let obsolete = Regex::new(r"^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$").unwrap();
    let asctime = Regex::new(r"^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$").unwrap();
    let number = |part: &str| part.trim().parse::<i64>().ok();
    let month_of = |name: &str| MONTHS.iter().position(|known| *known == name).map_or(-1, |index| index as i64);
    // (day, month, year, hour, minute, second)
    let (day, month, year, hour, minute, second) = if let Some(found) = standard.captures(text) {
        (number(&found[1])?, month_of(&found[2]), number(&found[3])?, number(&found[4])?, number(&found[5])?, number(&found[6])?)
    } else if let Some(found) = obsolete.captures(text) {
        // A two digit year is the nearest one that is not over 50 years ahead.
        let current = year_of(now_ms);
        let mut year = current.div_euclid(100) * 100 + number(&found[3])?;
        if year > current + 50 {
            year -= 100;
        }
        (number(&found[1])?, month_of(&found[2]), year, number(&found[4])?, number(&found[5])?, number(&found[6])?)
    } else if let Some(found) = asctime.captures(text) {
        (number(&found[2])?, month_of(&found[1]), number(&found[6])?, number(&found[3])?, number(&found[4])?, number(&found[5])?)
    } else {
        return None;
    };
    if month < 0 || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    // `setUTCFullYear(year, month, day)` must read back the same date.
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let longest = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month as usize];
    if day > longest {
        return None;
    }
    let seconds = ((days_from_civil(year, month + 1, day) * 24 + hour) * 60 + minute) * 60 + second.min(59);
    let at = seconds as f64 * 1000.0 + if second == 60 { 1000.0 } else { 0.0 };
    Some((at - now_ms).max(0.0).min(MAX_DELAY_MS as f64) as u64)
}

enum Rejected {
    Invalid,
    SubjectMismatch,
    SessionRevoked,
}
type Projected<T> = Result<T, Rejected>;

fn record(value: Option<&Value>) -> Projected<&Map<String, Value>> {
    value.and_then(Value::as_object).ok_or(Rejected::Invalid)
}
fn text(value: Option<&Value>, limit: usize) -> Projected<Value> {
    match value.and_then(Value::as_str) {
        Some(text) if utf16_len(text) <= limit => Ok(json!(text)),
        _ => Err(Rejected::Invalid),
    }
}
fn nullable_text(value: Option<&Value>, limit: usize) -> Projected<Value> {
    if value == Some(&Value::Null) { Ok(Value::Null) } else { text(value, limit) }
}
fn boolean(value: Option<&Value>) -> Projected<Value> {
    value.and_then(Value::as_bool).map(|flag| json!(flag)).ok_or(Rejected::Invalid)
}
fn integer(value: Option<&Value>, positive: bool) -> Projected<Value> {
    let number = value.and_then(Value::as_f64).ok_or(Rejected::Invalid)?;
    if number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 && number >= if positive { 1.0 } else { 0.0 } {
        Ok(json!(number as i64))
    } else {
        Err(Rejected::Invalid)
    }
}
fn uuid_text(value: Option<&Value>) -> Projected<String> {
    let id = text(value, 36)?;
    let id = id.as_str().unwrap_or("");
    let bytes = id.as_bytes();
    let shaped = bytes.len() == 36
        && [8, 13, 18, 23].iter().all(|at| bytes[*at] == b'-')
        && bytes.iter().enumerate().all(|(at, byte)| [8, 13, 18, 23].contains(&at) || byte.is_ascii_hexdigit())
        && (b'1'..=b'8').contains(&bytes[14])
        && b"89abAB".contains(&bytes[19]);
    if shaped { Ok(id.to_owned()) } else { Err(Rejected::Invalid) }
}
fn date(value: Option<&Value>) -> Projected<Value> {
    match value.and_then(Value::as_str) {
        Some(text) if utf16_len(text) <= 512 && iso_shape(text) && iso_ms(text).is_some() => Ok(json!(text)),
        _ => Err(Rejected::Invalid),
    }
}
fn nullable_date(value: Option<&Value>) -> Projected<Value> {
    if value == Some(&Value::Null) { Ok(Value::Null) } else { date(value) }
}
fn rows(value: Option<&Value>) -> Projected<&Vec<Value>> {
    value.and_then(Value::as_array).filter(|rows| rows.len() <= 256).ok_or(Rejected::Invalid)
}

/// `projectProductAccountOverview`: the public fields of the overview, each
/// validated, in the order Node builds them.
fn project_overview(value: &Value, user_id: &str, session_id: &str) -> Projected<Value> {
    let data = record(Some(value))?;
    let user = record(data.get("user"))?;
    let principal = record(data.get("principal"))?;
    let policy = record(data.get("policy"))?;
    let limits = record(policy.get("limits"))?;
    let id = uuid_text(user.get("id"))?;
    let principal_user = uuid_text(principal.get("userId"))?;
    let principal_session = uuid_text(principal.get("sessionId"))?;
    if id != user_id || principal_user != user_id {
        return Err(Rejected::SubjectMismatch);
    }
    if principal_session != session_id {
        return Err(Rejected::SessionRevoked);
    }
    let aal = principal.get("aal").and_then(Value::as_str).filter(|aal| matches!(*aal, "aal1" | "aal2")).ok_or(Rejected::Invalid)?;
    let status = policy
        .get("status")
        .and_then(Value::as_str)
        .filter(|status| matches!(*status, "active" | "suspended" | "deletion_pending" | "deleted"))
        .ok_or(Rejected::Invalid)?;
    let deletion = match data.get("deletion") {
        Some(Value::Null) => None,
        other => {
            let deletion = record(other)?;
            if deletion.get("status") != Some(&json!("pending")) {
                return Err(Rejected::Invalid);
            }
            Some(deletion)
        }
    };
    let methods = rows(data.get("signInMethods"))?
        .iter()
        .map(|item| {
            let row = record(Some(item))?;
            Ok(json!({"id": text(row.get("id"), 512)?, "provider": text(row.get("provider"), 512)?, "createdAt": nullable_date(row.get("createdAt"))?}))
        })
        .collect::<Projected<Vec<_>>>()?;
    let sessions = rows(data.get("sessions"))?
        .iter()
        .map(|item| {
            let row = record(Some(item))?;
            Ok(json!({"id": uuid_text(row.get("id"))?, "createdAt": nullable_date(row.get("createdAt"))?, "lastSeenAt": nullable_date(row.get("lastSeenAt"))?, "userAgent": nullable_text(row.get("userAgent"), 1024)?, "current": boolean(row.get("current"))?}))
        })
        .collect::<Projected<Vec<_>>>()?;
    let deletion = match deletion {
        Some(deletion) => json!({"scheduledFor": date(deletion.get("scheduledFor"))?, "status": "pending"}),
        None => Value::Null,
    };
    Ok(json!({
        "user": {"id": id, "email": nullable_text(user.get("email"), 320)?, "displayName": text(user.get("displayName"), 80)?, "bio": text(user.get("bio"), 500)?, "emailVerified": boolean(user.get("emailVerified"))?},
        "principal": {"userId": principal_user, "sessionId": principal_session, "clientId": nullable_text(principal.get("clientId"), 512)?, "aal": aal, "mfaVerifiedAt": nullable_date(principal.get("mfaVerifiedAt"))?, "emailVerified": boolean(principal.get("emailVerified"))?},
        "policy": {"status": status, "suspendedUntil": nullable_date(policy.get("suspendedUntil"))?, "policyVersion": integer(policy.get("policyVersion"), true)?,
            "limits": {"enabled": boolean(limits.get("enabled"))?, "maxHosts": integer(limits.get("maxHosts"), false)?, "maxControllers": integer(limits.get("maxControllers"), false)?, "maxConcurrentRuns": integer(limits.get("maxConcurrentRuns"), false)?}},
        "signInMethods": methods,
        "sessions": sessions,
        "deletion": deletion,
        "analyticsConsent": boolean(data.get("analyticsConsent"))?,
        "consentGeneration": match data.get("consentGeneration") { None => Value::Null, other => integer(other, true)? },
    }))
}

/// `boundedAccountResponse`: a JSON object of at most 512 KiB.
fn bounded_object(response: &ServiceResponse) -> Option<Map<String, Value>> {
    if response.body.len() > MAX_SERVICE_RESPONSE_BYTES {
        return None;
    }
    match serde_json::from_str::<Value>(&String::from_utf8_lossy(&response.body)).ok()? {
        Value::Object(object) => Some(object),
        _ => None,
    }
}

/// The provider for one request: `requestSupabaseDesktopAccountV2` and
/// `submitSupabaseDesktopFeedback`, with the credential held by the custody.
struct CustodyAccounts<'a> {
    custody: &'a SupabaseCustody,
    environment: &'a Environment,
    clock: &'a Clock,
    /// The cookie's `sourceVersion`: the custody reference of the session.
    reference: String,
}

enum Sent {
    Answered(ServiceResponse, bool),
    Failed(AccountError),
}

impl CustodyAccounts<'_> {
    fn send(&self, subject: &str, generation: u64, url: &str, apikey: &str, body: &[u8]) -> Sent {
        let call = AccountCall { method: "POST", url, apikey, content_type: Some("application/json"), body };
        match self.custody.authorized_fetch(&self.reference, subject, generation, &call) {
            Ok(reply) if (300..400).contains(&reply.response.status) => Sent::Failed(unavailable(None)),
            Ok(reply) => Sent::Answered(reply.response, reply.current),
            Err(codes::RELAY_SESSION_GONE) => Sent::Failed(revoked()),
            Err(_) => Sent::Failed(unavailable(None)),
        }
    }

    fn hint(&self, response: &ServiceResponse) -> Option<u64> {
        if matches!(response.status, 429 | 503) { retry_after_ms(response.retry_after.as_deref(), (self.clock)()) } else { None }
    }
}

impl AccountProvider for CustodyAccounts<'_> {
    fn request(&self, context: &AccountContext, mut body: Value) -> Result<Value, AccountError> {
        if context.source != "supabase-account" || !self.environment.backend_resolved() {
            return Err(failure("backend_not_supported", 409, None));
        }
        let action = body["action"].as_str().unwrap_or("").to_owned();
        let held = self.custody.entry(&self.reference, &context.user_id).ok_or_else(revoked)?;
        let session_id = held
            .user
            .as_ref()
            .and_then(|user| user.get("session_id"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(revoked)?
            .to_owned();
        if !context.session_id.is_empty() && context.session_id != session_id {
            return Err(revoked());
        }
        let origin = self.environment.v2_origin().ok_or_else(|| failure("backend_not_supported", 409, None))?;
        let url = origin.join(FUNCTION_PATH).map_err(|_| unavailable(None))?;
        let apikey = self.environment.v2_key().ok_or_else(|| failure("backend_not_supported", 409, None))?;
        let request_id = uuid::Uuid::new_v4().to_string();
        let object = body.as_object_mut().ok_or_else(|| unavailable(None))?;
        object.insert("apiVersion".into(), json!(2));
        object.insert("requestId".into(), json!(request_id));
        let bytes = serde_json::to_vec(&body).map_err(|_| unavailable(None))?;
        let (response, current) = match self.send(&context.user_id, held.generation, url.as_str(), &apikey, &bytes) {
            Sent::Answered(response, current) => (response, current),
            Sent::Failed(error) => return Err(error),
        };
        // Logout or a switch while the call was open owns the result.
        if !current {
            return Err(revoked());
        }
        let hint = self.hint(&response);
        if response.status >= 500 {
            return Err(unavailable(hint));
        }
        let reply = bounded_object(&response).ok_or_else(|| invalid_response(hint))?;
        if !current {
            return Err(revoked());
        }
        let well_formed = reply.get("apiVersion").and_then(Value::as_f64) == Some(2.0)
            && reply.get("requestId") == Some(&json!(request_id))
            && reply.get("ok").is_some_and(Value::is_boolean);
        if !well_formed {
            return Err(invalid_response(hint));
        }
        let accepted = reply.get("ok") == Some(&json!(true));
        if !(200..300).contains(&response.status) || !accepted {
            let code = reply
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_str)
                .filter(|code| {
                    matches!(*code, "sign_in_required" | "session_revoked" | "account_suspended" | "account_deletion_pending" | "recovery_restricted" | "account_forbidden" | "invalid_fields" | "rate_limited")
                })
                .unwrap_or("account_service_unavailable");
            if response.status == 401 && matches!(code, "session_revoked" | "sign_in_required") {
                self.custody.forget(&self.reference);
            }
            let status = if matches!(response.status, 400 | 401 | 403 | 429) { response.status } else { 503 };
            return Err(failure(code, status, hint));
        }
        let data = reply.get("data");
        match action.as_str() {
            "account.overview" => match project_overview(data.unwrap_or(&Value::Null), &context.user_id, &session_id) {
                Ok(overview) => Ok(overview),
                Err(Rejected::SubjectMismatch | Rejected::SessionRevoked) => {
                    self.custody.forget(&self.reference);
                    Err(revoked())
                }
                Err(Rejected::Invalid) => Err(invalid_response(None)),
            },
            "analytics.consent" => {
                let data = data.and_then(Value::as_object).ok_or_else(|| invalid_response(None))?;
                let consent = data.get("analyticsConsent").and_then(Value::as_bool).ok_or_else(|| invalid_response(None))?;
                let generation = integer(data.get("consentGeneration"), true).map_err(|_| invalid_response(None))?;
                Ok(json!({"analyticsConsent": consent, "consentGeneration": generation}))
            }
            "event.submit" => {
                let accepted = data.and_then(Value::as_object).and_then(|data| data.get("accepted")).and_then(Value::as_bool);
                Ok(json!({"accepted": accepted.ok_or_else(|| invalid_response(None))?}))
            }
            _ => {
                if data.and_then(Value::as_object).and_then(|data| data.get("ok")) != Some(&json!(true)) {
                    return Err(invalid_response(None));
                }
                Ok(json!({"ok": true}))
            }
        }
    }

    /// `endRevokedSupabaseDesktopSessionAtProvider`: this desktop's own session,
    /// revoked at the service, is also ended at the provider.
    fn end_revoked_session(&self, context: &AccountContext, session_id: &str) -> Result<(), AccountError> {
        self.custody.end_revoked(Some(&self.reference), &context.user_id, session_id);
        Ok(())
    }

    fn feedback(&self, context: &AccountContext, category: &str, message: &str) -> Result<(), AccountError> {
        let not_supported = || failure("backend_not_supported", 409, None);
        let (origin, apikey) = self.environment.feedback_service().ok_or_else(not_supported)?;
        if context.source != "supabase-account" {
            return Err(not_supported());
        }
        let held = self.custody.entry(&self.reference, &context.user_id).ok_or_else(revoked)?;
        let held_session = held.user.as_ref().and_then(|user| user.get("session_id")).and_then(Value::as_str).filter(|id| !id.is_empty());
        if !context.session_id.is_empty() && held_session.is_some_and(|id| id != context.session_id) {
            return Err(revoked());
        }
        let url = origin.join(FUNCTION_PATH).map_err(|_| unavailable(None))?;
        let bytes = serde_json::to_vec(&json!({"action": "feedback", "category": category, "message": message})).map_err(|_| unavailable(None))?;
        let response = match self.send(&context.user_id, held.generation, url.as_str(), &apikey, &bytes) {
            Sent::Answered(response, _) => response,
            Sent::Failed(error) => return Err(error),
        };
        let hint = self.hint(&response);
        if !(200..300).contains(&response.status) {
            return Err(match response.status {
                429 => failure("rate_limited", 429, hint),
                401 => failure("sign_in_required", 401, None),
                403 => failure("account_forbidden", 403, None),
                400 | 413 | 415 => failure("invalid_fields", 400, None),
                _ => unavailable(hint),
            });
        }
        let reply = bounded_object(&response).ok_or_else(|| invalid_response(None))?;
        let enveloped = reply.contains_key("apiVersion");
        let confirmed = reply.get("ok") == Some(&json!(true))
            && (!enveloped
                || (reply.get("apiVersion").and_then(Value::as_f64) == Some(2.0)
                    && reply.get("data").and_then(|data| data.get("ok")) == Some(&json!(true))));
        if confirmed { Ok(()) } else { Err(invalid_response(None)) }
    }
}

/// Reads a claim the way the cookie's own verification handed it over.
pub type ClaimsOf = Arc<dyn Fn(&AdmittedSession) -> Option<Map<String, Value>> + Send + Sync>;

pub struct Accounts {
    custody: Arc<SupabaseCustody>,
    environment: Environment,
    claims: ClaimsOf,
    clock: Clock,
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, &'static str> {
    let mut values = headers.get_all(name).iter();
    match (values.next(), values.next()) {
        (None, _) => Ok(None),
        (Some(value), None) => value.to_str().map(Some).map_err(|_| "fn7_accounts_header_encoding"),
        _ => Err("fn7_accounts_header_values"),
    }
}

fn json_reply(status: u16, body: &Value, extra: &[(String, String)]) -> ExtensionResponse {
    let mut headers = vec![
        ("content-type".to_owned(), "application/json".to_owned()),
        ("cache-control".to_owned(), "no-store".to_owned()),
        ("x-content-type-options".to_owned(), "nosniff".to_owned()),
    ];
    headers.extend(extra.iter().cloned());
    ExtensionResponse { status, headers, body: serde_json::to_vec(body).expect("JSON answer") }
}

impl Accounts {
    pub fn new(custody: Arc<SupabaseCustody>, environment: Environment, claims: ClaimsOf, clock: Clock) -> Self {
        Self { custody, environment, claims, clock }
    }

    fn answer(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let route = match request.uri.path() {
            ACCOUNT => AccountRoute::Account,
            EVENTS => AccountRoute::Events,
            FEEDBACK => AccountRoute::Feedback,
            _ => return Err("fn7_accounts_path"),
        };
        let method = request.method.as_str();
        // Next answers a method a route does not export with 405.
        if !matches!(method, "GET" | "POST" | "OPTIONS") || (method == "GET" && !matches!(route, AccountRoute::Account)) {
            return Err("fn7_accounts_method");
        }
        let claims = (self.claims)(request.session).ok_or("fn7_accounts_session")?;
        let host = single(request.headers, "host")?.ok_or("fn7_accounts_host")?;
        let target = url::Url::parse(&format!("http://{host}{}", request.uri)).map_err(|_| "fn7_accounts_host")?;
        let origin = single(request.headers, "origin")?;
        let environment = &self.environment;
        let supabase_session = claims.get("source").and_then(Value::as_str) == Some("supabase-account");
        let v2 = environment.account_v2();
        let supabase_feedback = matches!(route, AccountRoute::Feedback) && !v2 && environment.feedback_service().is_some() && supabase_session;
        let supabase_account = v2 || supabase_feedback;
        let cors = environment.cors(origin, supabase_account, &target);
        if method == "OPTIONS" {
            return Ok(ExtensionResponse { status: 204, headers: cors, body: vec![] });
        }
        // The server's account service (Keycloak and the insights database).
        if !supabase_account {
            return Err("fn7_accounts_service");
        }
        let refused = |status: u16, reason: &str| json_reply(status, &json!({"ok": false, "reason": reason}), &cors);
        // The session cookie always travels with a request the shell answers.
        if method == "POST" && !environment.trusted_origin(origin, &target) {
            return Ok(refused(403, "origin_rejected"));
        }
        if origin.is_some() && cors.is_empty() {
            return Ok(refused(403, "origin_rejected"));
        }
        let content_type = single(request.headers, "content-type")?;
        let body = if method == "POST" {
            let body = std::str::from_utf8(request.body).map_err(|_| "fn7_accounts_body_encoding")?;
            // JavaScript reads some texts `serde_json` does not (a lone surrogate
            // escape, a number beyond f64): Node answers those.
            if serde_json::from_str::<Value>(body).is_err() && js_json::parse(body).is_ok() {
                return Err("fn7_accounts_body_json");
            }
            if matches!(route, AccountRoute::Events) {
                if let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(body) {
                    let time = parsed.get("event").and_then(|event| event.get("occurredAt")).and_then(Value::as_str);
                    if time.is_some_and(|time| !iso_shape(time)) {
                        return Err("fn7_accounts_event_time");
                    }
                }
            }
            Some(body)
        } else {
            None
        };
        let context = AccountContext {
            source: claims.get("source").and_then(Value::as_str).unwrap_or("").to_owned(),
            user_id: super::local_profile::account_subject(&claims).unwrap_or("").to_owned(),
            session_id: claims.get("idpSessionId").and_then(Value::as_str).unwrap_or("").to_owned(),
        };
        let provider = CustodyAccounts {
            custody: &self.custody,
            environment,
            clock: &self.clock,
            reference: claims.get("sourceVersion").and_then(Value::as_str).unwrap_or("").to_owned(),
        };
        let now_ms = (self.clock)() as i64;
        let reply = AccountsDomain::new(&provider, environment.v2_enabled).handle(route, method, body, Some(&context), now_ms, content_type);
        let mut headers: Vec<(String, String)> = reply.headers.iter().map(|(name, value)| (name.to_ascii_lowercase(), value.clone())).collect();
        headers.extend(cors);
        Ok(ExtensionResponse { status: reply.status, headers, body: reply.encoded_body() })
    }
}

impl ExtensionHandler for Accounts {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "accounts.read"), ("POST", "accounts.write"), ("OPTIONS", "accounts.options")]
    }
    fn matches(&self, path: &str) -> bool {
        matches!(path, ACCOUNT | EVENTS | FEEDBACK)
    }
    fn max_body(&self, method: &http::Method, _: &'static str) -> usize {
        if *method == http::Method::POST { MAX_BODY } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        self.answer(request)
    }
}

/// The row: only with the shell's custody (Node holds none then, and asks
/// through `custody_relay`); without it the account calls stay with Node.
pub fn build(_: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let (authority, jar) = (super::installed()?, super::installed_jar()?);
    let custody = authority.custody.clone()?;
    let environment = Environment::from_values(&authority.config.values);
    let claims_authority: Arc<AccountAuthority> = authority.clone();
    let claims: ClaimsOf = Arc::new(move |session| {
        let now_ms = cookies::now_ms();
        let (cookie, _, fenced) = jar.native_snapshot(now_ms)?;
        if fenced {
            return None;
        }
        let verified = claims_authority.store.verify(&cookie, now_ms as i64)?;
        (verified.jti == session.jti).then_some(verified.claims)
    });
    Some(Arc::new(Accounts::new(custody, environment, claims, custody::system_clock())))
}

/// The row's handler with no custody behind it, for the census: it matches the
/// same paths and declares the same methods; it answers nothing.
#[cfg(test)]
pub fn probe(values: &HashMap<String, String>) -> Accounts {
    struct Nothing;
    impl custody::AccountService for Nothing {
        fn send(&self, _: &custody::ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
            Err(())
        }
    }
    let clock = custody::system_clock();
    let custody = SupabaseCustody::new(custody::ServiceConfig::default(), Arc::new(Nothing), clock.clone(), custody::thread_spawner());
    Accounts::new(custody, Environment::from_values(values), Arc::new(|_| None), clock)
}
