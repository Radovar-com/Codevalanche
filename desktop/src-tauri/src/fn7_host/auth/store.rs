//! The shell's one account-session authority: it signs the same
//! `base64url(payload).base64url(hmac)` envelope Node's `signCodevalancheSession`
//! writes, keeps the one-minute login grants `loginGrantStore.ts` kept, seals
//! offline snapshots under the session-purpose key, and is the writer of the
//! durable revocation mirror the ingress verifier
//! (`proxy::http_ingress::revocation`) reads. Nothing here is a second session
//! system: the jar still holds the only credential, and the ingress verifier
//! still decides admission.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

const CURRENT_FILE: &str = "codevalanche-session-revocations.json";
const LEGACY_FILE: &str = "creator-session-revocations.json";
const MAX_MIRROR_BYTES: u64 = 16 * 1024 * 1024;
pub const GRANT_TTL_MS: u64 = 60_000;
const ONLINE_SESSION_MAX_AGE_SECONDS: u64 = 12 * 60 * 60;
const OFFLINE_SESSION_CAP_SECONDS: u64 = 24 * 60 * 60;
pub const OFFLINE_SNAPSHOT_SEAL_PURPOSE: &str = "account-offline-snapshot.v1";

type HmacSha256 = Hmac<Sha256>;

/// `new Date(ms).toISOString()`.
pub fn iso_ms(epoch_ms: i64) -> Option<String> {
    let at = time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(epoch_ms) * 1_000_000).ok()?;
    let format = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    )
    .ok()?;
    at.format(&format).ok()
}

/// An RFC 3339 instant in epoch milliseconds: the spellings the shell and
/// `toISOString` write. Other `Date.parse` spellings are refused (plan rule b).
pub fn parse_ms(value: &str) -> Option<i64> {
    let at = time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).ok()?;
    i64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok()
}

/// `deriveCodevalancheAccountTenantId`: `acct-` and 16 hex of SHA-256(subject).
pub fn account_tenant_id(subject: &str) -> String {
    let digest = <Sha256 as sha2::Digest>::digest(subject.as_bytes());
    let hex: String = digest[..8].iter().map(|byte| format!("{byte:02x}")).collect();
    format!("acct-{hex}")
}

fn random_base64url(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    !left.is_empty()
        && left.len() == right.len()
        && left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// One login grant: what `CodevalancheLoginGrantPayload` carried.
#[derive(Clone, Debug, PartialEq)]
pub struct GrantPayload {
    pub user_id: String,
    pub tenant_id: String,
    /// Any JSON value: an online admission keeps the account service's
    /// `display_name` as is (`remote.user.display_name || …`).
    pub display_name: Value,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
    pub roles: Vec<String>,
    pub issuer: String,
    pub source: &'static str,
    pub source_version: Option<String>,
    pub idp_session_id: Option<String>,
    pub offline_grace_until: Option<String>,
}

/// The claims a redeemed grant signs, and the cookie's `Max-Age`.
pub struct GrantSession {
    pub claims: Value,
    pub max_age_seconds: u64,
}

/// `buildCodevalancheAccountSessionFromGrant`.
pub fn session_from_grant(payload: &GrantPayload, now_ms: i64) -> Result<GrantSession, &'static str> {
    let mut max_age = ONLINE_SESSION_MAX_AGE_SECONDS;
    if payload.source == "codevalanche-account-offline" {
        let until = payload
            .offline_grace_until
            .as_deref()
            .and_then(parse_ms)
            .ok_or("offline_grace_expired")?;
        let remaining = (until - now_ms).div_euclid(1000);
        if remaining <= 0 {
            return Err("offline_grace_expired");
        }
        max_age = OFFLINE_SESSION_CAP_SECONDS.min(remaining as u64);
    }
    let mut claims = Map::new();
    if let Some(id) = payload.idp_session_id.as_ref().filter(|id| !id.is_empty()) {
        claims.insert("idpSessionId".into(), json!(id));
    }
    claims.insert("tenantId".into(), json!(payload.tenant_id));
    claims.insert("userId".into(), json!(payload.user_id));
    claims.insert("email".into(), json!(payload.email));
    claims.insert("displayName".into(), json!(payload.display_name));
    claims.insert("avatarUrl".into(), json!(payload.avatar_url));
    let groups: Vec<&String> = payload.roles.iter().filter(|role| !role.is_empty()).collect();
    claims.insert("groups".into(), json!(groups));
    claims.insert("provider".into(), json!(payload.issuer));
    let expires = iso_ms(now_ms.saturating_add(max_age as i64 * 1000)).ok_or("offline_grace_expired")?;
    claims.insert("expiresAt".into(), json!(expires));
    claims.insert("source".into(), json!(payload.source));
    claims.insert("sourceVersion".into(), json!(payload.source_version));
    Ok(GrantSession { claims: Value::Object(claims), max_age_seconds: max_age })
}

