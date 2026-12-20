//! Desktop account operations. The admitted identity and session revocation
//! authority are supplied by the native ingress; public server administration
//! and database operations remain on the accounts service.
use crate::HttpReply;
use serde_json::{json, Map, Value};

#[derive(Clone)]
pub struct AccountContext {
    pub source: String,
    pub user_id: String,
    pub session_id: String,
}
#[derive(Debug)]
pub struct AccountError {
    pub status: u16,
    pub reason: String,
    pub retry_after_ms: Option<u64>,
}
impl AccountError {
    pub fn new(status: u16, reason: &str) -> Self {
        Self {
            status,
            reason: reason.into(),
            retry_after_ms: None,
        }
    }
}
pub trait AccountProvider: Send + Sync {
    fn request(&self, context: &AccountContext, body: Value) -> Result<Value, AccountError>;
    /// Uses the same native provider/session owner as logout. Never mint or
    /// resolve another identity from a renderer-supplied device identifier.
    fn end_revoked_session(
        &self,
        context: &AccountContext,
        session_id: &str,
    ) -> Result<(), AccountError>;
    fn feedback(
        &self,
        context: &AccountContext,
        category: &str,
        message: &str,
    ) -> Result<(), AccountError>;
}
pub enum AccountRoute {
    Account,
    Events,
    Feedback,
}
pub struct AccountsDomain<'a> {
    provider: &'a dyn AccountProvider,
    v2: bool,
}
impl<'a> AccountsDomain<'a> {
    pub fn new(provider: &'a dyn AccountProvider, v2: bool) -> Self {
        Self { provider, v2 }
    }
    pub fn handle(
        &self,
        route: AccountRoute,
        method: &str,
        body: Option<&str>,
        context: Option<&AccountContext>,
        now_ms: i64,
        content_type: Option<&str>,
    ) -> HttpReply {
        let mut reply = if method == "OPTIONS" {
            HttpReply::json(204, Value::Null)
        } else {
            match self.execute(route, method, body, context, now_ms, content_type) {
                Ok(body) => HttpReply::json(200, body),
                Err(error) => {
                    let mut reply =
                        HttpReply::json(error.status, json!({"ok":false,"reason":error.reason}));
                    if matches!(error.status, 429 | 503) {
                        if let Some(delay) = error.retry_after_ms {
                            reply.headers.insert(
                                "retry-after".into(),
                                delay.min(9_007_199_254_740_991).div_ceil(1000).to_string(),
                            );
                        }
                    }
                    reply
                }
            }
        };
        reply
            .headers
            .insert("cache-control".into(), "no-store".into());
        reply
            .headers
            .insert("x-content-type-options".into(), "nosniff".into());
        reply
    }
    fn execute(
        &self,
        route: AccountRoute,
        method: &str,
        body: Option<&str>,
        context: Option<&AccountContext>,
        now_ms: i64,
        content_type: Option<&str>,
    ) -> Result<Value, AccountError> {
        // The account route refuses a session that is not a Supabase account
        // before it reads anything; the two signal routes read the body first
        // and refuse inside their identity check (`supabaseDesktopAccountSignals.ts`).
        if matches!(route, AccountRoute::Account) {
            let context = account_source(context)?;
            if method == "GET" {
                return self.overview(context);
            }
        }
        if method != "POST" {
            return Err(AccountError::new(405, "method_not_allowed"));
        }
        if !content_type.is_some_and(|value| value.starts_with("application/json")) {
            return Err(AccountError::new(415, "json_required"));
        }
        let body = body.ok_or_else(|| AccountError::new(400, "body_required"))?;
        if body.len() > 24_000 {
            return Err(AccountError::new(413, "body_too_large"));
        }
        let body: Value =
            serde_json::from_str(body).map_err(|_| AccountError::new(400, "invalid_json"))?;
        let object = body.as_object().ok_or_else(invalid)?;
        match route {
            AccountRoute::Account => self.account(object, account_source(context)?),
            AccountRoute::Events => self.event(object, context, now_ms),
            AccountRoute::Feedback => self.feedback(object, context),
        }
    }
    fn overview(&self, context: &AccountContext) -> Result<Value, AccountError> {
        let data = self
            .provider
            .request(context, json!({"action":"account.overview"}))?;
        let mut user = data["user"].as_object().cloned().ok_or_else(unavailable)?;
        let status = data["policy"].get("status").ok_or_else(unavailable)?;
        user.insert("status".into(), status.clone());
        user.insert("createdAt".into(), Value::Null);
        let sessions = data["sessions"].as_array().ok_or_else(unavailable)?;
        let devices:Vec<_>=sessions.iter().map(|session|json!({"id":session["id"],"displayName":session["userAgent"].as_str().filter(|text|!text.is_empty()).unwrap_or("Unknown device"),"startedAt":session["createdAt"],"lastSeenAt":session["lastSeenAt"],"current":session["current"]})).collect();
        // `{ ok, backend, ...data, user, devices, ... }`: the spread keeps
        // data's own order, `user` is replaced where it stood.
        let mut result = Map::new();
        result.insert("ok".into(), json!(true));
        result.insert("backend".into(), json!("supabase"));
        result.extend(data.as_object().cloned().ok_or_else(unavailable)?);
        result.insert("user".into(), Value::Object(user));
        result.insert("devices".into(), json!(devices));
        result.insert("connectedApplications".into(), json!([]));
        result.insert(
            "manageUrl".into(),
            if self.v2 {
                json!("https://codevalanche.com/account/")
            } else {
                Value::Null
            },
        );
        Ok(Value::Object(result))
    }
    fn account(
        &self,
        body: &Map<String, Value>,
        context: &AccountContext,
    ) -> Result<Value, AccountError> {
        match body.get("action").and_then(Value::as_str) {
            Some("analytics_consent") => {
                only(body, &["action", "analytics", "expectedIdentity"])?;
                identity(body, context)?;
                let analytics = body
                    .get("analytics")
                    .and_then(Value::as_bool)
                    .ok_or_else(invalid)?;
                let data = self.provider.request(
                    context,
                    json!({"action":"analytics.consent","analytics":analytics}),
                )?;
                Ok(ok_merge(data))
            }
            Some("update_profile") => {
                only(body, &["action", "displayName", "bio", "expectedIdentity"])?;
                identity(body, context)?;
                if !body.contains_key("displayName") && !body.contains_key("bio") {
                    return Err(invalid());
                }
                let mut request = json!({"action":"profile.update"});
                for (key, max) in [("displayName", 80), ("bio", 500)] {
                    if let Some(value) = body.get(key) {
                        if !value
                            .as_str()
                            .is_some_and(|text| text.encode_utf16().count() <= max)
                        {
                            return Err(invalid());
                        }
                        request[key] = value.clone();
                    }
                }
                self.provider.request(context, request)
            }
            Some("revoke_device") => {
                only(body, &["action", "deviceId", "expectedIdentity"])?;
                identity(body, context)?;
                let id = identifier(body.get("deviceId"))?;
                let result = self
                    .provider
                    .request(context, json!({"action":"sessions.revoke","sessionId":id}))?;
                self.provider.end_revoked_session(context, id)?;
                Ok(result)
            }
            Some("revoke_other_sessions") => {
                only(body, &["action", "expectedIdentity"])?;
                identity(body, context)?;
                self.provider
                    .request(context, json!({"action":"sessions.revoke-others"}))
            }
            _ => Err(AccountError::new(409, "backend_not_supported")),
        }
    }
    fn feedback(
        &self,
        body: &Map<String, Value>,
        context: Option<&AccountContext>,
    ) -> Result<Value, AccountError> {
        only(
            body,
            &["description", "category", "consent", "expectedIdentity"],
        )?;
        // The fence is checked when the client names it or the v2 client always
        // does; either way the signed session must be a Supabase account.
        let context = account_source(context)?;
        if self.v2 || body.contains_key("expectedIdentity") {
            identity(body, context)?;
        }
        let category = match body.get("category").and_then(Value::as_str) {
            Some("bug") => "bug",
            Some("idea") => "idea",
            Some("general" | "other") => "general",
            _ => return Err(invalid()),
        };
        let text = body
            .get("description")
            .and_then(Value::as_str)
            .filter(|text| text.encode_utf16().count() <= 4000)
            .ok_or_else(invalid)?;
        let filtered = codevalanche_native_host::desktop_diagnostic_redaction::strict(
            &text.trim().encode_utf16().collect::<Vec<_>>(),
        );
        let filtered =
            String::from_utf16_lossy(&filtered.into_iter().take(4000).collect::<Vec<_>>());
        let message:String=filtered.chars().filter(|ch|!matches!(*ch,'\u{0000}'..='\u{0008}'|'\u{000b}'..='\u{000c}'|'\u{000e}'..='\u{001f}'|'\u{007f}'..='\u{009f}')).collect();
        let message = message.trim();
        if body.get("consent") != Some(&json!(true)) || message.is_empty() {
            return Err(invalid());
        }
        self.provider.feedback(context, category, message)?;
        Ok(json!({"ok":true,"backend":"supabase","delivery":"confirmed","id":null}))
    }
    fn event(
        &self,
        body: &Map<String, Value>,
        context: Option<&AccountContext>,
        now_ms: i64,
    ) -> Result<Value, AccountError> {
        let context = account_source(context)?;
        identity(body, context)?;
        only(body, &["event", "consentGeneration", "expectedIdentity"])?;
        let generation = body
            .get("consentGeneration")
            .and_then(Value::as_f64)
            .filter(|value| {
                value.is_finite()
                    && value.fract() == 0.0
                    && *value >= 1.0
                    && *value <= 9_007_199_254_740_991.0
            })
            .ok_or_else(invalid)? as u64;
        let event = body
            .get("event")
            .and_then(Value::as_object)
            .ok_or_else(invalid)?;
        only(
            event,
            &[
                "eventId",
                "installationId",
                "eventName",
                "occurredAt",
                "appVersion",
            ],
        )?;
        let version = event
            .get("appVersion")
            .and_then(Value::as_str)
            .filter(|value| {
                value.len() <= 64
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b".+_-".contains(&byte))
            })
            .ok_or_else(invalid)?;
        let occurred = event
            .get("occurredAt")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let timestamp = iso_ms(occurred).ok_or_else(invalid)?;
        if event.get("eventName") != Some(&json!("app_opened"))
            || timestamp > now_ms.saturating_add(300_000)
            || now_ms.saturating_sub(timestamp) > 86_400_000
        {
            return Err(invalid());
        }
        let platform = if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(target_os = "linux") {
            "linux"
        } else {
            return Err(unavailable());
        };
        let data=self.provider.request(context,json!({"action":"event.submit","consentGeneration":generation,"event":{"eventId":identifier(event.get("eventId"))?,"installationId":identifier(event.get("installationId"))?,"eventName":"app_opened","appVersion":version,"occurredAt":occurred,"platform":platform,"source":"client"}}))?;
        Ok(ok_merge(data))
    }
}
fn account_source(context: Option<&AccountContext>) -> Result<&AccountContext, AccountError> {
    context
        .filter(|context| context.source == "supabase-account")
        .ok_or_else(|| AccountError::new(401, "sign_in_required"))
}
fn invalid() -> AccountError {
    AccountError::new(400, "invalid_fields")
}
fn unavailable() -> AccountError {
    AccountError::new(503, "account_service_unavailable")
}
fn only(body: &Map<String, Value>, keys: &[&str]) -> Result<(), AccountError> {
    if body.keys().any(|key| !keys.contains(&key.as_str())) {
        Err(invalid())
    } else {
        Ok(())
    }
}
fn identifier(value: Option<&Value>) -> Result<&str, AccountError> {
    let invalid = || AccountError::new(400, "invalid_identifier");
    let text = value.and_then(Value::as_str).ok_or_else(invalid)?;
    let bytes = text.as_bytes();
    if bytes.len() != 36
        || [8, 13, 18, 23].iter().any(|index| bytes[*index] != b'-')
        || bytes
            .iter()
            .enumerate()
            .any(|(index, byte)| ![8, 13, 18, 23].contains(&index) && !byte.is_ascii_hexdigit())
        || !(b'1'..=b'8').contains(&bytes[14])
        || !b"89aAbB".contains(&bytes[19])
    {
        Err(invalid())
    } else {
        Ok(text)
    }
}
fn identity(body: &Map<String, Value>, context: &AccountContext) -> Result<(), AccountError> {
    let expected = body
        .get("expectedIdentity")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    only(expected, &["userId", "sessionId"])?;
    if identifier(expected.get("userId"))? != context.user_id
        || identifier(expected.get("sessionId"))? != context.session_id
    {
        Err(AccountError::new(409, "account_context_changed"))
    } else {
        Ok(())
    }
}
fn ok_merge(data: Value) -> Value {
    let mut object = Map::from_iter([("ok".into(), json!(true))]);
    if let Some(data) = data.as_object() {
        object.extend(data.clone());
    }
    Value::Object(object)
}

