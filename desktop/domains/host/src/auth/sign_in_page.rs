//! The page a desktop sign-in opens first, and the answers that end a saved one.
use url::Url;

use super::{well_formed_url, AuthorizationRequest, OidcConfig, OidcFailure};

/// The product's own page carries the same request on to the provider and knows
/// whether the person asked for a new account, which the provider's own address
/// cannot say.
pub(super) fn opening(
    config: &OidcConfig,
    mode: &str,
    mut request: AuthorizationRequest,
) -> Result<AuthorizationRequest, OidcFailure> {
    if let (Some(start), "signin" | "signup") = (config.start_url.as_deref(), mode) {
        let mut url =
            well_formed_url(start).ok_or_else(|| OidcFailure::new(503, "oidc_operation_failed"))?;
        url.set_query(request.url.query());
        set_query(&mut url, "start", mode);
        request.url = url;
    }
    Ok(request)
}

/// The answers that say this grant is over. Any other refusal (a disabled
/// client, a wrong key, a moved endpoint) is about the service: it must not
/// sign everybody out of their saved account.
pub(super) fn names_a_dead_grant(code: &str) -> bool {
    matches!(
        code,
        "invalid_grant" | "refresh_token_not_found" | "refresh_token_already_used" | "session_not_found"
            | "session_expired" | "user_not_found" | "user_banned"
    )
}

pub(super) fn set_query(url: &mut Url, key: &str, value: &str) {
    let mut pairs = Vec::new();
    let mut replaced = false;
    for (k, v) in url.query_pairs() {
        if k == key {
            if !replaced {
                pairs.push((key.to_owned(), value.to_owned()));
                replaced = true;
            }
        } else {
            pairs.push((k.into_owned(), v.into_owned()));
        }
    }
    if !replaced {
        pairs.push((key.to_owned(), value.to_owned()));
    }
    url.query_pairs_mut().clear().extend_pairs(pairs);
}
