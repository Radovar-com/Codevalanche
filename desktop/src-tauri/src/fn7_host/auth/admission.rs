//! Offline and online (Supabase) admission, grant redemption and the session
//! cookie, as `oidcAdmission.ts`, `oidc/session/route.ts` and
//! `sessionCookie.ts` answer them.
use super::{
    custody::{codes, js_trim, Admitted, SupabaseCustody},
    id_token, local_profile,
    store::{account_tenant_id, iso_ms, parse_ms, session_from_grant, GrantPayload},
    AccountAuthority,
};
use crate::proxy::policy;
use http::HeaderMap;
use serde_json::{json, Value};

const CLOCK_SKEW_MS: i64 = 5 * 60 * 1000;
const GRANT_CODE_MAX_LENGTH: usize = 512;

/// A JSON answer: status and body.
pub type Answer = (u16, Value);

const ADMIT_WINDOW_MS: i64 = 60_000;
/// `auth.oidc.admit`'s per-caller ceiling. Without a trusted proxy every
/// caller is the one `untrusted-origin` bucket, so the route ceiling (120)
/// never binds first.
const ADMIT_PER_CALLER: u32 = 20;

/// `checkCodevalancheAuthRateLimit("auth.oidc.admit")` for the admissions
/// answered here: a fixed window, one bucket.
#[derive(Default)]
pub struct AdmitLimiter(std::sync::Mutex<Option<(i64, u32)>>);

impl AdmitLimiter {
    /// `Err(retry_after_seconds)` once the window's budget is spent.
    pub fn take(&self, now_ms: i64) -> Result<(), i64> {
        let mut window = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match window.as_mut() {
            Some((started, count)) if now_ms - *started < ADMIT_WINDOW_MS => {
                if *count >= ADMIT_PER_CALLER {
                    return Err(((ADMIT_WINDOW_MS - (now_ms - *started)) as f64 / 1000.0).ceil().max(1.0) as i64);
                }
                *count += 1;
            }
            _ => *window = Some((now_ms, 1)),
        }
        Ok(())
    }
}

/// `codevalancheAuthRateLimitResponse`'s body.
pub fn rate_limited_body() -> Value {
    json!({"ok": false, "error": "too_many_requests", "errorInfo": {
        "code": "too_many_requests", "area": "limits", "messageKey": "errors.limits.exceeded", "retryable": true,
    }})
}

fn refusal(status: u16, reason: &str) -> Answer {
    (status, json!({"ok": false, "reason": reason}))
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    !left.is_empty()
        && left.len() == right.len()
        && left.bytes().zip(right.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// `verifyCodevalancheDesktopAdmissionAuth`: both per-launch secrets.
pub fn verify_admission(authority: &AccountAuthority, headers: &HeaderMap) -> Result<(), Answer> {
    let config = &authority.config;
    if config.launch_token.is_empty() || config.admission_secret.is_empty() {
        return Err(refusal(503, "admission_unconfigured"));
    }
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(|value| value.trim().to_owned())
            .unwrap_or_default()
    };
    if !constant_time_eq(&header(policy::LAUNCH_TOKEN_HEADER), &config.launch_token)
        || !constant_time_eq(&header(policy::ADMISSION_HEADER), &config.admission_secret)
    {
        return Err(refusal(403, "admission_rejected"));
    }
    Ok(())
}

fn text(value: &Value) -> Option<&str> {
    value.as_str()
}

fn nullable(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_owned)
}

/// Which arm of `admitCodevalancheOidcLogin` a body selects: the offline arm
/// is the shell's, every other one belongs to the online account authority.
pub fn is_offline_request(body: &Value) -> bool {
    body.get("mode").and_then(Value::as_str) == Some("offline")
}