/// The verified envelope of a session token signed with this authority's secret.
pub struct VerifiedToken {
    pub claims: Map<String, Value>,
    pub jti: String,
    pub issued_at_ms: Option<f64>,
    pub expires_at_ms: i64,
}

pub struct SessionAuthority {
    secret: String,
    user_data_dir: Option<PathBuf>,
    grants: Mutex<HashMap<String, (GrantPayload, u64)>>,
    /// Serializes this process's mirror writers; the file itself is replaced
    /// atomically, as Node replaces it.
    mirror: Mutex<()>,
}

impl SessionAuthority {
    /// `None` without a secret Node would also sign with (16+ characters).
    pub fn new(secret: &str, user_data_dir: Option<PathBuf>) -> Option<Self> {
        (secret.encode_utf16().count() >= 16).then(|| Self {
            secret: secret.to_owned(),
            user_data_dir,
            grants: Mutex::new(HashMap::new()),
            mirror: Mutex::new(()),
        })
    }

    /// The session secret, for the sign-in flow cookie's own derived key.
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// The profile root the revocation mirror lives under.
    pub fn user_data_dir(&self) -> Option<&std::path::Path> {
        self.user_data_dir.as_deref()
    }

    fn mac(&self, key: &[u8], data: &[u8]) -> Vec<u8> {
        let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key");
        mac.update(data);
        mac.finalize().into_bytes().to_vec()
    }

    /// `deriveCodevalancheSessionPurposeKey`.
    pub fn purpose_key(&self, purpose: &str) -> Vec<u8> {
        self.mac(
            self.secret.as_bytes(),
            format!("codevalanche.session-purpose-key.v1\0{purpose}").as_bytes(),
        )
    }

    /// `signCodevalancheSession`: refuses, as Node does, while the mirror
    /// cannot be brought to a state that keeps every revoked token revoked.
    pub fn sign(&self, claims: &Value, now_ms: i64) -> Result<String, &'static str> {
        let watermark = self.ensure_integrity(now_ms)?;
        let issued_at = watermark.map_or(now_ms, |mark| now_ms.max(mark.saturating_add(1)));
        let envelope = json!({
            "claims": claims,
            "jti": uuid::Uuid::new_v4().to_string(),
            "issuedAtMs": issued_at,
        });
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&envelope).map_err(|_| "session_sign_failed")?);
        let signature = URL_SAFE_NO_PAD.encode(self.mac(self.secret.as_bytes(), payload.as_bytes()));
        Ok(format!("{payload}.{signature}"))
    }

    /// `readCodevalancheSessionTokenPayload` plus the expiry check: the
    /// signature in constant time, the envelope with a non-empty jti.
    pub fn verify(&self, token: &str, now_ms: i64) -> Option<VerifiedToken> {
        let (payload, signature) = token.split_once('.')?;
        if signature.contains('.') {
            return None;
        }
        let expected = URL_SAFE_NO_PAD.encode(self.mac(self.secret.as_bytes(), payload.as_bytes()));
        if !constant_time_eq(signature.as_bytes(), expected.as_bytes()) {
            return None;
        }
        let envelope: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
        let jti = envelope.get("jti")?.as_str().filter(|jti| !jti.is_empty())?.to_owned();
        let claims = envelope.get("claims")?.as_object()?.clone();
        let expires_at_ms = parse_ms(claims.get("expiresAt")?.as_str()?)?;
        if expires_at_ms <= now_ms {
            return None;
        }
        let issued_at_ms = envelope.get("issuedAtMs").and_then(Value::as_f64).filter(|v| v.is_finite());
        Some(VerifiedToken { claims, jti, issued_at_ms, expires_at_ms })
    }

    /// The seal an online admission hands the shell (`sealCodevalancheOfflineSnapshot`).
    #[allow(clippy::too_many_arguments)]
    pub fn offline_seal(
        &self,
        sub: &str,
        user_id: &str,
        tenant_id: &str,
        issuer: &str,
        roles: &[String],
        display_name: Option<&str>,
        email: Option<&str>,
        avatar_url: Option<&str>,
        sealed_at: &str,
    ) -> String {
        let canonical = json!([
            "codevalanche.offline-snapshot.v1",
            sub, user_id, tenant_id, issuer, roles, display_name, email, avatar_url, sealed_at
        ]);
        let text = serde_json::to_string(&canonical).expect("static JSON");
        URL_SAFE_NO_PAD.encode(self.mac(&self.purpose_key(OFFLINE_SNAPSHOT_SEAL_PURPOSE), text.as_bytes()))
    }

    pub fn seal_matches(&self, presented: &str, expected: &str) -> bool {
        constant_time_eq(presented.as_bytes(), expected.as_bytes())
    }

    pub fn create_grant(&self, payload: GrantPayload, now_ms: u64) -> String {
        let mut grants = self.grants.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        grants.retain(|_, (_, expires)| *expires > now_ms);
        let code = random_base64url(32);
        grants.insert(code.clone(), (payload, now_ms + GRANT_TTL_MS));
        code
    }

    pub fn peek_grant(&self, code: &str, now_ms: u64) -> Option<GrantPayload> {
        let mut grants = self.grants.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        grants.retain(|_, (_, expires)| *expires > now_ms);
        grants.get(code).map(|(payload, _)| payload.clone())
    }

    pub fn consume_grant(&self, code: &str, now_ms: u64) -> Option<GrantPayload> {
        if code.is_empty() {
            return None;
        }
        let mut grants = self.grants.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        grants.retain(|_, (_, expires)| *expires > now_ms);
        grants.remove(code).map(|(payload, _)| payload)
    }

    /// `resolveCodevalancheSessionRevocationStorePath`, per call.
    fn mirror_path(&self) -> Option<PathBuf> {
        let auth = self.user_data_dir.as_ref()?.join("auth");
        let current = auth.join(CURRENT_FILE);
        let legacy = auth.join(LEGACY_FILE);
        Some(if !current.exists() && legacy.exists() { legacy } else { current })
    }

    /// The watermark the mirror holds after it was made trustworthy, or
    /// `None` when it has none. A mirror that cannot be read or parsed is
    /// replaced behind a fresh watermark, exactly as
    /// `ensureCodevalancheSessionRevocationStoreIntegrity` repairs it.
    pub fn ensure_integrity(&self, now_ms: i64) -> Result<Option<i64>, &'static str> {
        let Some(path) = self.mirror_path() else { return Ok(None) };
        let _writer = self.mirror.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        match read_mirror(&path) {
            Mirror::Absent => Ok(None),
            Mirror::Loaded { watermark, .. } => Ok(watermark),
            Mirror::Failed => {
                write_mirror(&path, &Map::new(), Some(now_ms))
                    .map_err(|_| "session_revocation_store_unavailable")?;
                Ok(Some(now_ms))
            }
        }
    }

    /// `revokeCodevalancheSessionToken`: `Ok(true)` once the revocation is
    /// durable, `Ok(true)` with nothing to write for a token that carries no
    /// live capability, `Ok(false)` when the durable commit failed.
    pub fn revoke_token(&self, token: &str, now_ms: i64) -> bool {
        let Some(verified) = self.verify(token, now_ms) else { return true };
        let user_id = verified.claims.get("userId").and_then(Value::as_str).unwrap_or("");
        self.revoke_jti(user_id, &verified.jti, verified.expires_at_ms, now_ms)
    }

    /// `revokeCodevalancheSessionJti`, merged into what is on disk now so a
    /// revocation another writer committed is never dropped.
    pub fn revoke_jti(&self, user_id: &str, jti: &str, expires_at_ms: i64, now_ms: i64) -> bool {
        if user_id.is_empty() || jti.is_empty() {
            return false;
        }
        let Some(path) = self.mirror_path() else { return true };
        let _writer = self.mirror.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (mut entries, watermark) = match read_mirror(&path) {
            Mirror::Absent => (Map::new(), None),
            Mirror::Loaded { entries, watermark } => (entries, watermark),
            Mirror::Failed => (Map::new(), Some(now_ms)),
        };
        entries.retain(|_, expires| expires.as_f64().is_some_and(|at| at.is_finite() && at > now_ms as f64));
        entries.insert(format!("{user_id}:{jti}"), json!(expires_at_ms));
        write_mirror(&path, &entries, watermark).is_ok()
    }
}

