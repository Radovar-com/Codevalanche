//! The session cookie lifecycle, owned by the shell rather than the browser.
//!
//! WHAT ELECTRON DID. Its `main.cjs` (deleted with the shell) installed the signed
//! `codevalanche_session` cookie into `session.defaultSession`, and
//! `createCodevalancheDesktopLocalOwnerSessionRefresher` re-minted it before it
//! expired. In the Accounts branch the cookie was established by the OIDC
//! controller and lived in that same jar. Either way the browser engine held the
//! credential and `httpOnly` was what kept JavaScript away from it.
//!
//! WHAT THE SHELL DOES INSTEAD. WebView2 loads the proxy origin, so the shell can
//! hold the cookie itself: it is injected on the sidecar hop and stripped out of
//! every response before the browser sees it. JavaScript cannot read it, and
//! neither can a WebView2 profile on disk. `httpOnly` stops being the last line of
//! defence and becomes a property nothing depends on.
//!
//! Both identity modes are supported, because the spike only proved the
//! local-owner one (finding #1):
//!
//! * [`SessionAuthority::LocalOwner`] mints and refreshes the same signed payload
//!   `buildCodevalancheDesktopRuntimeAuthPlan` produces, on the same 24h TTL with
//!   the same 1h refresh window.
//! * [`SessionAuthority::Accounts`] starts empty and adopts whatever the sidecar
//!   sets, so the real OIDC callback establishes the session exactly as it does
//!   under Electron. Sign-out (a deletion `Set-Cookie`) clears the jar.

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::json;
use sha2::Sha256;
use uuid::Uuid;

use super::policy::SESSION_COOKIE_NAME;
#[path = "mutation_session.rs"]
mod mutation_session;
use mutation_session::MutationRenewalVerifier;

/// 24 hours, matching `buildCodevalancheDesktopRuntimeAuthPlan`'s default TTL.
pub const DEFAULT_SESSION_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// 1 hour, matching `createCodevalancheDesktopLocalOwnerSessionRefresher`.
pub const DEFAULT_REFRESH_BEFORE_MS: u64 = 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SessionCookieError {
    #[error("session_secret_invalid")]
    SecretInvalid,
    #[error("session_payload_invalid")]
    PayloadInvalid,
    #[error("clock_before_epoch")]
    ClockBeforeEpoch,
}

/// Who mints the session identity for this launch.
#[derive(Debug, Clone)]
pub enum SessionAuthority {
    /// No Accounts configuration: the shell signs a local-owner identity with the
    /// per-install session secret, exactly as Electron's local branch does.
    LocalOwner {
        secret: String,
        ttl_ms: u64,
        refresh_before_ms: u64,
    },
    /// Accounts configured: the sidecar's OIDC controller issues the cookie and
    /// the shell only carries it.
    Accounts,
}

impl SessionAuthority {
    pub fn local_owner(secret: impl Into<String>) -> Self {
        Self::LocalOwner {
            secret: secret.into(),
            ttl_ms: DEFAULT_SESSION_TTL_MS,
            refresh_before_ms: DEFAULT_REFRESH_BEFORE_MS,
        }
    }

