use crate::proxy::cookies::{
    SessionAuthority, SessionCookieJar, DEFAULT_REFRESH_BEFORE_MS, DEFAULT_SESSION_TTL_MS,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

/// The mutation lineage of the jar's current value.
fn lineage(jar: &SessionCookieJar, now: u64) -> Option<uuid::Uuid> {
    jar.current_bound(now).map(|(_, context)| context.mutation_id())
}

/// The exact cookie epoch of the jar's current value.
fn exact(jar: &SessionCookieJar, now: u64) -> Option<uuid::Uuid> {
    jar.current_bound(now).map(|(_, context)| context.opaque_id())
}

const SECRET: &str = "mutation-lineage-test-secret-stays-native-32bytes";
const NOW: u64 = 1_700_000_000_000;

fn claims(user: &str) -> Value {
    json!({"tenantId":"tenant-a","userId":user,"provider":"https://issuer.test","source":"codevalanche-account","expiresAt":OffsetDateTime::from_unix_timestamp_nanos(i128::from(NOW+60_000)*1_000_000).unwrap().format(&Rfc3339).unwrap()})
}
fn token(claims: Value, secret: &str) -> String {
    let payload = URL_SAFE_NO_PAD.encode(
        json!({"claims":claims,"jti":uuid::Uuid::new_v4().to_string(),"issuedAtMs":NOW})
            .to_string(),
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(payload.as_bytes());
    format!(
        "{payload}.{}",
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    )
}
fn jar() -> SessionCookieJar {
    SessionCookieJar::new(SessionAuthority::Accounts)
        .with_verified_mutation_renewals(SECRET.to_owned())
}
fn adopt(jar: &SessionCookieJar, token: &str) {
    assert!(jar
        .adopt_verified_renewal_cookie(&format!("codevalanche_session={token}; Max-Age=60"), NOW));
}

#[test]
fn authenticated_private_renewal_retains_only_mutation_lineage_and_never_exact_cookie_epoch() {
    let jar = jar();
    jar.adopt(token(claims("a"), SECRET), Some(NOW + 60_000));
    let before = lineage(&jar, NOW);
    let credential = exact(&jar, NOW);
    adopt(&jar, &token(claims("a"), SECRET));
    assert_eq!(lineage(&jar, NOW), before);
    assert_ne!(exact(&jar, NOW), credential);
    let mut offline = claims("a");
    offline["source"] = json!("codevalanche-account-offline");
    adopt(&jar, &token(offline, SECRET));
    assert_eq!(lineage(&jar, NOW), before);
}

#[test]
fn normal_adoption_same_bytes_rebind_logout_and_account_switch_never_resurrect_old_intent() {
    let jar = jar();
    let a = token(claims("a"), SECRET);
    jar.adopt(&a, Some(NOW + 60_000));
    let original = lineage(&jar, NOW);
    jar.adopt(&a, Some(NOW + 60_000));
    assert_ne!(lineage(&jar, NOW), original);
    let rebound = lineage(&jar, NOW);
    jar.adopt_set_cookie(&format!("codevalanche_session={a}; Max-Age=60"), NOW);
    assert_ne!(lineage(&jar, NOW), rebound);
    let before_clear = lineage(&jar, NOW);
    jar.clear();
    adopt(&jar, &a);
    assert_ne!(lineage(&jar, NOW), before_clear);
    let before_switch = lineage(&jar, NOW);
    adopt(&jar, &token(claims("b"), SECRET));
    let b = lineage(&jar, NOW);
    assert_ne!(b, before_switch);
    adopt(&jar, &a);
    assert_ne!(lineage(&jar, NOW), before_switch);
    assert_ne!(lineage(&jar, NOW), b);
    let before_delete = lineage(&jar, NOW);
    jar.adopt_set_cookie("codevalanche_session=; Max-Age=0", NOW);
    adopt(&jar, &a);
    assert_ne!(lineage(&jar, NOW), before_delete);
}

#[test]
fn unsigned_forged_expired_or_different_principal_cookies_cannot_retain_mutation_lineage() {
    let mut missing = claims("a");
    missing.as_object_mut().unwrap().remove("provider");
    let mut provider = claims("a");
    provider["provider"] = json!("https://different-issuer.test");
    let mut guest = claims("a");
    guest["source"] = json!("local-dev");
    let mut expired = claims("a");
    expired["expiresAt"] = json!("2020-01-01T00:00:00Z");
    let mut tenant = claims("a");
    tenant["tenantId"] = json!("different-tenant");
    for candidate in [
        "unsigned.payload".to_owned(),
        token(claims("a"), "different-signing-secret-32bytes"),
        token(missing, SECRET),
        token(provider, SECRET),
        token(guest, SECRET),
        token(expired, SECRET),
        token(tenant, SECRET),
    ] {
        let jar = jar();
        jar.adopt(token(claims("a"), SECRET), Some(NOW + 60_000));
        let before = lineage(&jar, NOW);
        adopt(&jar, &candidate);
        assert_ne!(lineage(&jar, NOW), before);
    }
    let jar = jar();
    jar.adopt(token(claims("a"), SECRET), Some(NOW));
    adopt(&jar, &token(claims("a"), SECRET));
    assert!(lineage(&jar, NOW).is_some());
}

#[test]
fn expired_context_and_flag_off_renewal_never_preserve_a_former_mutation_lineage() {
    let jar = jar();
    let a = token(claims("a"), SECRET);
    jar.adopt(&a, Some(NOW + 1));
    let old = lineage(&jar, NOW);
    assert!(lineage(&jar, NOW + 1).is_none());
    adopt(&jar, &a);
    assert_ne!(lineage(&jar, NOW), old);
    let legacy = SessionCookieJar::new(SessionAuthority::Accounts);
    legacy.adopt(&a, Some(NOW + 60_000));
    let old = lineage(&legacy, NOW);
    adopt(&legacy, &token(claims("a"), SECRET));
    assert_ne!(lineage(&legacy, NOW), old);
}

#[test]
fn local_guest_refresh_preserves_opt_in_intent_but_clear_and_expiry_revoke_it() {
    let jar = SessionCookieJar::new(SessionAuthority::local_owner(SECRET))
        .with_verified_mutation_renewals(SECRET.to_owned());
    let old = lineage(&jar, NOW);
    let credential = exact(&jar, NOW);
    let refresh = NOW + DEFAULT_SESSION_TTL_MS - DEFAULT_REFRESH_BEFORE_MS;
    assert_eq!(lineage(&jar, refresh), old);
    assert_ne!(exact(&jar, refresh), credential);
    jar.clear();
    assert_ne!(lineage(&jar, refresh), old);
    let old = lineage(&jar, refresh);
    assert_ne!(lineage(&jar, refresh + DEFAULT_SESSION_TTL_MS), old);
    assert!(
        !format!("{jar:?}").contains(SECRET),
        "native verifier secret leaked through Debug"
    );
}