enum Mirror {
    Absent,
    Loaded { entries: Map<String, Value>, watermark: Option<i64> },
    Failed,
}

fn read_mirror(path: &Path) -> Mirror {
    let bytes = match fs::metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Mirror::Absent,
        Err(_) => return Mirror::Failed,
        Ok(meta) if meta.len() > MAX_MIRROR_BYTES => return Mirror::Failed,
        Ok(_) => match fs::read(path) {
            Ok(bytes) => bytes,
            Err(_) => return Mirror::Failed,
        },
    };
    let Ok(Value::Object(mut mirror)) = serde_json::from_slice::<Value>(&bytes) else {
        return Mirror::Failed;
    };
    let version = mirror.get("version").and_then(Value::as_f64);
    if !matches!(version, Some(v) if v == 1.0 || v == 2.0) {
        return Mirror::Failed;
    }
    let Some(Value::Object(entries)) = mirror.remove("revocations") else {
        return Mirror::Failed;
    };
    let watermark = match mirror.get("integrityResetAtMs") {
        _ if version == Some(1.0) => None,
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => number.as_f64().map(|at| at as i64),
        Some(_) => return Mirror::Failed,
    };
    Mirror::Loaded { entries, watermark }
}

/// Node's `persistRevocations`: a private temporary file renamed over the mirror.
fn write_mirror(path: &Path, entries: &Map<String, Value>, watermark: Option<i64>) -> std::io::Result<()> {
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let text = serde_json::to_vec(&json!({
        "version": 2,
        "revocations": entries,
        "integrityResetAtMs": watermark,
    }))?;
    codevalanche_fs_journal::atomic::replace_private_file(path, &text).map_err(std::io::Error::other)
}