    pub fn mode(&self) -> &'static str {
        match self {
            Self::LocalOwner { .. } => "local-owner",
            Self::Accounts => "accounts",
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct JarState {
    externally_issued: bool,
    value: Option<String>,
    expires_at_ms: Option<u64>,
    context_epoch: Uuid,
    mutation_epoch: Uuid,
    /// A sign-out may have revoked this value: the native routes relay until
    /// the jar holds a value that no sign-out could have carried, or none.
    revocation_fenced: bool,
    /// Requests that may revoke the jar's value and are still in flight. A
    /// value the jar takes meanwhile may be the one they carry upstream.
    revocations_in_flight: usize,
}

/// Private lifecycle identity for this session cookie jar.
/// Reinstalling identical cookie bytes must not restore an earlier capability.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SessionCookieContext { credential: Uuid, mutation: Uuid }
impl SessionCookieContext {
    pub(crate) fn opaque_id(self) -> Uuid { self.credential }
    pub(crate) fn mutation_id(self) -> Uuid { self.mutation }
}
impl JarState {
    fn reset_context(&mut self) {
        *self = Self { context_epoch: Uuid::new_v4(), mutation_epoch: Uuid::new_v4(),
            revocations_in_flight: self.revocations_in_flight, ..Self::default() };
    }
    /// A new value enters the jar: fenced while a sign-out is in flight, and
    /// when it repeats the bytes (so the jti) of a fenced value.
    fn fence_new_value(&mut self, same_bytes: bool) {
        self.revocation_fenced = self.revocations_in_flight > 0 || (self.revocation_fenced && same_bytes);
    }
    fn context(&self) -> SessionCookieContext { SessionCookieContext {credential:self.context_epoch,mutation:self.mutation_epoch} }
}

/// The single holder of the `codevalanche_session` credential for a launch.
pub struct SessionCookieJar {
    authority: SessionAuthority,
    state: Mutex<JarState>,
    mutation_verifier: Option<MutationRenewalVerifier>,
    /// Additional hold for background imports only. Never used to admit a session.
    pub(crate) guest_autosync: std::sync::OnceLock<Box<dyn Fn() -> Option<bool> + Send + Sync>>,
}
impl std::fmt::Debug for SessionCookieJar {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("SessionCookieJar").field("mode", &self.mode()).finish_non_exhaustive()
    }
}

impl SessionCookieJar {
    pub fn new(authority: SessionAuthority) -> Self {
        Self {
            authority,
            state: Mutex::new(JarState::default()),
            mutation_verifier: None,
            guest_autosync: std::sync::OnceLock::new(),
        }
    }

    /// Opt-in queued-write continuity proof. The native signing secret never
    /// leaves this jar; ordinary adoption and credential epochs are unchanged.
    pub fn with_verified_mutation_renewals(mut self, secret: String) -> Self {
        self.mutation_verifier = MutationRenewalVerifier::new(secret);
        self
    }

    pub fn mode(&self) -> &'static str {
        self.authority.mode()
    }

    /// Provenance only: externally adopted account cookies never inherit the
    /// native guest's owner grant, even when this jar was started in Guest mode.
    pub(crate) fn has_native_local_owner(&self) -> bool {
        matches!(self.authority, SessionAuthority::LocalOwner { .. })
            && self.state.lock().is_ok_and(|state| !state.externally_issued && state.value.is_some())
    }

