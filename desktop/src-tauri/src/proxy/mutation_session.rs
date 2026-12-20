//! A renewal may retain queued intent only within the same signed principal.
//! This proof changes no authentication decision: Node still verifies the fresh
//! session, revocation and authorization before admitting the queued request.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) struct MutationRenewalVerifier(String);

impl std::fmt::Debug for MutationRenewalVerifier {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("MutationRenewalVerifier(REDACTED)")
    }
}

#[derive(PartialEq, Eq)]
struct Principal {
    tenant: String,
    user: String,
    provider: String,
    namespace: &'static str,
}

impl MutationRenewalVerifier {
    pub(super) fn new(secret: String) -> Option<Self> {
        (secret.len() >= 32).then_some(Self(secret))
    }

    pub(super) fn same_principal(&self, previous: &str, renewed: &str, now_ms: u64) -> bool {
        let Some(previous) = self.principal(previous, now_ms) else {
            return false;
        };
        self.principal(renewed, now_ms).as_ref() == Some(&previous)
    }

    fn principal(&self, token: &str, now_ms: u64) -> Option<Principal> {
        if token.len() > 16_384 {
            return None;
        }
        let (payload, signature) = token.split_once('.')?;
        let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
        let mut mac = Hmac::<Sha256>::new_from_slice(self.0.as_bytes()).ok()?;
        mac.update(payload.as_bytes());
        mac.verify_slice(&signature).ok()?;
        let envelope: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
        let text = |row: &Value, key: &str, max: usize| {
            row.get(key)?
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= max)
                .map(str::to_owned)
        };
        text(&envelope, "jti", 256)?;
        let claims = envelope.get("claims")?.as_object()?;
        let claims = Value::Object(claims.clone());
        let expiry = OffsetDateTime::parse(claims.get("expiresAt")?.as_str()?, &Rfc3339).ok()?;
        if expiry.unix_timestamp_nanos() / 1_000_000 <= i128::from(now_ms) {
            return None;
        }
        // Online and offline account grants retain the same principal. Guest,
        // enterprise and proxy identities occupy separate signed namespaces.
        let namespace = match claims.get("source")?.as_str()? {
            "codevalanche-account" | "codevalanche-account-offline" | "supabase-account" => {
                "account"
            }
            "local-dev" => "guest",
            "enterprise-oidc" => "enterprise",
            "hmac-proxy" => "proxy",
            _ => return None,
        };
        Some(Principal {
            tenant: text(&claims, "tenantId", 256)?,
            user: text(&claims, "userId", 256)?,
            provider: text(&claims, "provider", 2_048)?,
            namespace,
        })
    }
}