fn verified_snapshot_time(authority: &AccountAuthority, snapshot: &Value) -> Option<i64> {
    let raw_roles = snapshot.get("roles").and_then(Value::as_array);
    let seal = snapshot.get("offlineSeal").and_then(text).unwrap_or("");
    let sealed_at = snapshot.get("offlineSealedAt").and_then(text).unwrap_or("");
    let sealed_at_ms = parse_ms(sealed_at);
    let all_text_roles = raw_roles.is_some_and(|roles| roles.iter().all(Value::is_string));
    let sealed = match (sealed_at_ms, snapshot.get("sub").and_then(text)) {
        (Some(_), Some(sub)) if !seal.is_empty() && all_text_roles => {
            let raw: Vec<String> = raw_roles.into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
            let as_text = |key: &str| match snapshot.get(key) {
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
                None => "undefined".into(),
            };
            let expected = authority.store.offline_seal(
                sub,
                &as_text("userId"),
                &as_text("tenantId"),
                &as_text("issuer"),
                &raw,
                snapshot.get("displayName").and_then(text),
                snapshot.get("email").and_then(text),
                snapshot.get("avatarUrl").and_then(text),
                sealed_at,
            );
            authority.store.seal_matches(seal, &expected)
        }
        _ => false,
    };
    sealed_at_ms.filter(|_| sealed)
}