fn digits(bytes: &[u8], from: usize, count: usize) -> Option<i64> {
    let part = bytes.get(from..from + count)?;
    part.iter().try_fold(0i64, |value, byte| {
        byte.is_ascii_digit().then(|| value * 10 + i64::from(byte - b'0'))
    })
}
/// `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/`:
/// the one date shape whose `Date.parse` is the ECMAScript format and so can be
/// answered here. Any other spelling is left to the JavaScript engine's own
/// legacy parser.
pub fn iso_shape(text: &str) -> bool {
    iso_fields(text).is_some()
}
struct Iso {
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    millis: i64,
    fraction_zero: bool,
    zone_sign: i64,
    zone_hour: i64,
    zone_minute: i64,
}
fn iso_fields(text: &str) -> Option<Iso> {
    let bytes = text.as_bytes();
    let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
    if separators.iter().any(|(at, byte)| bytes.get(*at) != Some(byte)) {
        return None;
    }
    let (year, month, day) = (digits(bytes, 0, 4)?, digits(bytes, 5, 2)?, digits(bytes, 8, 2)?);
    let (hour, minute, second) = (digits(bytes, 11, 2)?, digits(bytes, 14, 2)?, digits(bytes, 17, 2)?);
    let mut at = 19;
    let (mut millis, mut fraction_zero) = (0, true);
    if bytes.get(at) == Some(&b'.') {
        let start = at + 1;
        let end = bytes[start..].iter().position(|byte| !byte.is_ascii_digit()).map_or(bytes.len(), |n| start + n);
        if end == start || end - start > 9 {
            return None;
        }
        let fraction = &bytes[start..end];
        fraction_zero = fraction.iter().all(|byte| *byte == b'0');
        millis = (0..3).fold(0, |value, index| value * 10 + fraction.get(index).map_or(0, |byte| i64::from(byte - b'0')));
        at = end;
    }
    let (zone_sign, zone_hour, zone_minute) = match bytes.get(at)? {
        b'Z' if at + 1 == bytes.len() => (0, 0, 0),
        sign @ (b'+' | b'-') if at + 6 == bytes.len() && bytes[at + 3] == b':' => {
            (if *sign == b'+' { 1 } else { -1 }, digits(bytes, at + 1, 2)?, digits(bytes, at + 4, 2)?)
        }
        _ => return None,
    };
    Some(Iso { year, month, day, hour, minute, second, millis, fraction_zero, zone_sign, zone_hour, zone_minute })
}
/// `Date.parse` of an [`iso_shape`] string (V8: the day is only held to 1-31
/// and carries into the next month, `24:00:00` is the end of the day, a zone
/// is at most 23:59), in milliseconds; `None` where it answers `NaN`.
pub fn iso_ms(text: &str) -> Option<i64> {
    let iso = iso_fields(text)?;
    if !(1..=12).contains(&iso.month) || !(1..=31).contains(&iso.day) || iso.hour > 24 || iso.minute > 59 || iso.second > 59 {
        return None;
    }
    if iso.hour == 24 && (iso.minute != 0 || iso.second != 0 || !iso.fraction_zero) {
        return None;
    }
    if iso.zone_hour > 23 || iso.zone_minute > 59 {
        return None;
    }
    // Days from 1970-01-01 (proleptic Gregorian), the day carrying over.
    let y = iso.year - i64::from(iso.month <= 2);
    let era = y.div_euclid(400);
    let year_of_era = y - era * 400;
    let month_index = (iso.month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468 + (iso.day - 1);
    let seconds = ((days * 24 + iso.hour) * 60 + iso.minute) * 60 + iso.second;
    Some(seconds * 1000 + iso.millis - iso.zone_sign * (iso.zone_hour * 60 + iso.zone_minute) * 60_000)
}
