//! L5h: `resolveCodexLocalCacheAuthority` (`codexCliRunAdmissionPolicy.ts`). The
//! identity a managed local Codex run's prefix-cache affinity is bound to: the
//! signed-in session's claims AND the run's own policy session. Without every
//! piece there is no authority, and the run keeps the v2 home with no
//! affinity. Pure; the claims come from whoever holds the active session.
use super::codex_managed::CacheAuthority;
use codevalanche_ai_connections::trim_ecma;
use serde_json::{json, Value};

/// The claims of the active session (`session.claims`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionClaims {
    pub tenant_id: String,
    pub user_id: String,
    pub source: String,
    pub provider: String,
    pub idp_session_id: Option<String>,
}

/// `policy_session` is the run's `policyContext.session`, when it has one.
pub fn resolve(claims: Option<&SessionClaims>, policy_session: Option<&Value>, connection_id: &str) -> Option<CacheAuthority> {
    let trimmed = |value: &str| trim_ecma(value).to_owned();
    let tenant_id = claims.map(|c| trimmed(&c.tenant_id)).unwrap_or_default();
    let user_id = claims.map(|c| trimmed(&c.user_id)).unwrap_or_default();
    let identity_source = claims.map(|c| trimmed(&c.source)).unwrap_or_default();
    let identity_provider = claims.map(|c| trimmed(&c.provider)).unwrap_or_default();
    let idp_session_id = claims.and_then(|c| c.idp_session_id.as_deref()).map(trimmed).unwrap_or_default();
    let text = |key: &str| policy_session.and_then(|s| s.get(key)).and_then(Value::as_str).map(trimmed).unwrap_or_default();
    let (policy_session_id, account_id) = (text("id"), text("accountId"));
    let connection_id = trimmed(connection_id);
    if policy_session.and_then(|s| s.get("signedIn")) != Some(&Value::Bool(true))
        || tenant_id.is_empty()
        || user_id.is_empty()
        || identity_source.is_empty()
        || identity_provider.is_empty()
        || (idp_session_id.is_empty() && policy_session_id.is_empty())
        || account_id.is_empty()
        || connection_id.is_empty()
    {
        return None;
    }
    let part = |id: &str| if id.is_empty() { Value::Null } else { json!(id) };
    Some(CacheAuthority {
        tenant_id,
        user_id,
        identity_source,
        identity_provider,
        session_id: codevalanche_projects::fs::json_stringify(&json!([part(&idp_session_id), part(&policy_session_id)]), false),
        account_id,
        connection_id,
    })
}
