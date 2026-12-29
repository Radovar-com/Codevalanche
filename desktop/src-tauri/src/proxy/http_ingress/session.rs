//! Native session admission for the jar cookie. Strictly narrower than Node's
//! verifier and LocalDev resolution: anything Node could refuse, or that needs
//! state only Node holds, is relayed so Node keeps every refusal and its audit.
//!
//! An online account (`supabase-account`) is admitted only while a confirmed
//! credential for its `sourceVersion` is held under the same subject
//! (`verifySupabaseDesktopSession`). Where that credential is held decides how:
//!
//! * The shell holds it (FN-7 custody, `fn7_auth::custody`): the cookie gets
//!   the custody's own verdict, the very function Node asks the shell for,
//!   sharing an expired confirmation's recheck on a blocking worker.
//!   Passive reads can opt into a stricter, cache-only admission.
//! * Node holds it: Node publishes its entries to the proxy's live-state
//!   register (`LiveKey::SupabaseSessions`), fencing every removal of one the
//!   shell could still admit before applying it. The shell admits such a cookie
//!   only inside the window Node itself would answer without asking the account
//!   service (`verifiedUntil`, under the access token's `expires`); at and after
//!   it the request relays, so Node runs its recheck and publishes the result.
//!   The shell then holds no token and never calls the account service.
use super::{
    gate::trim,
    live_state::{LiveKey, LiveStateRegister},
    respelled, revocation,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde::de::{Deserialize, Deserializer, Error as _, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt,
    path::{Component, PathBuf},
    time::Instant,
};

/// `CODEVALANCHE_LOCAL_TENANT_ID` (`workspaceTenantContextStore.ts`).
const LOCAL_TENANT_ID: &str = "local-dev";
/// The local-owner claims the shell and its scheduler mint
/// (`LocalDevEntitlementsProvider.ts`).
const LOCAL_OWNER_PROVIDER: &str = "codevalanche-desktop";
const LOCAL_OWNER_USER_ID: &str = "local-user";
/// Number.MAX_SAFE_INTEGER: the largest integer JSON.parse keeps exactly.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_TOKEN_LENGTH: usize = 16 * 1024;
const MAX_JTI_LENGTH: usize = 256;
/// Every sidecar variable the profile below reads.
const PROFILE_KEYS: [&str; 10] = [
    "CODEVALANCHE_SESSION_SECRET",
    "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
    "CODEVALANCHE_ENTITLEMENTS_ADAPTER",
    "CODEVALANCHE_IDENTITY_ADAPTER",
    "NODE_ENV",
    "CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH",
    "CODEVALANCHE_ALLOW_LOCAL_DEV",
    "CODEVALANCHE_SERVICE_MODE",
    "CODEVALANCHE_DESKTOP_API_BACKEND",
    "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
];

pub struct SessionConfig {
    /// `CODEVALANCHE_SESSION_SECRET` exactly as Node reads it, untrimmed.
    pub secret: Vec<u8>,
    /// Root of the durable revocation mirror, `CODEVALANCHE_DESKTOP_USER_DATA_DIR`
    /// trimmed as Node trims it.
    pub user_data_dir: Option<PathBuf>,
    /// The sidecar environment is the canonical desktop profile, so Node
    /// resolves this cookie with the desktop identity and LocalDev entitlements.
    pub profile_ok: bool,
}
impl SessionConfig {
    pub fn from_values(environment: &HashMap<&str, &str>) -> Self {
        let value = |key: &str| environment.get(key).copied();
        let secret = value("CODEVALANCHE_SESSION_SECRET").unwrap_or("");
        // Node signs with the untrimmed secret and needs 16 UTF-16 units; the
        // shell's own mint trims it. Only an ASCII secret without padding means
        // the same key and the same length to both.
        let secret_ok = secret.len() >= 16 && secret.is_ascii() && trim(secret) == secret;
        let entitlements_ok = value("CODEVALANCHE_ENTITLEMENTS_ADAPTER")
            .is_none_or(|adapter| trim(adapter).to_lowercase() == "local-dev");
        let profile_ok = secret_ok
            && !respelled(environment, &PROFILE_KEYS)
            && entitlements_ok
            && value("CODEVALANCHE_IDENTITY_ADAPTER") == Some("desktop-cookie")
            && value("NODE_ENV") == Some("production")
            && value("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH") != Some("1")
            && value("CODEVALANCHE_ALLOW_LOCAL_DEV").is_none()
            && value("CODEVALANCHE_SERVICE_MODE").unwrap_or("").is_empty()
            && matches!(
                value("CODEVALANCHE_DESKTOP_API_BACKEND"),
                None | Some("rust")
            )
            && !value("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH")
                .unwrap_or("")
                .is_empty();
        // Node joins the trimmed root itself; a relative or dotted root would
        // resolve against Next's working directory, not the shell's.
        let user_data_dir = value("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .map(|root| PathBuf::from(trim(root)))
            .filter(|root| {
                root.is_absolute()
                    && root
                        .components()
                        .all(|part| !matches!(part, Component::CurDir | Component::ParentDir))
            });
        Self {
            secret: if profile_ok {
                secret.as_bytes().to_vec()
            } else {
                Vec::new()
            },
            user_data_dir,
            profile_ok,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionSource {
    LocalDev,
    CodevalancheAccountOffline,
    /// The online account the desktop signs in with; admitted only from the
    /// confirmed entry Node publishes for the cookie's `sourceVersion`.
    SupabaseAccount,
}
impl SessionSource {
    /// The claim's `source` exactly as the cookie spells it.
    pub fn name(self) -> &'static str {
        match self {
            SessionSource::LocalDev => "local-dev",
            SessionSource::CodevalancheAccountOffline => "codevalanche-account-offline",
            SessionSource::SupabaseAccount => "supabase-account",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdmittedSession {
    pub tenant_id: String,
    pub user_id: String,
    pub provider: String,
    pub source: SessionSource,
    pub jti: String,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    /// The cookie's `sourceVersion` when it is a string: for an online account
    /// the custody reference its sign-out withdraws.
    pub source_version: Option<String>,
    /// The account's own id when it opens the local partition, whose
    /// `user_id` is the partition's owner (`fn7_auth::local_profile`).
    pub account_subject: Option<String>,
}

impl AdmittedSession {
    /// Who the account service knows this session's user as.
    pub fn account_subject(&self) -> &str {
        self.account_subject.as_deref().unwrap_or(&self.user_id)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admission {
    Admit(AdmittedSession),
    Relay(&'static str),
}

/// Node's `verifyCodevalancheSessionSync` and LocalDev `resolveSession` for the
/// jar cookie, revocation mirror included. `Admit` only where Node admits.
/// Without Node's published sessions an online account always relays.
pub fn admit(cfg: &SessionConfig, cookie: &str, now_ms: u64) -> Admission {
    admit_live(cfg, cookie, now_ms, None)
}

/// [`admit`] with the proxy's live-state register, which an online account's
/// cookie is checked against (see the module note).
pub fn admit_live(
    cfg: &SessionConfig,
    cookie: &str,
    now_ms: u64,
    live: Option<&LiveStateRegister>,
) -> Admission {
    let custody = crate::fn7_auth::installed().and_then(|authority| authority.custody.clone());
    admit_with(cfg, cookie, now_ms, live, custody.as_ref())
}

/// [`admit_live`] with the online account's custody named: the shell's when
/// it holds one (see the module note), else `None`.
pub fn admit_with(
    cfg: &SessionConfig,
    cookie: &str,
    now_ms: u64,
    live: Option<&LiveStateRegister>,
    custody: Option<&std::sync::Arc<crate::fn7_auth::custody::SupabaseCustody>>,
) -> Admission {
    let session = match checked_cookie(cfg, cookie, now_ms) {
        Ok(session) => session,
        Err(reason) => return Admission::Relay(reason),
    };
    let source_version = session.source_version.as_deref();
    // After the identity checks, as Node's entitlements step runs after its
    // identity provider: with the shell's custody the check has effects (it may
    // start a recheck), which a cookie Node refuses earlier must never cause.
    if session.source == SessionSource::SupabaseAccount {
        let verdict = match custody {
            // The shell holds the custody: `verifySupabaseDesktopSession` itself.
            Some(custody) => {
                if let Some((key, (actual, epoch, false))) = source_version.zip(
                    crate::fn7_auth::installed_jar().and_then(|jar| jar.native_snapshot(now_ms))
                ) {
                    if actual == cookie {
                        custody.bind_cookie(key, session.account_subject(), epoch.opaque_id());
                    }
                }
                custody.verify(source_version, session.account_subject())
                .map(|_| ())
                .map_err(|reason| match reason {
                    crate::fn7_auth::custody::DEFERRED => "background_deferred",
                    crate::fn7_auth::custody::codes::STATUS_UNAVAILABLE => "online_session_pending",
                    _ => "online_session_unverified",
                })
            }
            // Node holds it: only what Node published for the cookie.
            None => {
                let held = live.and_then(|register| register.read(LiveKey::SupabaseSessions, Instant::now()));
                online_session_confirmed(held.as_ref().map(|read| &read.value), source_version, session.account_subject(), now_ms)
            }
        };
        if let Err(reason) = verdict {
            return Admission::Relay(reason);
        }
    }
    Admission::Admit(session)
}

fn checked_cookie(cfg: &SessionConfig, cookie: &str, now_ms: u64) -> Result<AdmittedSession, &'static str> {
    if !cfg.profile_ok {
        return Err("profile_non_canonical");
    }
    let Some(envelope) = verified_envelope(&cfg.secret, cookie) else {
        return Err("session_non_canonical");
    };
    let Some((session, _)) = admitted_session(&envelope) else {
        return Err("session_invalid");
    };
    if session.expires_at_ms <= now_ms as i64 || !serves_tenant(&session) {
        return Err("session_invalid");
    }
    if let Err(reason) = revocation::check(
        cfg.user_data_dir.as_deref(),
        &session.user_id,
        &session.jti,
        session.issued_at_ms,
        now_ms,
    ) {
        return Err(reason);
    }
    Ok(session)
}

/// Only the local sign-out handler may consume this withdrawal target.
pub(super) fn withdrawal(cfg: &SessionConfig, cookie: &str, now: u64) -> Result<AdmittedSession, &'static str> {
    checked_cookie(cfg, cookie, now)
}

/// A local observation cannot be converted into a request principal.
#[derive(PartialEq, Eq)]
pub(crate) struct Continuity(AdmittedSession);

impl Continuity {
    pub(crate) fn owner(&self) -> (String, String) {
        (self.0.tenant_id.clone(), self.0.user_id.clone())
    }
    pub(crate) fn matches(&self, current: &AdmittedSession) -> bool { self.0 == *current }

    pub(crate) fn watch(&self, active: impl FnOnce() -> bool) {
        if self.0.source != SessionSource::SupabaseAccount { return }
        if let Some((store, key)) = crate::fn7_auth::installed()
            .and_then(|authority| authority.custody.clone())
            .zip(self.0.source_version.as_deref()) {
            store.watch(key, self.0.account_subject(), active);
        }
    }
}

pub(crate) fn observe(
    cfg: &SessionConfig, cookie: &str, now: u64, live: Option<&LiveStateRegister>, ready: bool,
) -> Option<Continuity> {
    let identity = checked_cookie(cfg, cookie, now).ok()?;
    if identity.source == SessionSource::SupabaseAccount {
        let key = identity.source_version.as_deref()?;
        let subject = identity.account_subject();
        if let Some(store) = crate::fn7_auth::installed().and_then(|a| a.custody.clone()) {
            let ok = if ready { store.ready_for_delivery(key, subject) } else { store.present(key, subject) };
            if !ok { return None }
        } else {
            let published = live?.read(LiveKey::SupabaseSessions, Instant::now())?;
            online_session_confirmed(Some(&published.value), Some(key), subject, now).ok()?;
        }
    }
    Some(Continuity(identity))
}

/// The canonical `base64url(payload).base64url(hmac)` form, its signature
/// checked in constant time, and the payload parsed strictly.
fn verified_envelope(secret: &[u8], token: &str) -> Option<Map<String, Value>> {
    let (payload, signature) = token.split_once('.')?;
    let canonical = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    };
    if token.len() > MAX_TOKEN_LENGTH
        || !canonical(payload)
        || !canonical(signature)
        || signature.len() != 43
    {
        return None;
    }
    // The strict decoder refuses non-zero trailing bits, so exactly the
    // canonical spelling Node compares as a string is accepted.
    let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).ok()?;
    mac.update(payload.as_bytes());
    mac.verify_slice(&signature).ok()?;
    match parse_strict_json(&URL_SAFE_NO_PAD.decode(payload).ok()?)? {
        Value::Object(envelope) => Some(envelope),
        _ => None,
    }
}

/// `verifySupabaseDesktopSession` on the entries Node published: `Ok` only when
/// Node holds an entry for `sourceVersion` under the cookie's subject, its
/// access token has not expired, and Node's last confirmation still covers
/// `now_ms`, so Node would answer from it without a recheck. Every other state
/// (nothing published, no entry, a recheck due) relays and Node decides.
pub fn online_session_confirmed(
    published: Option<&Value>,
    source_version: Option<&str>,
    user_id: &str,
    now_ms: u64,
) -> Result<(), &'static str> {
    // `store().get(claims.sourceVersion || '')`: no reference, no entry.
    let reference = source_version
        .filter(|reference| !reference.is_empty())
        .ok_or("online_session_unreferenced")?;
    let sessions = published
        .and_then(Value::as_object)
        .ok_or("online_sessions_unpublished")?;
    let entry = sessions
        .get(reference)
        .and_then(Value::as_object)
        .ok_or("online_session_absent")?;
    if entry.get("subject").and_then(Value::as_str) != Some(user_id) {
        return Err("online_session_subject");
    }
    let instant = |key: &str| {
        entry
            .get(key)
            .and_then(Value::as_f64)
            .filter(|instant| instant.is_finite())
    };
    let (Some(verified_until), Some(expires)) = (instant("verifiedUntil"), instant("expires"))
    else {
        return Err("online_session_absent");
    };
    let now = now_ms as f64;
    // `prune()`: the access token's own expiry is the ceiling.
    if expires <= now {
        return Err("online_session_expired");
    }
    // Past Node's confirmation Node rechecks the account service; that request
    // is Node's to answer, so the recheck and its strikes happen there.
    if verified_until <= now {
        return Err("online_session_recheck");
    }
    Ok(())
}

/// The session the envelope names and its `sourceVersion` claim when that is
/// a string.
fn admitted_session(envelope: &Map<String, Value>) -> Option<(AdmittedSession, Option<&str>)> {
    if envelope.len() != 3 {
        return None;
    }
    let jti = envelope.get("jti")?.as_str()?;
    let issued_at_ms = envelope.get("issuedAtMs")?.as_i64()?;
    let claims = envelope.get("claims")?.as_object()?;
    let text = |key: &str| claims.get(key).and_then(Value::as_str);
    let (tenant_id, user_id) = (text("tenantId")?, text("userId")?);
    let source = match text("source")? {
        "local-dev" => SessionSource::LocalDev,
        "codevalanche-account-offline" => SessionSource::CodevalancheAccountOffline,
        "supabase-account" => SessionSource::SupabaseAccount,
        _ => return None,
    };
    // An all-whitespace subject makes Node's tenant derivation throw.
    if jti.is_empty()
        || jti.len() > MAX_JTI_LENGTH
        || issued_at_ms.unsigned_abs() > MAX_SAFE_INTEGER
        || tenant_id.is_empty()
        || trim(user_id).chars().all(char::is_whitespace)
    {
        return None;
    }
    let session = AdmittedSession {
        tenant_id: tenant_id.to_owned(),
        user_id: user_id.to_owned(),
        provider: text("provider")?.to_owned(),
        source,
        jti: jti.to_owned(),
        issued_at_ms,
        expires_at_ms: parse_iso_ms(text("expiresAt")?)?,
        source_version: text("sourceVersion").map(str::to_owned),
        account_subject: text("accountSubject").filter(|subject| !subject.is_empty()).map(str::to_owned),
    };
    Some((session, text("sourceVersion")))
}

/// LocalDev `servesTenant` for the sources the shell serves.
fn serves_tenant(session: &AdmittedSession) -> bool {
    if session.tenant_id == LOCAL_TENANT_ID {
        return true;
    }
    match session.source {
        // A real account, and its offline-grace session, only in the tenant
        // derived from its own subject.
        SessionSource::CodevalancheAccountOffline | SessionSource::SupabaseAccount => {
            session.tenant_id == account_tenant_id(&session.user_id)
        }
        SessionSource::LocalDev => {
            is_account_tenant_id(&session.tenant_id)
                && session.provider == LOCAL_OWNER_PROVIDER
                && session.user_id == LOCAL_OWNER_USER_ID
        }
    }
}

/// `deriveCodevalancheAccountTenantId`: `acct-` and 16 hex of SHA-256(subject).
fn account_tenant_id(subject: &str) -> String {
    let digest = Sha256::digest(subject.as_bytes());
    let hex: String = digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("acct-{hex}")
}

fn is_account_tenant_id(value: &str) -> bool {
    value.strip_prefix("acct-").is_some_and(|hash| {
        hash.len() == 16
            && hash
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// Only `YYYY-MM-DDTHH:MM:SS.mmmZ` that `toISOString` would write back
/// unchanged. Every other spelling `Date.parse` may accept relays.
fn parse_iso_ms(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    let shape = b"dddd-dd-ddTdd:dd:dd.dddZ";
    if bytes.len() != shape.len()
        || !bytes
            .iter()
            .zip(shape)
            .all(|(byte, expected)| match expected {
                b'd' => byte.is_ascii_digit(),
                literal => byte == literal,
            })
    {
        return None;
    }
    let field = |start: usize, end: usize| value[start..end].parse::<i64>().ok();
    let (year, month, day) = (field(0, 4)?, field(5, 7)?, field(8, 10)?);
    let (hour, minute, second, millis) = (
        field(11, 13)?,
        field(14, 16)?,
        field(17, 19)?,
        field(20, 23)?,
    );
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if day < 1 || day > month_days || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    // Days from the civil date (proleptic Gregorian), as Date.UTC counts them.
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
}

/// JSON that `JSON.parse` reads to exactly the same value: valid UTF-8, no
/// duplicate keys, no lone surrogates, no integer outside the safe range.
pub(super) fn parse_strict_json(bytes: &[u8]) -> Option<Value> {
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let StrictJson(value) = StrictJson::deserialize(&mut deserializer).ok()?;
    deserializer.end().ok()?;
    Some(value)
}

struct StrictJson(Value);
impl<'de> Deserialize<'de> for StrictJson {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(StrictJson)
    }
}

struct StrictVisitor;
impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("strict JSON")
    }

    fn visit_unit<E: serde::de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E: serde::de::Error>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<Value, E> {
        if value.unsigned_abs() > MAX_SAFE_INTEGER {
            return Err(E::custom("unsafe integer"));
        }
        Ok(Value::Number(value.into()))
    }

    fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<Value, E> {
        if value > MAX_SAFE_INTEGER {
            return Err(E::custom("unsafe integer"));
        }
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<Value, E> {
        Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| E::custom("non-finite number"))
    }

    fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }

    fn visit_string<E: serde::de::Error>(self, value: String) -> Result<Value, E> {
        Ok(Value::String(value))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(StrictJson(value)) = items.next_element()? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Value, A::Error> {
        let mut values = Map::new();
        while let Some(key) = entries.next_key::<String>()? {
            if values.is_empty() && key == NUMBER_TOKEN && numbers_arrive_as_maps() {
                let text: String = entries.next_value()?;
                return strict_number(&text).ok_or_else(|| A::Error::custom("number"));
            }
            let StrictJson(value) = entries.next_value()?;
            if values.insert(key, value).is_some() {
                return Err(A::Error::custom("duplicate key"));
            }
        }
        Ok(Value::Object(values))
    }
}

/// How serde_json hands a number over when any crate in the build enables
/// its `arbitrary_precision` feature: a one-entry map holding the literal.
const NUMBER_TOKEN: &str = "$serde_json::private::Number";

/// Whether this build's serde_json delivers numbers as [`NUMBER_TOKEN`] maps.
/// Features unify across the whole shell, so a domain crate can switch it
/// on; a parser that took the map for an object would lose every number.
fn numbers_arrive_as_maps() -> bool {
    struct Probe;
    impl<'de> Visitor<'de> for Probe {
        type Value = bool;
        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            formatter.write_str("a number")
        }
        fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_map<A: MapAccess<'de>>(self, _: A) -> Result<bool, A::Error> {
            Ok(true)
        }
    }
    struct Probed(bool);
    impl<'de> Deserialize<'de> for Probed {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            deserializer.deserialize_any(Probe).map(Probed)
        }
    }
    static AS_MAPS: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *AS_MAPS.get_or_init(|| {
        // A float: integers that fit still arrive as integers.
        let mut deserializer = serde_json::Deserializer::from_str("0.5");
        Probed::deserialize(&mut deserializer).is_ok_and(|Probed(maps)| maps)
    })
}

/// The literal as [`StrictVisitor`] would have read it: a safe integer, or a
/// finite float.
fn strict_number(text: &str) -> Option<Value> {
    if !text.contains(['.', 'e', 'E']) {
        if let Ok(value) = text.parse::<u64>() {
            return (value <= MAX_SAFE_INTEGER).then(|| Value::Number(value.into()));
        }
        if let Ok(value) = text.parse::<i64>() {
            return (value.unsigned_abs() <= MAX_SAFE_INTEGER).then(|| Value::Number(value.into()));
        }
        return None;
    }
    text.parse::<f64>()
        .ok()
        .and_then(Number::from_f64)
        .map(Value::Number)
}
