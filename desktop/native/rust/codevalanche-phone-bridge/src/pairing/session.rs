//! The session credential the bridge presents upstream. Port of
//! `desktop/bridge/session.mjs`.
//!
//! The SAME local-owner identity the shell mints for its own WebView
//! (`proxy/cookies.rs::mint_local_owner_cookie`), signed with the same
//! per-install secret: `base64url(json).base64url(hmacSha256)`. Nothing is
//! minted without a secret of at least 32 characters (Accounts mode passes
//! none, and forging a user session there would be wrong). Short-lived and
//! re-minted on demand; never logged.
use std::sync::Mutex;

use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::Serialize;
use sha2::Sha256;

use crate::registry::live::lock;
use crate::registry::text::random_uuid;
use crate::registry::{Clock, Entropy, OsEntropy};

/// The cookie the sidecar's identity provider reads.
pub const CODEVALANCHE_SESSION_COOKIE_NAME: &str = "codevalanche_session";
pub const BRIDGE_SESSION_TTL_MS: i64 = 5 * 60 * 1000;
pub const BRIDGE_SESSION_REFRESH_BEFORE_MS: i64 = 30 * 1000;
pub const BRIDGE_SESSION_MINIMUM_SECRET_LENGTH: usize = 32;

/// The claims, byte-identical in shape to the shell's local-owner payload.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSessionClaims {
    pub tenant_id: &'static str,
    pub user_id: &'static str,
    pub display_name: &'static str,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
    pub groups: Vec<String>,
    pub provider: &'static str,
    pub expires_at: String,
    pub source: &'static str,
    pub source_version: Option<String>,
}

/// `new Date(ms).toISOString()`: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn iso_timestamp(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let in_day = ms.rem_euclid(86_400_000);
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    )
}

/// `buildBridgeSessionClaims`.
pub fn build_bridge_session_claims(now_ms: i64, ttl_ms: i64) -> BridgeSessionClaims {
    BridgeSessionClaims {
        tenant_id: "local-dev",
        user_id: "local-user",
        display_name: "Local Codevalanche",
        email: None,
        avatar_url: None,
        groups: Vec::new(),
        provider: "codevalanche-desktop",
        expires_at: iso_timestamp(now_ms + ttl_ms),
        source: "local-dev",
        source_version: None,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionPayload {
    claims: BridgeSessionClaims,
    jti: String,
    issued_at_ms: i64,
}

/// A minted token. `Debug` never prints the value.
#[derive(Clone, PartialEq, Eq)]
pub struct BridgeSessionToken {
    pub value: String,
    pub expires_at_ms: i64,
}

impl std::fmt::Debug for BridgeSessionToken {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("BridgeSessionToken").field("expires_at_ms", &self.expires_at_ms).finish_non_exhaustive()
    }
}

fn usable_secret(secret: Option<&str>) -> Option<&str> {
    secret.map(crate::registry::text::js_trim).filter(|secret| secret.len() >= BRIDGE_SESSION_MINIMUM_SECRET_LENGTH)
}

/// `mintBridgeSessionToken`. `None` for a secret this module will not sign with.
pub fn mint_bridge_session_token(session_secret: Option<&str>, now_ms: i64, ttl_ms: i64, entropy: &dyn Entropy) -> Option<BridgeSessionToken> {
    let secret = usable_secret(session_secret)?;
    let payload = SessionPayload { claims: build_bridge_session_claims(now_ms, ttl_ms), jti: random_uuid(entropy), issued_at_ms: now_ms };
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(&payload).expect("a session payload always serializes"));
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(encoded.as_bytes());
    let signature = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Some(BridgeSessionToken { value: format!("{encoded}.{signature}"), expires_at_ms: now_ms + ttl_ms })
}

/// `createBridgeSessionCredential`: a cached token, re-minted
/// `refresh_before_ms` before it expires.
pub struct BridgeSessionCredential {
    secret: Option<String>,
    clock: Clock,
    ttl_ms: i64,
    refresh_before_ms: i64,
    cached: Mutex<Option<BridgeSessionToken>>,
}

impl BridgeSessionCredential {
    pub fn new(session_secret: Option<String>, clock: Clock) -> Self {
        Self::with_timing(session_secret, clock, BRIDGE_SESSION_TTL_MS, BRIDGE_SESSION_REFRESH_BEFORE_MS)
    }

    pub fn with_timing(session_secret: Option<String>, clock: Clock, ttl_ms: i64, refresh_before_ms: i64) -> Self {
        Self { secret: session_secret, clock, ttl_ms, refresh_before_ms, cached: Mutex::new(None) }
    }

    /// Whether this bridge can present a session at all.
    pub fn available(&self) -> bool {
        usable_secret(self.secret.as_deref()).is_some()
    }

    pub fn token(&self) -> Option<String> {
        let now = (self.clock)();
        let mut cached = lock(&self.cached);
        if let Some(token) = cached.as_ref().filter(|token| token.expires_at_ms - self.refresh_before_ms > now) {
            return Some(token.value.clone());
        }
        *cached = mint_bridge_session_token(self.secret.as_deref(), now, self.ttl_ms, &OsEntropy);
        cached.as_ref().map(|token| token.value.clone())
    }

    /// The `Cookie` header value, or `None` (Accounts mode: no credential).
    pub fn cookie_header(&self) -> Option<String> {
        self.token().map(|value| format!("{CODEVALANCHE_SESSION_COOKIE_NAME}={value}"))
    }
}