    /// Credential-free session truth for diagnostics. This deliberately does
    /// not mint, refresh, clone or expose the cookie; it only answers whether
    /// the jar currently contains a non-expired identity.
    pub fn diagnostic_state(&self, now_ms: u64) -> &'static str {
        let Ok(state) = self.state.lock() else {
            return "unknown";
        };
        match (state.value.is_some(), state.expires_at_ms) {
            (true, Some(expires_at)) if expires_at <= now_ms => "absent",
            (true, _) => "present",
            (false, _) => "absent",
        }
    }

    /// The cookie value to put on the next sidecar request, minting or refreshing
    /// it when this launch owns the identity.
    ///
    /// Returns `None` in Accounts mode until the sidecar has issued one: an
    /// unauthenticated request is the correct thing to forward while the user is
    /// still signing in.
    pub fn current(&self, now_ms: u64) -> Option<String> {
        self.current_bound(now_ms).map(|(cookie, _)| cookie)
    }

    /// Capture cookie and lifecycle identity under the same native lock.
    pub(crate) fn current_bound(&self, now_ms: u64) -> Option<(String, SessionCookieContext)> {
        let mut state = self.state.lock().ok()?;
        self.current_locked(&mut state, now_ms)
    }

    /// [`Self::current_bound`] plus whether a sign-out fenced that value, read
    /// under the same lock, with the same mint or refresh the relay would do.
    pub(crate) fn native_snapshot(&self, now_ms: u64) -> Option<(String, SessionCookieContext, bool)> {
        let mut state = self.state.lock().ok()?;
        let (cookie, context) = self.current_locked(&mut state, now_ms)?;
        Some((cookie, context, state.revocation_fenced || state.revocations_in_flight > 0))
    }

    /// A request that may revoke the jar's value passed the proxy. The value
    /// it carries upstream is chosen later, so every value the jar holds
    /// until the returned fence is dropped stays fenced; afterwards only a
    /// new value, or none, lifts the fence. A sign-out that revoked always
    /// answers with the deletion, so a revocation Node holds only in memory
    /// (its mirror write failed) never reaches a value the jar still serves.
    ///
    /// The broker's `destroy_session` posts to Node directly, not through the
    /// proxy, so it takes this fence itself before the post (decision D3) and
    /// clears the jar once Node answered: no native route admits the value
    /// for that round trip, whether or not Node's mirror write succeeded.
    #[doc(hidden)]
    pub fn fence_revocation(self: &Arc<Self>) -> RevocationFence {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.revocation_fenced = true;
        state.revocations_in_flight += 1;
        RevocationFence(self.clone())
    }

    /// A queued revocation may fence only its admitted mutation identity.
    /// Validate, capture the pre-fence session and acquire its guard under one
    /// lock: a replacement login must not enter between validation and fencing.
    pub(crate) fn fence_revocation_for_mutation(
        self: &Arc<Self>,
        admitted: Option<Uuid>,
        now_ms: u64,
    ) -> Option<(Option<(String, SessionCookieContext, bool)>, RevocationFence)> {
        let mut state = self.state.lock().ok()?;
        let current = self.current_locked(&mut state, now_ms);
        if current.as_ref().map(|(_, identity)| identity.mutation_id()) != admitted {
            return None;
        }
        let fenced = state.revocation_fenced || state.revocations_in_flight > 0;
        let before = current.map(|(cookie, identity)| (cookie, identity, fenced));
        state.revocation_fenced = true;
        state.revocations_in_flight += 1;
        Some((before, RevocationFence(self.clone())))
    }

    fn current_locked(&self, state: &mut JarState, now_ms: u64) -> Option<(String, SessionCookieContext)> {
        match &self.authority {
            SessionAuthority::Accounts => {
                if let Some(expires_at) = state.expires_at_ms {
                    if expires_at <= now_ms {
                        state.reset_context();
                    }
                }
                state.value.clone().map(|value| (value, state.context()))
            }
            SessionAuthority::LocalOwner {
                secret,
                ttl_ms,
                refresh_before_ms,
            } => {
                // A centrally admitted account must never be replaced by a
                // guest when its refresh window begins. Native OIDC owns renewal.
                if state.externally_issued {
                    if state.expires_at_ms.is_some_and(|expiry| expiry <= now_ms) {
                        return None;
                    }
                    return state.value.clone().map(|value| (value, state.context()));
                }
                let needs_mint = match (state.value.as_ref(), state.expires_at_ms) {
                    (Some(_), Some(expires_at)) => {
                        expires_at.saturating_sub(now_ms) <= *refresh_before_ms
                    }
                    _ => true,
                };
                if needs_mint {
                    let continuing_guest = self.mutation_verifier.is_some()
                        && state.value.is_some() && state.expires_at_ms.is_some_and(|expiry| expiry > now_ms);
                    let minted = mint_local_owner_cookie(secret, now_ms, *ttl_ms).ok()?;
                    state.value = Some(minted.value);
                    state.expires_at_ms = Some(minted.expires_at_ms);
                    state.fence_new_value(false);
                    state.context_epoch = Uuid::new_v4();
                    if !continuing_guest { state.mutation_epoch = Uuid::new_v4(); }
                }
                state.value.clone().map(|value| (value, state.context()))
            }
        }
    }

    /// Take ownership of a session cookie the sidecar just set.
    ///
    /// Returns true when the header was the session cookie and was consumed, which
    /// is also the signal to strip it from the response: the browser must never
    /// hold this value. A deletion (`Max-Age=0` or an expiry in the past) empties
    /// the jar, which is how sign-out reaches the shell.
    pub fn adopt_set_cookie(&self, set_cookie: &str, now_ms: u64) -> bool {
        self.adopt_set_cookie_inner(set_cookie, now_ms, false)
    }

    /// Only a consumed refresh/offline grant receipt from the private broker
    /// may select this transport policy. The old and new signed principals
    /// must still match, and every credential adoption rotates its exact epoch.
    #[doc(hidden)]
    pub fn adopt_verified_renewal_cookie(&self, set_cookie: &str, now_ms: u64) -> bool {
        self.adopt_set_cookie_inner(set_cookie, now_ms, true)
    }

    fn adopt_set_cookie_inner(&self, set_cookie: &str, now_ms: u64, renewal: bool) -> bool {
        let Some(parsed) = parse_set_cookie_session(set_cookie) else {
            return false;
        };
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if parsed.is_deletion(now_ms) {
            state.reset_context();
        } else {
            let continuing = renewal && state.expires_at_ms.is_none_or(|expiry| expiry > now_ms)
                && self.mutation_verifier.as_ref().is_some_and(|verifier|
                    state.value.as_deref().is_some_and(|previous|verifier.same_principal(previous, &parsed.value, now_ms)));
            state.context_epoch = Uuid::new_v4();
            if !continuing { state.mutation_epoch = Uuid::new_v4(); }
            state.externally_issued = true;
            // The same bytes again carry the same jti, which may be the revoked one.
            let same_bytes = state.value.as_deref() == Some(parsed.value.as_str());
            state.fence_new_value(same_bytes);
            state.value = Some(parsed.value);
            state.expires_at_ms = match parsed.max_age_seconds {
                Some(max_age) if max_age > 0 => {
                    Some(now_ms.saturating_add((max_age as u64).saturating_mul(1_000)))
                }
                Some(_) => None,
                None => parsed.expires_at_ms,
            };
        }
        true
    }

    /// Install a session cookie obtained out of band.
    ///
    /// The Accounts cookie is obtained through a private account-auth call
    /// rather than through a browser navigation: the Tauri account-auth commands
    /// hand the result here, so the proxy stays the single place a session
    /// credential lives.
    pub fn adopt(&self, value: impl Into<String>, expires_at_ms: Option<u64>) {
        if let Ok(mut state) = self.state.lock() {
            state.context_epoch = Uuid::new_v4();
            state.mutation_epoch = Uuid::new_v4();
            let value = value.into();
            state.externally_issued = true;
            let same_bytes = state.value.as_deref() == Some(value.as_str());
            state.fence_new_value(same_bytes);
            state.value = Some(value);
            state.expires_at_ms = expires_at_ms;
        }
    }

    /// Sign-out: forget the identity without restarting the shell.
    pub fn clear(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.reset_context();
        }
    }

    #[cfg(test)]
    fn expires_at_ms(&self) -> Option<u64> {
        self.state.lock().ok().and_then(|state| state.expires_at_ms)
    }
}

