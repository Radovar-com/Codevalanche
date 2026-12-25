//! The account backend's broker, in process (FN-7).
//!
//! The OIDC protocol steps, the offline admission, the online (Supabase)
//! admissions over the shell's custody and ID-token verifier, the redemption
//! of the grants they create and sign-out of the sessions it can revoke are
//! answered by the shell's account authority (`fn7_auth`) without any HTTP.
//! Missing native configuration or custody is a local refusal. Account
//! operations never wake or contact a legacy runtime.
use super::{
    account_session_renewal::RenewalGrantReceipts, broker_configuration, Admission,
    AuthorizationPlan, BrokerConfiguration, OidcBrokerClient, OidcTokens, SidecarOidcBrokerClient,
};
use crate::fn7_auth::{admission as native_admission, AccountAuthority};
use crate::proxy::cookies::{self, SessionCookieJar};
use serde_json::{json, Value};
use std::sync::Arc;

pub struct NativeOidcBrokerClient {
    authority: Arc<AccountAuthority>,
    jar: Arc<SessionCookieJar>,
    renewal_grants: RenewalGrantReceipts,
    observed_loss: std::sync::Mutex<Option<String>>,
}

impl NativeOidcBrokerClient {
    pub fn connect(
        authority: Arc<AccountAuthority>,
        _sidecar_origin: String,
        _launch_token: String,
        _admission_secret: String,
        jar: Arc<SessionCookieJar>,
    ) -> Result<(BrokerConfiguration, Arc<Self>), String> {
        let client = Arc::new(Self {
            authority,
            jar,
            renewal_grants: RenewalGrantReceipts::default(),
            observed_loss: std::sync::Mutex::new(None),
        });
        let body = client.broker(json!({"action": "config"}))?;
        Ok((broker_configuration(&body)?, client))
    }

    fn broker(&self, request: Value) -> Result<Value, String> {
        let reply = self.authority.broker.execute(&request, cookies::now_ms()).ok_or_else(|| {
            let action = request.get("action").and_then(Value::as_str).unwrap_or("");
            if crate::fn7_auth::broker::needs_custody(action, self.authority.config.supabase)
                && !self.authority.broker.native_custody {
                "account_custody_unavailable".to_owned()
            } else {
                "account_auth_native_broker_unavailable".to_owned()
            }
        })?;
        settle(reply.status, reply.body)
    }

    fn plan(body: &Value) -> Result<AuthorizationPlan, String> {
        let text = |key: &str| {
            body.get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| "account_auth_broker_invalid_response".to_owned())
        };
        Ok(AuthorizationPlan {
            url: SidecarOidcBrokerClient::public_url(body, "url")?,
            state: text("state")?,
            nonce: text("nonce")?,
            code_verifier: text("codeVerifier")?,
        })
    }

    /// The source of the session the jar holds, when this authority signed it.
    fn jar_source(&self) -> Option<String> {
        let now = cookies::now_ms();
        let (cookie, _, _) = self.jar.native_snapshot(now)?;
        let verified = self.authority.store.verify(&cookie, now as i64)?;
        verified.claims.get("source").and_then(Value::as_str).map(str::to_owned)
    }

    /// Admit using the shell's custody and trusted account service.
    fn admit_online(
        &self,
        request: Value,
        renewal: bool,
    ) -> Result<Admission, String> {
        self.admit_with_snapshot(request, renewal, None)
    }

    fn admit_with_snapshot(
        &self, request: Value, renewal: bool, snapshot: Option<&Value>,
    ) -> Result<Admission, String> {
        let authority = &*self.authority;
        let Some(custody) = &authority.custody else {
            return Err("account_custody_unavailable".to_owned());
        };
        if !authority.config.supabase {
            return Err("account_service_unconfigured".to_owned());
        }
        // The route's ceiling, as for the offline arm.
        if authority.admit_limit.take(cookies::now_ms() as i64).is_err() {
            return Err("account_auth_broker_failed".to_owned());
        }
        let (status, body) = native_admission::admit_online_with_snapshot(
            custody, authority, &request, &|| cookies::now_ms() as i64, snapshot,
        );
        let admission = SidecarOidcBrokerClient::admission(&settle(status, body)?)?;
        if renewal {
            self.renewal_grants.remember(&admission.grant_code);
        }
        Ok(admission)
    }

    /// Cleanup claims from a signature-valid, unexpired local cookie. A
    /// revoked cookie still identifies the custody entry to withdraw; this
    /// helper never admits or renews that session.
    fn jar_online_session(&self) -> Option<(Option<String>, String)> {
        let now = cookies::now_ms();
        let (cookie, _, _) = self.jar.native_snapshot(now)?;
        let verified = self.authority.store.verify(&cookie, now as i64)?;
        let user_id = crate::fn7_auth::local_profile::account_subject(&verified.claims)?.to_owned();
        let reference = verified.claims.get("sourceVersion").and_then(Value::as_str).map(str::to_owned);
        Some((reference, user_id))
    }
}