/// `admitOffline`: only a snapshot an online admission sealed, inside the
/// grace window server policy allows, becomes a one-minute grant.
pub fn admit_offline(authority: &AccountAuthority, body: &Value, now_ms: i64) -> Answer {
    if !authority.config.accounts_oidc {
        return refusal(404, "accounts_mode_disabled");
    }
    let empty = json!({});
    let snapshot = body.get("snapshot").filter(|value| value.is_object()).unwrap_or(&empty);
    let field = |key: &str| snapshot.get(key).and_then(text).map(str::trim).unwrap_or("");
    let (user_id, tenant_id, issuer) = (field("userId"), field("tenantId"), field("issuer"));
    let raw_roles = snapshot.get("roles").and_then(Value::as_array);
    let roles: Vec<String> = raw_roles
        .map(|roles| roles.iter().filter_map(Value::as_str).filter(|r| !r.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    let last_online = snapshot.get("lastOnlineAuthAt").and_then(text).and_then(parse_ms);
    let (Some(last_online), false) = (last_online, user_id.is_empty() || tenant_id.is_empty() || issuer.is_empty() || roles.is_empty()) else {
        return refusal(400, "offline_snapshot_invalid");
    };
    let Some(sealed_at_ms) = verified_snapshot_time(authority, snapshot) else {
        return refusal(403, "offline_snapshot_unsealed");
    };
    if last_online > now_ms + CLOCK_SKEW_MS || sealed_at_ms > now_ms + CLOCK_SKEW_MS {
        return refusal(403, "offline_checkpoint_invalid");
    }
    let checkpoint = last_online.min(sealed_at_ms);
    let policy_until = checkpoint as f64 + authority.config.offline_grace_days * 24.0 * 60.0 * 60.0 * 1000.0;
    let requested = body.get("offlineGraceUntil").and_then(text).and_then(parse_ms);
    let until = requested.map_or(policy_until, |asked| (asked as f64).min(policy_until));
    if until <= now_ms as f64 {
        return refusal(403, "offline_grace_expired");
    }
    let Some(offline_grace_until) = iso_ms(until.floor() as i64) else {
        return refusal(403, "offline_grace_expired");
    };
    let payload = GrantPayload {
        user_id: user_id.into(),
        tenant_id: tenant_id.into(),
        display_name: nullable(snapshot.get("displayName")).map_or(Value::Null, Value::String),
        email: nullable(snapshot.get("email")),
        avatar_url: nullable(snapshot.get("avatarUrl")),
        roles: roles.clone(),
        issuer: issuer.into(),
        source: "codevalanche-account-offline",
        source_version: None,
        idp_session_id: None,
        offline_grace_until: Some(offline_grace_until.clone()),
    };
    let user = json!({
        "userId": user_id, "tenantId": tenant_id,
        "displayName": payload.display_name, "email": payload.email,
        "avatarUrl": payload.avatar_url, "roles": roles, "issuer": issuer, "created": false,
    });
    let grant_code = authority.store.create_grant(payload, now_ms.max(0) as u64);
    (200, json!({"ok": true, "grantCode": grant_code, "offlineGraceUntil": offline_grace_until, "user": user}))
}

/// The online arms `admitOnline` answers for the Supabase backend, over the
/// shell's custody (present, or the caller relays). The ID token is read for
/// who it names; the custody asks Supabase about the session behind it.
/// `clock` is read once the credential is admitted, as Node reads it then.
pub fn admit_online(custody: &SupabaseCustody, authority: &AccountAuthority, body: &Value, clock: &dyn Fn() -> i64) -> Answer {
    admit_online_with_snapshot(custody, authority, body, clock, None)
}

/// Only the native vault supplies this separate argument. HTTP fields cannot
/// provide a fallback profile, and no profile data participates in admission.
pub(crate) fn admit_online_with_snapshot(
    custody: &SupabaseCustody, authority: &AccountAuthority, body: &Value,
    clock: &dyn Fn() -> i64, snapshot: Option<&Value>,
) -> Answer {
    if !authority.config.accounts_oidc {
        return refusal(404, "accounts_mode_disabled");
    }
    let text = |key: &str| body.get(key).and_then(Value::as_str);
    let id_token = text("idToken").unwrap_or("");
    // An interactive login is bound to its nonce, a refresh to the subject of
    // the account it renews.
    let refresh = text("flow") == Some("refresh");
    let expected_nonce = text("expectedNonce").unwrap_or("");
    let expected_subject = text("expectedSubject").map(js_trim).unwrap_or("");
    let refresh_reference = text("refreshReference").map(js_trim).unwrap_or("");
    if refresh && id_token.is_empty() && !refresh_reference.is_empty() && !expected_subject.is_empty() {
        // The broker parked the renewed access token under a one-shot reference.
        let issuer = authority.config.value("CODEVALANCHE_OIDC_ISSUER_URL").unwrap_or("");
        let admitted = custody.admit_refresh(refresh_reference, expected_subject);
        let prior = snapshot.filter(|s| {
            admitted.is_ok() && !issuer.is_empty()
                && s["sub"] == expected_subject && s["userId"] == expected_subject
                && s["tenantId"] == account_tenant_id(expected_subject)
                && s["issuer"].as_str().is_some_and(|old| id_token::normalize_issuer(old) == id_token::normalize_issuer(issuer))
                && verified_snapshot_time(authority, s).is_some()
        });
        let name = prior.and_then(|s| s.get("displayName")).and_then(Value::as_str)
            .map_or(Value::Null, |v| Value::String(v.to_owned()));
        let avatar = prior.and_then(|s| s.get("avatarUrl")).and_then(Value::as_str).map(str::to_owned);
        return online_grant(authority, admitted, expected_subject, name, avatar, issuer, clock);
    }
    if id_token.is_empty() || (!refresh && expected_nonce.is_empty()) || (refresh && expected_subject.is_empty()) {
        return refusal(400, "admission_request_invalid");
    }
    let issuer = id_token::normalize_issuer(authority.config.value("CODEVALANCHE_OIDC_ISSUER_URL").unwrap_or(""));
    let Ok(claims) = id_token::read_claims(id_token, (!refresh).then_some(expected_nonce), &issuer) else {
        return refusal(401, "id_token_rejected");
    };
    if refresh && claims.sub != expected_subject {
        // A renewed credential naming another person is never a silent switch.
        return refusal(401, "subject_mismatch");
    }
    let display_name = claims.display_name.clone().map_or(Value::Null, Value::String);
    let admitted = custody.admit_identity(id_token, &claims.sub);
    online_grant(authority, admitted, &claims.sub, display_name, claims.avatar_url.clone(), &claims.issuer, clock)
}

/// `remote.user.display_name || fallback`: JavaScript truthiness.
fn truthy_or(value: Option<&Value>, fallback: Value) -> Value {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => fallback,
        Some(Value::String(text)) if text.is_empty() => fallback,
        Some(Value::Number(number)) if number.as_f64().is_some_and(|n| n == 0.0 || n.is_nan()) => fallback,
        Some(other) => other.clone(),
    }
}

/// The grant `createCodevalancheLoginGrant` holds for an admitted online
/// session, and the sealed `user` the shell will store for offline use.
fn online_grant(
    authority: &AccountAuthority,
    admitted: Result<Admitted, &'static str>,
    subject: &str,
    fallback_name: Value,
    avatar_url: Option<String>,
    issuer: &str,
    clock: &dyn Fn() -> i64,
) -> Answer {
    let Admitted { user: remote, reference } = match admitted {
        Ok(admitted) => admitted,
        Err(reason @ (codes::SESSION_REVOKED | codes::SUBJECT_MISMATCH | codes::EMAIL_VERIFICATION_REQUIRED | codes::ACCESS_TOKEN_MISSING)) => {
            return refusal(401, reason)
        }
        Err(_) => return refusal(503, codes::STATUS_UNAVAILABLE),
    };
    // The custody admitted only a user with a string email and session id.
    let field = |key: &str| remote.get(key).and_then(Value::as_str).map(str::to_owned);
    let payload = GrantPayload {
        user_id: subject.to_owned(),
        tenant_id: account_tenant_id(subject),
        display_name: truthy_or(remote.get("display_name"), fallback_name),
        email: field("email"),
        avatar_url,
        roles: vec!["owner".into()],
        issuer: issuer.to_owned(),
        source: "supabase-account",
        source_version: Some(reference),
        idp_session_id: field("session_id"),
        offline_grace_until: None,
    };
    let now_ms = clock();
    let sealed_at = iso_ms(now_ms).unwrap_or_default();
    let seal = authority.store.offline_seal(
        subject,
        &payload.user_id,
        &payload.tenant_id,
        &payload.issuer,
        &payload.roles,
        payload.display_name.as_str(),
        payload.email.as_deref(),
        payload.avatar_url.as_deref(),
        &sealed_at,
    );
    let user = json!({
        "userId": payload.user_id, "tenantId": payload.tenant_id, "displayName": payload.display_name,
        "email": payload.email, "avatarUrl": payload.avatar_url, "roles": payload.roles, "issuer": payload.issuer,
        "source": payload.source, "sourceVersion": payload.source_version, "idpSessionId": payload.idp_session_id,
        "subject": subject, "created": false, "offlineSeal": seal, "offlineSealedAt": sealed_at,
    });
    let grant_code = authority.store.create_grant(payload, now_ms.max(0) as u64);
    (200, json!({"ok": true, "grantCode": grant_code, "user": user}))
}

/// `classifyCodevalancheSessionVerificationFailure`'s definitive answers: an
/// expiry, a revocation, a missing account step or an unreadable answer.
/// Anything else is an unavailability.
pub fn verification_failure_is_definitive(reason: &str) -> bool {
    matches!(
        reason,
        "account_session_expired" | "identity-session-expired" | "session_expired"
            | "account_session_revoked" | "session_revoked" | "account_inactive" | "sign_in_required"
            | "subject_mismatch" | "identity_link_required" | "email_verification_required"
            | "account_response_invalid" | "account_access_token_missing"
    )
}

/// The issued session: the JSON answer and the cookie to hand the jar.
pub struct Issued {
    pub body: Value,
    pub set_cookie: String,
}

/// Why a grant code is not this authority's to redeem: Node's grant store
/// may hold it, so the caller relays. Every other refusal is an answer.
pub const GRANT_NOT_HELD: &str = "fn7_auth_grant_not_held";

/// The grant code a body names, or the answer Node gives a malformed one.
pub fn grant_code(body: &Value) -> Result<&str, Answer> {
    match body.get("grantCode") {
        Some(Value::String(code)) if !code.is_empty() && code.encode_utf16().count() <= GRANT_CODE_MAX_LENGTH => Ok(code),
        Some(Value::String(code)) if !code.is_empty() => Err(refusal(400, "grant_invalid")),
        _ => Err(refusal(400, "grant_missing")),
    }
}

/// A refused redemption and whether Node marks it `no-store`: only a refusal
/// after the grant was consumed.
pub type Refusal = (Answer, bool);

/// `oidc/session` for a grant this authority holds: peek, build, (for an
/// online account) verify, consume, sign. `Err(Ok(..))` is an answer;
/// `Err(Err(GRANT_NOT_HELD))` relays.
pub fn redeem_grant(authority: &AccountAuthority, code: &str, now_ms: i64) -> Result<Issued, Result<Refusal, &'static str>> {
    if !authority.config.accounts_oidc {
        return Err(Ok((refusal(404, "accounts_mode_disabled"), false)));
    }
    if authority.store.ensure_integrity(now_ms).is_err() {
        return Err(Ok((refusal(503, "session_revocation_store_unavailable"), false)));
    }
    let now = now_ms.max(0) as u64;
    let preview = authority.store.peek_grant(code, now).ok_or(Err(GRANT_NOT_HELD))?;
    if session_from_grant(&preview, now_ms).is_err() {
        return Err(Ok((refusal(403, "offline_grace_expired"), false)));
    }
    // An online account's grant is redeemed only while the account service
    // still confirms its session (`verifySupabaseDesktopSession`); a service
    // that did not answer is an unavailability, never a revocation.
    if preview.source == "supabase-account" {
        let verified = match &authority.custody {
            Some(custody) => custody.verify(preview.source_version.as_deref(), &preview.user_id).map(|_| ()),
            None => Err(codes::STATUS_UNAVAILABLE),
        };
        if let Err(reason) = verified {
            return Err(Ok((
                match verification_failure_is_definitive(reason) {
                    true => refusal(401, "account_session_revoked"),
                    false => refusal(503, codes::STATUS_UNAVAILABLE),
                },
                false,
            )));
        }
    }
    let payload = authority.store.consume_grant(code, now).ok_or(Ok((refusal(401, "grant_invalid"), false)))?;
    let mut session = session_from_grant(&payload, now_ms).map_err(|_| Ok((refusal(403, "offline_grace_expired"), true)))?;
    local_profile::open_local_partition(authority, &mut session.claims);
    let token = authority
        .store
        .sign(&session.claims, now_ms)
        .map_err(|_| Ok((refusal(403, "offline_grace_expired"), true)))?;
    let claims = &session.claims;
    let body = json!({
        "ok": true,
        "session": {
            "userId": claims["userId"], "tenantId": claims["tenantId"],
            "displayName": claims["displayName"], "email": claims["email"],
            "avatarUrl": claims["avatarUrl"], "source": claims["source"],
            "expiresAt": claims["expiresAt"],
        }
    });
    Ok(Issued {
        body,
        set_cookie: session_cookie(&token, Some(session.max_age_seconds), now_ms, authority.config.secure_cookie),
    })
}

