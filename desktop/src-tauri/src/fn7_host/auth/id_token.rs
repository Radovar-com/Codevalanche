//! The online account's ID token, read for who it names.
//!
//! The token arrives from the sign-in this app just ran with Supabase, over its
//! own TLS connection, and the account custody then asks Supabase itself about
//! the session behind it (`custody::admit_identity`). Fetching the provider's
//! discovery document and key set to check a signature a second time proved
//! nothing the custody does not already prove, and added ways to fail (the key
//! set unreachable, a rotated key, a clock a minute off). So the token is read,
//! not verified: its subject, its sign-in nonce when an interactive login must
//! match its own, and the few profile fields the grant carries.
use super::custody::js_trim;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{Map, Value};

pub const MAX_ID_TOKEN_BYTES: usize = 8 * 1024;

pub mod reasons {
    pub const MALFORMED: &str = "token_malformed";
    pub const NONCE_MISMATCH: &str = "token_nonce_mismatch";
    pub const SUBJECT_MISSING: &str = "token_subject_missing";
}
use reasons::*;

/// Who an ID token names.
#[derive(Clone, Debug, PartialEq)]
pub struct IdentityClaims {
    pub idp_session_id: Option<String>,
    pub sub: String,
    pub issuer: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
}

/// The configured issuer: trimmed, one trailing slash dropped.
pub fn normalize_issuer(raw: &str) -> String {
    let trimmed = js_trim(raw);
    trimmed.strip_suffix('/').unwrap_or(trimmed).to_owned()
}

/// A profile picture the grant may carry: an https address without credentials.
fn avatar_url(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    if text.encode_utf16().count() > 2_048 {
        return None;
    }
    let parsed = url::Url::parse(js_trim(text)).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some_and(|p| !p.is_empty()) {
        return None;
    }
    Some(parsed.to_string())
}

/// The claims of `id_token`. An interactive login passes the nonce it started
/// with; a refresh passes none. `issuer` is the configured one, used when the
/// token does not name its own.
pub fn read_claims(id_token: &str, expected_nonce: Option<&str>, issuer: &str) -> Result<IdentityClaims, &'static str> {
    if id_token.is_empty() || id_token.len() > MAX_ID_TOKEN_BYTES {
        return Err(MALFORMED);
    }
    let parts: Vec<&str> = id_token.split('.').collect();
    let [_, payload, _] = parts.as_slice() else { return Err(MALFORMED) };
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).map_err(|_| MALFORMED)?;
    let claims: Map<String, Value> = match serde_json::from_slice(&bytes) {
        Ok(Value::Object(claims)) => claims,
        _ => return Err(MALFORMED),
    };
    if let Some(expected) = expected_nonce.filter(|nonce| !nonce.is_empty()) {
        if claims.get("nonce").and_then(Value::as_str) != Some(expected) {
            return Err(NONCE_MISMATCH);
        }
    }
    let Some(sub) = claims.get("sub").and_then(Value::as_str).filter(|sub| !sub.is_empty()) else {
        return Err(SUBJECT_MISSING);
    };
    let text = |name: &str| claims.get(name).and_then(Value::as_str).map(str::to_owned);
    Ok(IdentityClaims {
        idp_session_id: text("sid").filter(|sid| sid.encode_utf16().count() <= 256),
        sub: sub.to_owned(),
        issuer: if issuer.is_empty() { text("iss").unwrap_or_default() } else { issuer.to_owned() },
        display_name: text("name").or_else(|| text("preferred_username")),
        avatar_url: avatar_url(claims.get("picture")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn token(payload: Value) -> String {
        format!("{}.{}.{}", URL_SAFE_NO_PAD.encode(r#"{"alg":"none"}"#), URL_SAFE_NO_PAD.encode(payload.to_string()), "signature")
    }

    #[test]
    fn the_token_names_its_subject_and_profile() {
        let claims = read_claims(
            &token(json!({"sub": "subject-0001", "nonce": "n-1", "name": "Ada", "picture": "https://example.com/a.png", "sid": "s-1", "iss": "https://issuer.example"})),
            Some("n-1"),
            "",
        )
        .unwrap();
        assert_eq!(claims.sub, "subject-0001");
        assert_eq!(claims.display_name.as_deref(), Some("Ada"));
        assert_eq!(claims.avatar_url.as_deref(), Some("https://example.com/a.png"));
        assert_eq!(claims.idp_session_id.as_deref(), Some("s-1"));
        assert_eq!(claims.issuer, "https://issuer.example");
        // The configured issuer wins when there is one; a refresh asks for no nonce.
        let refreshed = read_claims(&token(json!({"sub": "subject-0001", "preferred_username": "ada"})), None, "https://configured.example").unwrap();
        assert_eq!((refreshed.issuer.as_str(), refreshed.display_name.as_deref()), ("https://configured.example", Some("ada")));
    }

    #[test]
    fn a_login_must_carry_the_nonce_it_started_with() {
        let signed = token(json!({"sub": "subject-0001", "nonce": "other"}));
        assert_eq!(read_claims(&signed, Some("n-1"), ""), Err(NONCE_MISMATCH));
        assert!(read_claims(&signed, None, "").is_ok());
    }

    #[test]
    fn what_is_not_a_token_is_refused() {
        assert_eq!(read_claims("", None, ""), Err(MALFORMED));
        assert_eq!(read_claims("a.b", None, ""), Err(MALFORMED));
        assert_eq!(read_claims("a.!!!.c", None, ""), Err(MALFORMED));
        assert_eq!(read_claims(&token(json!(["sub"])), None, ""), Err(MALFORMED));
        assert_eq!(read_claims(&token(json!({"name": "no subject"})), None, ""), Err(SUBJECT_MISSING));
        assert_eq!(read_claims(&format!("a.{}.c", "x".repeat(MAX_ID_TOKEN_BYTES)), None, ""), Err(MALFORMED));
        // An unsafe picture is dropped, not trusted.
        let plain = read_claims(&token(json!({"sub": "subject-0001", "picture": "http://example.com/a.png"})), None, "").unwrap();
        assert_eq!(plain.avatar_url, None);
    }
}