/// Held by a request that may revoke the jar's value, from the proxy hook
/// until that request's response was handled or the request was dropped, or
/// by the broker's sign-out until Node answered it.
#[doc(hidden)]
pub struct RevocationFence(Arc<SessionCookieJar>);
impl Drop for RevocationFence {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.revocations_in_flight = state.revocations_in_flight.saturating_sub(1);
    }
}

/// A minted local-owner cookie and the moment it stops being valid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintedSessionCookie {
    pub value: String,
    pub expires_at_ms: u64,
}

/// Reproduce `buildCodevalancheDesktopRuntimeAuthPlan`'s local-owner branch.
///
/// The payload shape, the claim set, the base64url encoding and the HMAC-SHA256
/// signature are all fixed by the Next identity adapter that reads the cookie, so
/// this is a port and not a redesign.
pub fn mint_local_owner_cookie(
    secret: &str,
    now_ms: u64,
    ttl_ms: u64,
) -> Result<MintedSessionCookie, SessionCookieError> {
    let secret = secret.trim();
    if secret.len() < 32 {
        return Err(SessionCookieError::SecretInvalid);
    }
    let expires_at_ms = now_ms.saturating_add(ttl_ms);
    let expires_at = format_rfc3339_ms(expires_at_ms)?;
    let payload_json = json!({
        "claims": {
            "tenantId": "local-dev",
            "userId": "local-user",
            "displayName": "Local Codevalanche",
            "email": null,
            "avatarUrl": null,
            "groups": [],
            "provider": "codevalanche-desktop",
            "expiresAt": expires_at,
            "source": "local-dev",
            "sourceVersion": null
        },
        "jti": Uuid::new_v4().to_string(),
        "issuedAtMs": now_ms
    });
    let payload = URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(&payload_json).map_err(|_| SessionCookieError::PayloadInvalid)?);
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|_| SessionCookieError::SecretInvalid)?;
    mac.update(payload.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Ok(MintedSessionCookie {
        value: format!("{payload}.{signature}"),
        expires_at_ms,
    })
}