/// `Date.prototype.toUTCString`.
pub(super) fn utc_string(epoch_ms: i64) -> String {
    let Ok(at) = time::OffsetDateTime::from_unix_timestamp(epoch_ms.div_euclid(1000)) else {
        return String::new();
    };
    let format = time::format_description::parse_borrowed::<2>(
        "[weekday repr:short], [day] [month repr:short] [year] [hour]:[minute]:[second] GMT",
    )
    .expect("static format");
    at.format(&format).unwrap_or_default()
}

/// What Next's `response.cookies.set(codevalanche_session, value,
/// buildCodevalancheSessionCookieOptions({maxAge}))` writes: a positive
/// `maxAge` also sets `Expires`, a zero one does not.
pub fn session_cookie(value: &str, max_age: Option<u64>, now_ms: i64, secure: bool) -> String {
    let mut attributes = vec!["Path=/".to_owned()];
    if let Some(age) = max_age.filter(|age| *age > 0) {
        attributes.push(format!("Expires={}", utc_string(now_ms.saturating_add(age as i64 * 1000))));
    }
    if let Some(age) = max_age {
        attributes.push(format!("Max-Age={age}"));
    }
    if secure {
        attributes.push("Secure".into());
    }
    attributes.push("HttpOnly".into());
    attributes.push("SameSite=lax".into());
    format!("{}={}; {}", policy::SESSION_COOKIE_NAME, value, attributes.join("; "))
}