/// The success body, or the stable reason a refusal carries (as the HTTP client reads it).
fn settle(status: u16, body: Value) -> Result<Value, String> {
    if (200..300).contains(&status) && body.get("ok") == Some(&json!(true)) {
        return Ok(body);
    }
    Err(body
        .get("reason")
        .and_then(Value::as_str)
        .filter(|reason| super::valid_error_code(reason))
        .unwrap_or("account_auth_broker_failed")
        .to_owned())
}

impl OidcBrokerClient for NativeOidcBrokerClient {
    fn take_session_loss(&self) -> bool {
        let Some(custody) = &self.authority.custody else { return false; };
        let now = cookies::now_ms();
        let Some((cookie, _, _)) = self.jar.native_snapshot(now) else { return false; };
        let Some(verified) = self.authority.store.verify(&cookie, now as i64) else { return false; };
        let claims = &verified.claims;
        if claims.get("source").and_then(Value::as_str) != Some("supabase-account") { return false; }
        let Some(subject) = crate::fn7_auth::local_profile::account_subject(claims) else { return false; };
        let Some(reference) = claims.get("sourceVersion").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return false; };
        // A pending or transient recheck still has its entry. Never turn a
        // transport error into a revocation or start a recheck from this poll.
        if custody.entry(reference, subject).is_some() { return false; }
        let Ok(mut seen) = self.observed_loss.lock() else { return false; };
        if seen.as_deref() == Some(reference) { return false; }
        *seen = Some(reference.to_owned());
        true
    }

    fn begin(&self, mode: &str, redirect_uri: &str) -> Result<AuthorizationPlan, String> {
        Self::plan(&self.broker(json!({"action": "begin", "mode": mode, "redirectUri": redirect_uri}))?)
    }

    fn exchange(&self, code: &str, code_verifier: &str, redirect_uri: &str) -> Result<OidcTokens, String> {
        let request = json!({"action": "exchange", "code": code, "codeVerifier": code_verifier, "redirectUri": redirect_uri});
        SidecarOidcBrokerClient::tokens(&self.broker(request)?)
    }

    fn refresh(&self, refresh_token: &str) -> Result<OidcTokens, String> {
        SidecarOidcBrokerClient::tokens(&self.broker(json!({"action": "refresh", "refreshToken": refresh_token}))?)
    }

    fn admit_interactive(&self, id_token: &str, expected_nonce: &str) -> Result<Admission, String> {
        self.renewal_grants.clear();
        let request = json!({"mode": "online", "flow": "interactive", "idToken": id_token, "expectedNonce": expected_nonce});
        self.admit_online(request, false)
    }

    fn admit_refresh(&self, id_token: &str, expected_subject: &str) -> Result<Admission, String> {
        let request = json!({"mode": "online", "flow": "refresh", "idToken": id_token, "expectedSubject": expected_subject});
        self.admit_online(request, true)
    }

    fn admit_refresh_by_reference(&self, refresh_reference: &str, expected_subject: &str) -> Result<Admission, String> {
        let request = json!({"mode": "online", "flow": "refresh", "refreshReference": refresh_reference, "expectedSubject": expected_subject});
        self.admit_online(request, true)
    }

    fn admit_stored_reference(&self, reference: &str, subject: &str, snapshot: &Value) -> Result<Admission, String> {
        let request = json!({"mode": "online", "flow": "refresh", "refreshReference": reference, "expectedSubject": subject});
        self.admit_with_snapshot(request, true, Some(snapshot))
    }

    fn admit_offline(&self, snapshot: &Value, last_online_auth_at: &str) -> Result<Admission, String> {
        // The route's ceiling holds for the shell's own admissions too; its
        // 429 carries no reason, which the HTTP client reads as this one.
        if self.authority.admit_limit.take(cookies::now_ms() as i64).is_err() {
            return Err("account_auth_broker_failed".to_owned());
        }
        let mut snapshot = snapshot.clone();
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("lastOnlineAuthAt".to_owned(), json!(last_online_auth_at));
        }
        let request = json!({"mode": "offline", "snapshot": snapshot});
        let (status, body) = native_admission::admit_offline(&self.authority, &request, cookies::now_ms() as i64);
        let admission = SidecarOidcBrokerClient::admission(&settle(status, body)?)?;
        self.renewal_grants.remember(&admission.grant_code);
        Ok(admission)
    }

    fn establish_session(&self, grant_code: &str) -> Result<(), String> {
        let now = cookies::now_ms();
        if self.authority.store.peek_grant(grant_code, now).is_none() {
            return Err("grant_invalid".to_owned());
        }
        let renewal = self.renewal_grants.consume(grant_code);
        let issued = native_admission::redeem_grant(&self.authority, grant_code, now as i64).map_err(|refused| match refused {
            Ok(((_, body), _)) => settle(500, body).err().unwrap_or_default(),
            Err(reason) => reason.to_owned(),
        })?;
        let adopted = if renewal {
            self.jar.adopt_verified_renewal_cookie(&issued.set_cookie, cookies::now_ms())
        } else {
            self.jar.adopt_set_cookie(&issued.set_cookie, cookies::now_ms())
        };
        adopted.then_some(()).ok_or_else(|| "account_auth_broker_invalid_response".to_owned())
    }

    fn destroy_session(&self) -> Result<(), String> {
        self.renewal_grants.clear();
        if self.jar.native_snapshot(cookies::now_ms()).is_none() {
            // Nothing to revoke: the jar is already empty or expired.
            self.jar.clear();
            return Ok(());
        }
        let source = self.jar_source();
        let online = source.as_deref() == Some("supabase-account");
        // Withdraw an online credential only after verifying its local cookie.
        let signed_out = match (online, &self.authority.custody) {
            (true, Some(custody)) => Some((custody, self.jar_online_session())),
            _ => None,
        };
        // The same fence the HTTP sign-out holds: no native route admits the
        // value from before the revocation until the jar is reset.
        let fence = self.jar.fence_revocation();
        // `forgetSupabaseDesktopSession`: the credential withdrawn and the
        // web-remote owner cleared.
        if let Some((custody, Some((Some(reference), user_id)))) = &signed_out {
            if !reference.is_empty() {
                custody.sign_out(reference, user_id);
            }
        }
        let now = cookies::now_ms();
        if let Some((cookie, _, _)) = self.jar.native_snapshot(now) {
            if !self.authority.store.revoke_token(&cookie, now as i64) {
                crate::logging::warn("fn7_auth_revocation_not_durable", None);
            }
        }
        drop(fence);
        self.jar.clear();
        Ok(())
    }

    fn end_session_url(&self, id_token: &str) -> Result<Option<String>, String> {
        let body = self.broker(json!({"action": "endSession", "idToken": id_token}))?;
        match body.get("url") {
            Some(Value::Null) | None => Ok(None),
            Some(_) => SidecarOidcBrokerClient::public_url(&body, "url").map(Some),
        }
    }

    fn revoke_refresh(&self, refresh_token: &str) -> Result<(), String> {
        self.broker(json!({"action": "revoke", "refreshToken": refresh_token})).map(|_| ())
    }
}