/// Wall-clock milliseconds, the unit every expiry in this module is expressed in.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// `new Date(ms).toISOString()`: ALWAYS three subsecond digits, never fewer.
///
/// RFC-3339 omits a zero fraction and truncating to whole seconds drops the
/// milliseconds outright, so a plain `Rfc3339` format produced
/// `2023-11-15T22:13:20Z` where Electron writes `2023-11-15T22:13:20.000Z`.
/// This value is a CLAIM inside the signed session payload, so it is part of the
/// identity the shell asserts and is matched digit for digit.
fn format_rfc3339_ms(epoch_ms: u64) -> Result<String, SessionCookieError> {
    let timestamp =
        time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(epoch_ms) * 1_000_000)
            .map_err(|_| SessionCookieError::ClockBeforeEpoch)?;
    let format = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    )
    .map_err(|_| SessionCookieError::ClockBeforeEpoch)?;
    timestamp
        .format(&format)
        .map_err(|_| SessionCookieError::ClockBeforeEpoch)
}

/// A `Set-Cookie` header the sidecar issued for the session cookie.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSessionSetCookie {
    pub value: String,
    pub expires_at_ms: Option<u64>,
    pub max_age_seconds: Option<i64>,
}

impl ParsedSessionSetCookie {
    /// A cleared cookie: empty value, `Max-Age` at or below zero, or an expiry
    /// already in the past. All three are how a server says "sign out".
    pub fn is_deletion(&self, now_ms: u64) -> bool {
        if self.value.is_empty() {
            return true;
        }
        if let Some(max_age) = self.max_age_seconds {
            if max_age <= 0 {
                return true;
            }
        }
        matches!(self.expires_at_ms, Some(expires_at) if expires_at <= now_ms)
    }
}

/// Parse a `Set-Cookie` header, returning `Some` only for the session cookie.
pub fn parse_set_cookie_session(header: &str) -> Option<ParsedSessionSetCookie> {
    let mut parts = header.split(';');
    let pair = parts.next()?.trim();
    let separator = pair.find('=')?;
    if !pair[..separator]
        .trim()
        .eq_ignore_ascii_case(SESSION_COOKIE_NAME)
    {
        return None;
    }
    let value = pair[separator + 1..].trim().to_owned();
    let mut expires_at_ms = None;
    let mut max_age_seconds = None;
    for attribute in parts {
        let attribute = attribute.trim();
        let (name, argument) = match attribute.find('=') {
            Some(index) => (&attribute[..index], attribute[index + 1..].trim()),
            None => (attribute, ""),
        };
        if name.eq_ignore_ascii_case("max-age") {
            max_age_seconds = argument.parse::<i64>().ok();
        } else if name.eq_ignore_ascii_case("expires") {
            expires_at_ms = parse_http_date_ms(argument);
        }
    }
    Some(ParsedSessionSetCookie {
        value,
        expires_at_ms,
        max_age_seconds,
    })
}

