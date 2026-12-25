//! Why a Claude account binding was revoked.

/// M0-8: the reason a revoked account binding carries
/// (`native_account_credentials_stale` with `details.reason`), and nothing else.
pub(crate) fn account_revocation(error: &crate::AgentError) -> Option<&'static str> {
    if error.code != "native_account_credentials_stale" {
        return None;
    }
    let reason = error.details.as_ref()?.get("reason")?.as_str()?;
    ["account_changed", "credentials_missing", "account_unreadable"].into_iter().find(|known| *known == reason)
}

#[cfg(test)]
mod n10_m0_8_revocation_tests {
    use super::account_revocation;
    use crate::AgentError;
    #[test]
    fn only_a_revoked_account_binding_carries_a_reason_and_only_a_known_one() {
        let stale = |reason: serde_json::Value| {
            let mut error = AgentError::new(409, "native_account_credentials_stale", "native_account_credentials_stale");
            error.details = Some(serde_json::json!({ "reason": reason }));
            error
        };
        for reason in ["account_changed", "credentials_missing", "account_unreadable"] {
            assert_eq!(account_revocation(&stale(reason.into())), Some(reason));
        }
        assert_eq!(account_revocation(&stale("someone@example.com".into())), None);
        assert_eq!(account_revocation(&AgentError::new(409, "native_account_credentials_stale", "x")), None);
        assert_eq!(account_revocation(&AgentError::new(403, "revoked", "revoked")), None);
    }
}
