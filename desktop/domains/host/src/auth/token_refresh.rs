//! Map transient exchange failures only for the refresh flow.

use super::{Discovery, OidcBroker, OidcConfig, OidcFailure, OidcTokens};

impl OidcBroker<'_> {
    pub(super) fn refresh(
        &self,
        config: &OidcConfig,
        discovery: &Discovery,
        refresh: &str,
    ) -> Result<OidcTokens, OidcFailure> {
        self.tokens(
            discovery,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh),
                ("client_id", &config.client_id),
            ],
        )
        .map_err(|mut error| {
            // Only an answer about the token itself ends the sign-in (`tokens`
            // names it `invalid_grant`). A redirect, a page that is not JSON or
            // an answer cut short comes from a network in between, not from the
            // account service: the saved sign-in stays and is tried again.
            if error.reason == "exchange_invalid" && error.status == 503 {
                error.reason = "idp_unavailable".into();
            }
            error
        })
    }
}