/// Parse an IMF-fixdate (`Wdy, DD Mon YYYY HH:MM:SS GMT`) into epoch ms.
///
/// Hand-rolled rather than reached for: HTTP-date is not RFC 2822 (`GMT` instead
/// of a numeric offset), and the alternatives all pull a date-parsing dependency
/// in for one header this shell reads.
pub fn parse_http_date_ms(value: &str) -> Option<u64> {
    let value = value.trim();
    let rest = value
        .split_once(", ")
        .map(|(_, rest)| rest)
        .unwrap_or(value);
    let mut fields = rest.split_whitespace();
    let day: u8 = fields.next()?.parse().ok()?;
    let month = match fields.next()? {
        "Jan" => time::Month::January,
        "Feb" => time::Month::February,
        "Mar" => time::Month::March,
        "Apr" => time::Month::April,
        "May" => time::Month::May,
        "Jun" => time::Month::June,
        "Jul" => time::Month::July,
        "Aug" => time::Month::August,
        "Sep" => time::Month::September,
        "Oct" => time::Month::October,
        "Nov" => time::Month::November,
        "Dec" => time::Month::December,
        _ => return None,
    };
    let year: i32 = fields.next()?.parse().ok()?;
    let mut clock = fields.next()?.split(':');
    let hour: u8 = clock.next()?.parse().ok()?;
    let minute: u8 = clock.next()?.parse().ok()?;
    let second: u8 = clock.next()?.parse().ok()?;
    let date = time::Date::from_calendar_date(year, month, day).ok()?;
    let time_of_day = time::Time::from_hms(hour, minute, second).ok()?;
    let timestamp = date.with_time(time_of_day).assume_utc().unix_timestamp();
    if timestamp < 0 {
        return None;
    }
    Some(timestamp as u64 * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn local_owner_cookie_reproduces_the_electron_payload_and_signature_shape() {
        let minted =
            mint_local_owner_cookie(SECRET, 1_700_000_000_000, DEFAULT_SESSION_TTL_MS).unwrap();
        let (payload, signature) = minted.value.split_once('.').unwrap();
        let decoded = URL_SAFE_NO_PAD.decode(payload).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&decoded).unwrap();

        // EVERY claim, pinned against `buildCodevalancheDesktopRuntimeAuthPlan`
        // in `auth-session.cjs`. Drift in ANY ONE of these makes the shell a
        // different identity, and a different identity lists a different (empty)
        // world — with a 200 and no error anywhere, which is what makes this
        // worth pinning exhaustively rather than sampling four fields.
        let claims = parsed["claims"].as_object().expect("claims object");
        let mut names: Vec<&str> = claims.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(
            names,
            vec![
                "avatarUrl",
                "displayName",
                "email",
                "expiresAt",
                "groups",
                "provider",
                "source",
                "sourceVersion",
                "tenantId",
                "userId",
            ],
            "the claim SET drifted from the Electron mint"
        );
        assert_eq!(claims["tenantId"], "local-dev");
        assert_eq!(claims["userId"], "local-user");
        assert_eq!(claims["displayName"], "Local Codevalanche");
        assert_eq!(claims["email"], serde_json::Value::Null);
        assert_eq!(claims["avatarUrl"], serde_json::Value::Null);
        assert_eq!(claims["groups"], serde_json::json!([]));
        assert_eq!(claims["provider"], "codevalanche-desktop");
        assert_eq!(claims["source"], "local-dev");
        assert_eq!(claims["sourceVersion"], serde_json::Value::Null);
        // 24h TTL, digit for digit what `new Date(1700000000000 + 86400000)
        // .toISOString()` prints — verified against Node, not hand-written.
        // The `.000` matters: a plain RFC-3339 format drops a zero fraction and
        // this string is a signed claim.
        assert_eq!(claims["expiresAt"], "2023-11-15T22:13:20.000Z");
        assert_eq!(parsed["issuedAtMs"], 1_700_000_000_000_u64);
        // The envelope around the claims, which the adapter also reads.
        let mut envelope: Vec<&str> = parsed
            .as_object()
            .expect("payload object")
            .keys()
            .map(String::as_str)
            .collect();
        envelope.sort_unstable();
        assert_eq!(envelope, vec!["claims", "issuedAtMs", "jti"]);
        assert_eq!(
            parsed["jti"].as_str().unwrap_or_default().len(),
            36,
            "jti must be a uuid"
        );
        assert_eq!(
            minted.expires_at_ms,
            1_700_000_000_000 + DEFAULT_SESSION_TTL_MS
        );

        let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        assert_eq!(
            signature,
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        );
    }

    #[test]
    fn a_short_secret_cannot_mint_an_identity() {
        assert_eq!(
            mint_local_owner_cookie("tooshort", 0, DEFAULT_SESSION_TTL_MS),
            Err(SessionCookieError::SecretInvalid)
        );
    }

    #[test]
    fn adopted_account_never_becomes_guest_in_refresh_window() {
        let jar = SessionCookieJar::new(SessionAuthority::local_owner(SECRET));
        let now = 1_700_000_000_000;
        assert!(jar.current(now).is_some());
        jar.adopt("account-cookie", Some(now + 60_000));
        assert_eq!(jar.current(now + 30_000).as_deref(), Some("account-cookie"));
        assert_eq!(jar.current(now + 60_001), None);
        jar.clear();
        assert!(jar.current(now + 60_002).is_some());
    }

    #[test]
    fn local_owner_jar_refreshes_inside_the_last_hour_and_not_before() {
        let jar = SessionCookieJar::new(SessionAuthority::local_owner(SECRET));
        let start = 1_700_000_000_000_u64;

        let first = jar.current(start).unwrap();
        assert_eq!(jar.expires_at_ms(), Some(start + DEFAULT_SESSION_TTL_MS));

        // Well inside the TTL: the same credential is reused.
        assert_eq!(jar.current(start + 60_000).as_deref(), Some(first.as_str()));

        // Inside the refresh window: a new credential, with a new expiry.
        let refresh_at = start + DEFAULT_SESSION_TTL_MS - DEFAULT_REFRESH_BEFORE_MS + 1;
        let second = jar.current(refresh_at).unwrap();
        assert_ne!(second, first);
        assert_eq!(
            jar.expires_at_ms(),
            Some(refresh_at + DEFAULT_SESSION_TTL_MS)
        );
    }

    #[test]
    fn accounts_jar_stays_empty_until_the_sidecar_issues_a_session() {
        let jar = SessionCookieJar::new(SessionAuthority::Accounts);
        let now = 1_700_000_000_000_u64;
        assert_eq!(jar.current(now), None);

        assert!(jar.adopt_set_cookie(
            "codevalanche_session=oidc.value; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600",
            now
        ));
        assert_eq!(jar.current(now).as_deref(), Some("oidc.value"));

        // A foreign cookie is not adopted and is not the session credential.
        assert!(!jar.adopt_set_cookie("theme=dark; Path=/", now));
        assert_eq!(jar.current(now).as_deref(), Some("oidc.value"));
    }

    #[test]
    fn positive_max_age_expires_and_overrides_a_contradictory_expires_attribute() {
        let jar = SessionCookieJar::new(SessionAuthority::Accounts);
        let now = 1_700_000_000_000_u64;
        assert!(jar.adopt_set_cookie(
            "codevalanche_session=short; Max-Age=1; Expires=Wed, 21 Oct 2099 07:28:00 GMT",
            now,
        ));
        assert_eq!(jar.expires_at_ms(), Some(now + 1_000));
        assert_eq!(jar.current(now + 999).as_deref(), Some("short"));
        assert_eq!(jar.current(now + 1_000), None);
    }

    #[test]
    fn diagnostic_state_reports_presence_without_returning_the_credential() {
        let jar = SessionCookieJar::new(SessionAuthority::Accounts);
        let now = 1_700_000_000_000_u64;
        assert_eq!(jar.diagnostic_state(now), "absent");
        jar.adopt("credential-that-must-never-be-returned", Some(now + 60_000));
        assert_eq!(jar.diagnostic_state(now), "present");
        assert_eq!(jar.diagnostic_state(now + 60_001), "absent");
    }

    #[test]
    fn a_deletion_set_cookie_is_sign_out_and_empties_the_jar() {
        let jar = SessionCookieJar::new(SessionAuthority::Accounts);
        let now = 1_700_000_000_000_u64;
        jar.adopt("oidc.value", Some(now + 60_000));

        assert!(jar.adopt_set_cookie(
            "codevalanche_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
            now
        ));
        assert_eq!(jar.current(now), None);
    }

    #[test]
    fn an_expired_accounts_session_is_dropped_rather_than_forwarded() {
        let jar = SessionCookieJar::new(SessionAuthority::Accounts);
        let now = 1_700_000_000_000_u64;
        jar.adopt("oidc.value", Some(now - 1));
        assert_eq!(jar.current(now), None);
    }

    #[test]
    fn set_cookie_attributes_are_read_the_way_a_browser_reads_them() {
        let parsed = parse_set_cookie_session(
            "codevalanche_session=abc; Path=/; Expires=Wed, 21 Oct 2015 07:28:00 GMT",
        )
        .unwrap();
        assert_eq!(parsed.value, "abc");
        assert_eq!(parsed.expires_at_ms, Some(1_445_412_480_000));
        assert!(parse_set_cookie_session("theme=dark").is_none());

        let zeroed = parse_set_cookie_session("codevalanche_session=abc; Max-Age=0").unwrap();
        assert!(zeroed.is_deletion(0));
    }

    #[test]
    fn http_date_parsing_covers_the_imf_fixdate_servers_actually_send() {
        assert_eq!(
            parse_http_date_ms("Wed, 21 Oct 2015 07:28:00 GMT"),
            Some(1_445_412_480_000)
        );
        assert_eq!(parse_http_date_ms("not a date"), None);
    }
    #[test]
    fn private_cookie_epoch_rotates_on_adoption_deletion_expiry_and_same_value_rebind() {
        let jar = SessionCookieJar::new(SessionAuthority::Accounts);
        jar.adopt("synthetic", Some(2000));
        let first = jar.current_bound(1000).unwrap();
        assert_eq!(jar.current_bound(1000).unwrap().1, first.1);
        assert!(!jar.adopt_set_cookie("theme=dark", 1000));
        assert_eq!(jar.current_bound(1000).unwrap().1, first.1);
        jar.adopt("synthetic", Some(2000));
        let second = jar.current_bound(1000).unwrap();
        assert_eq!(first.0, second.0);
        assert_ne!(first.1, second.1);
        assert!(jar.adopt_set_cookie("codevalanche_session=synthetic; Max-Age=60", 1000));
        let third = jar.current_bound(1000).unwrap().1;
        assert_ne!(second.1, third);
        assert!(jar.adopt_set_cookie("codevalanche_session=; Max-Age=0", 1000));
        assert!(jar.current_bound(1000).is_none());
        jar.adopt("synthetic", Some(2000));
        let fourth = jar.current_bound(1000).unwrap().1;
        assert_ne!(third, fourth);
        assert!(jar.current_bound(2000).is_none());
        jar.adopt("synthetic", Some(3000));
        assert_ne!(jar.current_bound(2001).unwrap().1, fourth);
    }
    #[test]
    fn local_owner_mint_refresh_and_clear_have_private_epochs_without_changing_guest_behavior() {
        let jar = SessionCookieJar::new(SessionAuthority::local_owner("synthetic-source-test-secret-32bytes"));
        let first = jar.current_bound(1000).unwrap();
        assert!(!first.1.opaque_id().is_nil());
        assert_eq!(jar.current(1001).unwrap(), first.0);
        assert_eq!(jar.current_bound(1001).unwrap().1, first.1);
        let refreshed = jar.current_bound(1000 + DEFAULT_SESSION_TTL_MS - DEFAULT_REFRESH_BEFORE_MS).unwrap();
        assert_ne!(refreshed.1, first.1);
        jar.clear();
        assert_ne!(jar.current_bound(1000).unwrap().1, refreshed.1);
        jar.adopt("synthetic-account", Some(2000));
        assert!(jar.current_bound(2000).is_none());
        assert!(jar.current_bound(2001).is_none(), "expired account must not become automatic Guest");
    }
}
