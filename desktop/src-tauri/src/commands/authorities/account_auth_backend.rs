use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::account_auth::{self, AuthorityBinding};
use super::account_auth::{
    AccountAuthBackend, AccountAuthCapabilities, AuthProgress, CancellationToken,
    RestoredOfflineSession,
};
use super::sidecar_http::{request_private_json, SidecarHttpError};
use crate::proxy::cookies::{self, SessionCookieJar};
#[path = "account_session_renewal.rs"]
mod account_session_renewal;
use account_session_renewal::RenewalGrantReceipts;
#[path = "account_auth_native_client.rs"]
pub mod native_client;

#[derive(Debug, Clone)]
pub struct BrokerConfiguration {
    pub capabilities: AccountAuthCapabilities,
    pub issuer_url: String,
    pub client_id: String,
    pub fixed_callback_port: Option<u16>,
}

#[derive(Debug, Clone)]
pub struct AuthorizationPlan {
    pub url: String,
    pub state: String,
    pub nonce: String,
    pub code_verifier: String,
}

#[derive(Debug, Clone)]
pub struct OidcTokens {
    /// Empty after a Supabase refresh: that grant carries no id_token. The
    /// renewed access token is then reachable through `refresh_reference`.
    pub id_token: String,
    pub refresh_token: String,
    pub expires_in_seconds: Option<u64>,
    /// One-shot handle the sidecar broker issued for a refresh without an
    /// id_token; admission redeems it against the account service.
    pub refresh_reference: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Admission {
    pub grant_code: String,
    pub user: Value,
    /// Present only for an offline-grace admission: the instant the sidecar
    /// settled on, after clamping whatever was asked for to operator policy.
    pub offline_grace_until: Option<String>,
    pub offline_unlimited: bool,
}

pub trait OidcBrokerClient: Send + Sync {
    fn begin(&self, mode: &str, redirect_uri: &str) -> Result<AuthorizationPlan, String>;
    fn exchange(
        &self,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OidcTokens, String>;
    fn refresh(&self, refresh_token: &str) -> Result<OidcTokens, String>;
    fn admit_interactive(&self, id_token: &str, expected_nonce: &str) -> Result<Admission, String>;
    fn admit_refresh(&self, id_token: &str, expected_subject: &str) -> Result<Admission, String>;
    /// Admit the identity the vault already holds, with NO network round trip.
    ///
    /// The sidecar checks the snapshot's checkpoint against operator policy and
    /// answers a grant capped to the remaining offline-grace window. This is
    /// what lets a boot show the account's Studio on its first paint instead of
    /// Guest: the online refresh below still runs, and replaces this session
    /// with a full one the moment it lands.
    fn admit_offline(
        &self,
        snapshot: &Value,
        last_online_auth_at: &str,
    ) -> Result<Admission, String> {
        let _ = (snapshot, last_online_auth_at);
        Err("offline_admission_unavailable".to_owned())
    }
    /// Admission for a refresh that produced no id_token (Supabase): the
    /// broker's one-shot reference stands in for the token.
    fn admit_refresh_by_reference(&self, refresh_reference: &str, expected_subject: &str) -> Result<Admission, String> {
        let _ = (refresh_reference, expected_subject);
        Err("exchange_invalid".to_owned())
    }
    fn establish_session(&self, grant_code: &str) -> Result<(), String>;
    fn destroy_session(&self) -> Result<(), String>;
    fn end_session_url(&self, id_token: &str) -> Result<Option<String>, String>;
    /// End a signed-out credential's session AT THE IDENTITY PROVIDER, so its
    /// refresh token can never renew again — on this machine or on any copy
    /// of the vault. An issuer without such an operation has nothing to do.
    fn revoke_refresh(&self, refresh_token: &str) -> Result<(), String> {
        let _ = refresh_token;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct StoredCredential {
    pub account_ref: String,
    pub refresh_token: String,
    pub id_token: Option<String>,
    pub identity_snapshot: Value,
    pub last_online_auth_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSignOut {
    pub id_token: Option<String>,
    pub credential_clear_required: bool,
}

pub trait CredentialVault: Send + Sync {
    fn list(&self) -> Result<Value, String>;
    fn save(&self, credential: &Value) -> Result<(), String>;
    fn load(&self) -> Result<StoredCredential, String>;
    fn clear(&self) -> Result<(), String>;
    fn select(&self, account_ref: &str) -> Result<(), String>;
    fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String>;
    fn save_sign_out_pending(&self, pending: &PendingSignOut) -> Result<(), String>;
    fn clear_sign_out_pending(&self) -> Result<(), String>;
}

pub struct PackagedCredentialVault {
    admission: Result<account_auth::Admission, String>,
    binding: AuthorityBinding,
}

impl PackagedCredentialVault {
    pub fn new(executable_path: Option<PathBuf>, binding: AuthorityBinding) -> Self {
        let admission = executable_path
            .as_deref()
            .ok_or_else(|| "credential_authority_unavailable".to_owned())
            .and_then(|path| account_auth::admit(path).map_err(str::to_owned));
        Self { admission, binding }
    }

    fn call(
        &self,
        operation: &str,
        account_ref: Option<&str>,
        payload: Option<&Value>,
    ) -> Result<Value, String> {
        let admission = self.admission.as_ref().map_err(Clone::clone)?;
        account_auth::invoke_authority_request(
            admission,
            &self.binding,
            operation,
            account_ref,
            payload,
        )
        .map_err(str::to_owned)
    }

    fn require_success(response: Value, fallback: &str) -> Result<Value, String> {
        if response.get("ok") == Some(&json!(true)) {
            return Ok(response);
        }
        Err(response
            .get("code")
            .and_then(Value::as_str)
            .filter(|code| valid_error_code(code))
            .unwrap_or(fallback)
            .to_owned())
    }
}

impl CredentialVault for PackagedCredentialVault {
    fn list(&self) -> Result<Value, String> {
        self.call("list", None, None)
            .map(|response| account_auth::project_account_list(&response))
    }

    fn save(&self, credential: &Value) -> Result<(), String> {
        let response = self.call("save", None, Some(credential))?;
        Self::require_success(response, "token_store_write_failed").map(|_| ())
    }

    fn load(&self) -> Result<StoredCredential, String> {
        let response = self.call("load", None, None)?;
        decode_stored_credential(&response)
    }

    fn clear(&self) -> Result<(), String> {
        let response = self.call("clear", None, None)?;
        Self::require_success(response, "token_store_clear_failed").map(|_| ())
    }

    fn select(&self, account_ref: &str) -> Result<(), String> {
        let response = self.call("select", Some(account_ref), None)?;
        Self::require_success(response, "account_not_found").map(|_| ())
    }

    fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> {
        let response = self.call("loadSignOutPending", None, None)?;
        decode_pending_sign_out(&response)
    }

    fn save_sign_out_pending(&self, pending: &PendingSignOut) -> Result<(), String> {
        let id_token_hints: Vec<&str> = pending.id_token.as_deref().into_iter().collect();
        let payload = json!({
            "idTokenHints": id_token_hints,
            "sessionCookies": [],
            "inspectCurrentSession": true,
            "credentialClearRequired": pending.credential_clear_required,
        });
        let response = self.call("saveSignOutPending", None, Some(&payload))?;
        Self::require_success(response, "sign_out_pending_write_failed").map(|_| ())
    }

    fn clear_sign_out_pending(&self) -> Result<(), String> {
        let response = self.call("clearSignOutPending", None, None)?;
        Self::require_success(response, "sign_out_pending_clear_failed").map(|_| ())
    }
}

fn valid_account_ref(value: &str) -> bool {
    value.strip_prefix("acct_").is_some_and(|suffix| {
        suffix.len() == 43
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

/// The credential authority's code for "this machine has no stored account".
///
/// `codevalanche-account-credential-authority` answers `missing` when the token
/// file is not there at all (`read_vault`), which is the fresh install and the
/// signed-out user. Every other code describes a store that EXISTS and could
/// not be used.
pub const VAULT_NOTHING_STORED: &str = "missing";

fn decode_stored_credential(response: &Value) -> Result<StoredCredential, String> {
    if response.get("ok") != Some(&json!(true)) {
        return Err(response
            .get("code")
            .and_then(Value::as_str)
            .filter(|code| valid_error_code(code))
            .unwrap_or("account_store_unavailable")
            .to_owned());
    }
    let account_ref = response
        .get("accountRef")
        .and_then(Value::as_str)
        .filter(|account_ref| valid_account_ref(account_ref))
        .ok_or_else(|| "account_store_unavailable".to_owned())?;
    let tokens = response
        .get("tokens")
        .and_then(Value::as_object)
        .ok_or_else(|| "account_store_unavailable".to_owned())?;
    let refresh_token = tokens
        .get("refreshToken")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "account_store_unavailable".to_owned())?;
    let identity_snapshot = tokens
        .get("identitySnapshot")
        .filter(|snapshot| snapshot.is_object())
        .cloned()
        .ok_or_else(|| "account_store_unavailable".to_owned())?;
    Ok(StoredCredential {
        account_ref: account_ref.to_owned(),
        refresh_token: refresh_token.to_owned(),
        id_token: tokens
            .get("idToken")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .map(str::to_owned),
        identity_snapshot,
        last_online_auth_at: tokens
            .get("lastOnlineAuthAt")
            .and_then(Value::as_str)
            .filter(|timestamp| !timestamp.is_empty())
            .map(str::to_owned),
    })
}

fn decode_pending_sign_out(response: &Value) -> Result<Option<PendingSignOut>, String> {
    if response.get("ok") != Some(&json!(true)) {
        return match response.get("code").and_then(Value::as_str) {
            Some("missing") => Ok(None),
            Some(code) if valid_error_code(code) => Err(code.to_owned()),
            _ => Err("sign_out_pending_read_failed".to_owned()),
        };
    }
    let pending = response
        .get("pending")
        .and_then(Value::as_object)
        .ok_or_else(|| "sign_out_pending_read_failed".to_owned())?;
    let id_token = pending
        .get("idToken")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .map(str::to_owned);
    let inspect = pending
        .get("inspectCurrentSession")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let credential_clear_required = pending
        .get("credentialClearRequired")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if id_token.is_none() && !inspect && !credential_clear_required {
        return Err("sign_out_pending_read_failed".to_owned());
    }
    Ok(Some(PendingSignOut {
        id_token,
        credential_clear_required,
    }))
}

pub trait CallbackSession: Send {
    fn redirect_uri(&self) -> &str;
    fn wait_for_code(
        &self,
        expected_state: &str,
        cancellation: &CancellationToken,
    ) -> Result<String, String>;
}

pub trait CallbackFactory: Send + Sync {
    fn bind(&self, fixed_port: Option<u16>) -> Result<Box<dyn CallbackSession>, String>;
}

pub type BrowserOpener = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

/// Wall-clock now, in milliseconds since the epoch.
///
/// Token lifetimes are wall-clock facts; see `schedule_refresh_at` for what
/// happened when the renewal deadline was kept on the monotonic clock instead.
fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0)
}

pub struct SidecarOidcBrokerClient {
    sidecar_origin: String,
    launch_token: String,
    admission_secret: String,
    session_jar: Arc<SessionCookieJar>,
    timeout: Duration,
    renewal_grants: RenewalGrantReceipts,
}

impl SidecarOidcBrokerClient {
    const BROKER_PATH: &'static str = "/api/codevalanche/auth/desktop/oidc";

    pub fn connect(
        sidecar_origin: String,
        launch_token: String,
        admission_secret: String,
        session_jar: Arc<SessionCookieJar>,
    ) -> Result<(BrokerConfiguration, Arc<Self>), String> {
        let client = Self::unconnected(sidecar_origin, launch_token, admission_secret, session_jar);
        let body = client.call(Self::BROKER_PATH, &json!({ "action": "config" }))?;
        Ok((broker_configuration(&body)?, client))
    }

    /// The same client without the configuration round trip: the in-process
    /// broker answers that, and this one only carries what Node still owns.
    pub fn unconnected(
        sidecar_origin: String,
        launch_token: String,
        admission_secret: String,
        session_jar: Arc<SessionCookieJar>,
    ) -> Arc<Self> {
        Arc::new(Self {
            sidecar_origin,
            launch_token,
            admission_secret,
            session_jar,
            timeout: Duration::from_secs(20),
            renewal_grants: RenewalGrantReceipts::default(),
        })
    }

    fn call(&self, path: &str, request: &Value) -> Result<Value, String> {
        self.call_with_renewal(path, request, false)
    }

    fn call_with_renewal(&self, path: &str, request: &Value, renewal: bool) -> Result<Value, String> {
        let session_cookie = self.session_jar.current(cookies::now_ms());
        let response = request_private_json(
            &self.sidecar_origin,
            path,
            request,
            &self.launch_token,
            &self.admission_secret,
            session_cookie.as_deref(),
            Some(self.timeout),
        )
        .map_err(|error| match error {
            SidecarHttpError::TransportFailed | SidecarHttpError::Timeout => {
                "sidecar_unreachable".to_owned()
            }
            SidecarHttpError::CredentialInvalid => {
                "account_auth_admission_secret_invalid".to_owned()
            }
            _ => "account_auth_broker_invalid_response".to_owned(),
        })?;
        for set_cookie in &response.set_cookies {
            if renewal && path == "/api/codevalanche/auth/oidc/session"
                && (200..300).contains(&response.status)
                && response.body.as_ref().is_some_and(|body|body.get("ok") == Some(&json!(true))) {
                self.session_jar.adopt_verified_renewal_cookie(set_cookie, cookies::now_ms());
            } else {
                self.session_jar.adopt_set_cookie(set_cookie, cookies::now_ms());
            }
        }
        let body = response
            .body
            .ok_or_else(|| "account_auth_broker_invalid_response".to_owned())?;
        if response.status >= 200 && response.status < 300 && body.get("ok") == Some(&json!(true)) {
            return Ok(body);
        }
        let reason = body
            .get("reason")
            .and_then(Value::as_str)
            .filter(|reason| valid_error_code(reason))
            .unwrap_or("account_auth_broker_failed");
        Err(reason.to_owned())
    }

    fn public_url(value: &Value, key: &str) -> Result<String, String> {
        let raw = value
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "account_auth_broker_invalid_response".to_owned())?;
        let parsed =
            url::Url::parse(raw).map_err(|_| "account_auth_broker_invalid_response".to_owned())?;
        let allowed = parsed.scheme() == "https"
            || (parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("127.0.0.1" | "::1" | "localhost")));
        if !allowed || !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("account_auth_broker_invalid_response".to_owned());
        }
        Ok(raw.to_owned())
    }

    fn tokens(body: &Value) -> Result<OidcTokens, String> {
        let id_token = body
            .get("idToken")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty());
        let refresh_reference = body
            .get("refreshReference")
            .and_then(Value::as_str)
            .filter(|reference| !reference.is_empty());
        // One of the two must prove the grant: the id_token of an interactive
        // exchange, or the broker's reference for a refresh that has none.
        if id_token.is_none() && refresh_reference.is_none() {
            return Err("exchange_invalid".to_owned());
        }
        let refresh_token = body
            .get("refreshToken")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| "refresh_token_missing".to_owned())?;
        Ok(OidcTokens {
            id_token: id_token.unwrap_or_default().to_owned(),
            refresh_token: refresh_token.to_owned(),
            expires_in_seconds: body.get("expiresInSeconds").and_then(Value::as_u64),
            refresh_reference: refresh_reference.map(str::to_owned),
        })
    }

    fn admission(body: &Value) -> Result<Admission, String> {
        let grant_code = body
            .get("grantCode")
            .and_then(Value::as_str)
            .filter(|grant| !grant.is_empty())
            .ok_or_else(|| "admission_failed".to_owned())?;
        let user = body
            .get("user")
            .filter(|user| user.is_object())
            .cloned()
            .ok_or_else(|| "admission_failed".to_owned())?;
        Ok(Admission {
            grant_code: grant_code.to_owned(),
            user,
            offline_unlimited: body.get("offlineUnlimited").and_then(Value::as_bool) == Some(true),
            offline_grace_until: body
                .get("offlineGraceUntil")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
        })
    }
}

/// The broker's `config` answer as the account backend reads it.
fn broker_configuration(body: &Value) -> Result<BrokerConfiguration, String> {
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .filter(|status| matches!(*status, "configured" | "disabled" | "misconfigured"))
        .unwrap_or("misconfigured");
    let capabilities = body.get("capabilities").and_then(Value::as_object);
    let enabled = capabilities
        .and_then(|capabilities| capabilities.get("enabledBrokers"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let broker_enabled = |name: &str| enabled.iter().any(|entry| entry.as_str() == Some(name));
    let issuer_url = body
        .get("issuerUrl")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let client_id = body
        .get("clientId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if status == "configured" && (issuer_url.is_empty() || client_id.is_empty()) {
        return Err("auth_config_invalid".to_owned());
    }
    let fixed_callback_port = body
        .get("fixedCallbackPort")
        .and_then(Value::as_u64)
        .filter(|port| (1..=u16::MAX as u64).contains(port))
        .map(|port| port as u16);
    Ok(BrokerConfiguration {
            capabilities: AccountAuthCapabilities {
                accounts: match status {
                    "configured" => "configured",
                    "disabled" => "disabled",
                    _ => "misconfigured",
                },
                signup: capabilities
                    .and_then(|capabilities| capabilities.get("signup"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                google: broker_enabled("google"),
                apple: broker_enabled("apple"),
                github: broker_enabled("github"),
                local_fallback: true,
            },
            issuer_url,
            client_id,
            fixed_callback_port,
        })
}

impl OidcBrokerClient for SidecarOidcBrokerClient {
    fn begin(&self, mode: &str, redirect_uri: &str) -> Result<AuthorizationPlan, String> {
        let body = self.call(
            Self::BROKER_PATH,
            &json!({ "action": "begin", "mode": mode, "redirectUri": redirect_uri }),
        )?;
        let text = |key: &str| {
            body.get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| "account_auth_broker_invalid_response".to_owned())
        };
        Ok(AuthorizationPlan {
            url: Self::public_url(&body, "url")?,
            state: text("state")?,
            nonce: text("nonce")?,
            code_verifier: text("codeVerifier")?,
        })
    }

    fn exchange(
        &self,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<OidcTokens, String> {
        Self::tokens(&self.call(
            Self::BROKER_PATH,
            &json!({
                "action": "exchange",
                "code": code,
                "codeVerifier": code_verifier,
                "redirectUri": redirect_uri,
            }),
        )?)
    }

    fn refresh(&self, refresh_token: &str) -> Result<OidcTokens, String> {
        Self::tokens(&self.call(
            Self::BROKER_PATH,
            &json!({ "action": "refresh", "refreshToken": refresh_token }),
        )?)
    }

    fn admit_interactive(&self, id_token: &str, expected_nonce: &str) -> Result<Admission, String> {
        self.renewal_grants.clear();
        Self::admission(&self.call(
            "/api/codevalanche/auth/oidc/admit",
            &json!({
                "mode": "online",
                "flow": "interactive",
                "idToken": id_token,
                "expectedNonce": expected_nonce,
            }),
        )?)
    }

    fn admit_refresh(&self, id_token: &str, expected_subject: &str) -> Result<Admission, String> {
        let admission = Self::admission(&self.call(
            "/api/codevalanche/auth/oidc/admit",
            &json!({
                "mode": "online",
                "flow": "refresh",
                "idToken": id_token,
                "expectedSubject": expected_subject,
            }),
        )?)?;
        self.renewal_grants.remember(&admission.grant_code);
        Ok(admission)
    }

    fn admit_refresh_by_reference(&self, refresh_reference: &str, expected_subject: &str) -> Result<Admission, String> {
        let admission = Self::admission(&self.call(
            "/api/codevalanche/auth/oidc/admit",
            &json!({
                "mode": "online",
                "flow": "refresh",
                "refreshReference": refresh_reference,
                "expectedSubject": expected_subject,
            }),
        )?)?;
        self.renewal_grants.remember(&admission.grant_code);
        Ok(admission)
    }

    fn admit_offline(
        &self,
        snapshot: &Value,
        last_online_auth_at: &str,
    ) -> Result<Admission, String> {
        let mut snapshot = snapshot.clone();
        // The checkpoint lives beside the snapshot in the vault, not inside it;
        // `admitOffline` reads both from the one object.
        if let Some(object) = snapshot.as_object_mut() {
            object.insert(
                "lastOnlineAuthAt".to_owned(),
                json!(last_online_auth_at),
            );
        }
        let admission = Self::admission(&self.call(
            "/api/codevalanche/auth/oidc/admit",
            &json!({ "mode": "offline", "snapshot": snapshot }),
        )?)?;
        self.renewal_grants.remember(&admission.grant_code);
        Ok(admission)
    }

    fn establish_session(&self, grant_code: &str) -> Result<(), String> {
        let renewal = self.renewal_grants.consume(grant_code);
        self.call_with_renewal(
            "/api/codevalanche/auth/oidc/session",
            &json!({ "grantCode": grant_code }),
            renewal,
        )
        .map(|_| ())
    }

    fn destroy_session(&self) -> Result<(), String> {
        self.renewal_grants.clear();
        // Node revokes in memory before it answers, and its mirror write may
        // fail: the native routes relay from before the post until the jar is
        // reset (the deletion cookie, a new value, or the clear below).
        let fence = self.session_jar.fence_revocation();
        let result = self.call("/api/codevalanche/auth/logout", &json!({})).map(|_| ());
        drop(fence);
        // Withdraw native access even if the server cannot confirm deletion.
        // The caller still sees the failure and retains durable cleanup work.
        self.session_jar.clear();
        result
    }

    fn end_session_url(&self, id_token: &str) -> Result<Option<String>, String> {
        let body = self.call(
            Self::BROKER_PATH,
            &json!({ "action": "endSession", "idToken": id_token }),
        )?;
        match body.get("url") {
            Some(Value::Null) | None => Ok(None),
            Some(_) => Self::public_url(&body, "url").map(Some),
        }
    }

    fn revoke_refresh(&self, refresh_token: &str) -> Result<(), String> {
        self.call(
            Self::BROKER_PATH,
            &json!({ "action": "revoke", "refreshToken": refresh_token }),
        )
        .map(|_| ())
    }
}

fn valid_error_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_:-".contains(&byte)
        })
}

#[derive(Debug, Default)]
pub struct LoopbackCallbackFactory;

impl CallbackFactory for LoopbackCallbackFactory {
    fn bind(&self, fixed_port: Option<u16>) -> Result<Box<dyn CallbackSession>, String> {
        let listener = TcpListener::bind(("127.0.0.1", fixed_port.unwrap_or(0)))
            .map_err(|_| "callback_unavailable".to_owned())?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "callback_unavailable".to_owned())?;
        let port = listener
            .local_addr()
            .map_err(|_| "callback_unavailable".to_owned())?
            .port();
        Ok(Box::new(LoopbackCallbackSession {
            listener,
            redirect_uri: format!("http://127.0.0.1:{port}/codevalanche/oidc/callback"),
        }))
    }
}

struct LoopbackCallbackSession {
    listener: TcpListener,
    redirect_uri: String,
}

impl LoopbackCallbackSession {
    fn handle(mut socket: TcpStream, expected_state: &str) -> Result<Option<String>, String> {
        socket
            .set_read_timeout(Some(Duration::from_secs(2)))
            .map_err(|_| "callback_unavailable".to_owned())?;
        let mut reader = BufReader::new(&mut socket);
        let mut request_line = String::new();
        reader
            .read_line(&mut request_line)
            .map_err(|_| "callback_unavailable".to_owned())?;
        let mut bytes_read = request_line.len();
        if bytes_read > 8 * 1024 {
            return Err("callback_unavailable".to_owned());
        }
        loop {
            let mut header = String::new();
            reader
                .read_line(&mut header)
                .map_err(|_| "callback_unavailable".to_owned())?;
            bytes_read = bytes_read.saturating_add(header.len());
            if bytes_read > 8 * 1024 {
                return Err("callback_unavailable".to_owned());
            }
            if header == "\r\n" || header == "\n" || header.is_empty() {
                break;
            }
        }
        drop(reader);
        let target = request_line
            .split_whitespace()
            .nth(1)
            .ok_or_else(|| "callback_unavailable".to_owned())?;
        let parsed = url::Url::parse(&format!("http://127.0.0.1{target}"))
            .map_err(|_| "callback_unavailable".to_owned())?;
        let params: std::collections::BTreeMap<String, String> =
            parsed.query_pairs().into_owned().collect();
        let accepted = parsed.path() == "/codevalanche/oidc/callback"
            && params.get("state").map(String::as_str) == Some(expected_state);
        let (status, outcome) = if !accepted {
            ("400 Bad Request", Ok(None))
        } else if params.contains_key("error") {
            ("400 Bad Request", Err("idp_declined".to_owned()))
        } else if let Some(code) = params.get("code").filter(|code| !code.is_empty()) {
            // The browser is sent on to the product's own page rather than left
            // on a 127.0.0.1 URL: the last thing the user sees is Codevalanche,
            // not a loopback address (owner, 2026-09-09). The HTML body stays
            // as the fallback for a client that does not follow the redirect.
            ("302 Found", Ok(Some(code.clone())))
        } else {
            ("400 Bad Request", Err("exchange_rejected".to_owned()))
        };
        let (body, location) = if status == "302 Found" {
            (OIDC_CALLBACK_ACCEPTED_PAGE, format!("location: {OIDC_CALLBACK_SIGNED_IN_URL}\r\n"))
        } else {
            (OIDC_CALLBACK_REJECTED_PAGE, String::new())
        };
        // `body` travels as an ARGUMENT, never as part of the format string, so
        // the braces in its inline CSS are bytes and not placeholders.
        // `str::len` is the UTF-8 byte length, which is what content-length is.
        let _ = write!(
            socket,
            "HTTP/1.1 {status}\r\n{location}content-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        outcome
    }
}

/// One document, two messages. A macro rather than `format!` so both pages are
/// `&'static str` constants with no runtime formatting of a body full of braces.
/// Defined before its two uses: `macro_rules!` is textually scoped.
macro_rules! oidc_callback_page {
    ($message:literal) => {
        concat!(
            "<!doctype html>\n",
            "<html lang=\"en\">\n",
            "<head>\n",
            "<meta charset=\"utf-8\">\n",
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n",
            "<meta name=\"color-scheme\" content=\"dark\">\n",
            "<title>Codevalanche</title>\n",
            "<style>\n",
            "html,body{margin:0;min-height:100%;background:#0B0F14;color:#E6EDF3;",
            "font:16px/1.5 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;}\n",
            "body{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box;}\n",
            "main{max-width:420px;text-align:center;}\n",
            "h1{margin:0 0 12px;font-size:20px;font-weight:600;letter-spacing:.01em;}\n",
            "p{margin:0 0 24px;color:#9FB0C0;}\n",
            "button{appearance:none;border:1px solid #2A3644;border-radius:8px;background:#141B24;color:#E6EDF3;",
            "font:inherit;font-size:14px;padding:8px 16px;cursor:pointer;}\n",
            "button:hover{background:#1B2431;}\n",
            "button:focus-visible{outline:2px solid #5AB0FF;outline-offset:2px;}\n",
            "</style>\n",
            "</head>\n",
            "<body>\n",
            "<main>\n",
            "<h1>Codevalanche</h1>\n",
            "<p>", $message, "</p>\n",
            "<button type=\"button\" onclick=\"window.close()\">Close this window</button>\n",
            "</main>\n",
            "<script>setTimeout(function(){try{window.close()}catch(e){}},1500)</script>\n",
            "</body>\n",
            "</html>\n"
        )
    };
}

/// The page the system browser lands on after the identity provider redirects
/// back to the loopback listener.
///
/// Self-contained on purpose: the listener answers exactly one request and
/// closes, so the page can reference nothing — no stylesheet, no font, no
/// script file — and every byte it needs is in this constant. The ground is the
/// product's own (`#0B0F14`), the copy tells the user what happened and where
/// to go, and the script tries to close the tab itself a moment later; a
/// browser that refuses to close a tab it did not open leaves the button.
const OIDC_CALLBACK_ACCEPTED_PAGE: &str =
    oidc_callback_page!("You're signed in. You can return to Codevalanche.");

/// Where an accepted callback sends the browser: the product's signed-in page.
/// Fixed to the public site on purpose — never derived from the request.
const OIDC_CALLBACK_SIGNED_IN_URL: &str = "https://codevalanche.com/account/signed-in/";

/// The same page for the refused branch (bad state, provider error, no code).
const OIDC_CALLBACK_REJECTED_PAGE: &str =
    oidc_callback_page!("Sign-in was rejected. Return to Codevalanche and try again.");

impl CallbackSession for LoopbackCallbackSession {
    fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    fn wait_for_code(
        &self,
        expected_state: &str,
        cancellation: &CancellationToken,
    ) -> Result<String, String> {
        let deadline = Instant::now() + Duration::from_secs(5 * 60);
        loop {
            if cancellation.is_cancelled() {
                return Err("operation_canceled".to_owned());
            }
            if Instant::now() >= deadline {
                return Err("timeout".to_owned());
            }
            match self.listener.accept() {
                Ok((socket, _)) => {
                    if let Some(code) = Self::handle(socket, expected_state)? {
                        return Ok(code);
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => return Err("callback_unavailable".to_owned()),
            }
        }
    }
}

#[derive(Default)]
struct BackendMutation {
    generation: u64,
    vault_revision: u64,
    renewal: Option<(u64, bool, CancellationToken)>,
}

struct RenewalLease {
    generation: u64,
    vault_revision: u64,
    cancellation: CancellationToken,
    stored: StoredCredential,
}

struct PendingCompletion {
    generation: u64,
    pending: PendingSignOut,
}

pub struct ProductionAccountAuthBackend {
    configuration: BrokerConfiguration,
    broker: Arc<dyn OidcBrokerClient>,
    vault: Arc<dyn CredentialVault>,
    callback_factory: Arc<dyn CallbackFactory>,
    opener: BrowserOpener,
    mutation: Mutex<BackendMutation>,
    mutation_wake: Condvar,
    refresh_at: Mutex<Option<u64>>,
}

pub fn connect_production_backend(
    sidecar_origin: String,
    launch_token: String,
    admission_secret: String,
    session_jar: Arc<SessionCookieJar>,
    executable_path: Option<PathBuf>,
    mut binding: AuthorityBinding,
    opener: BrowserOpener,
) -> Result<Arc<dyn AccountAuthBackend>, String> {
    // Account operations belong to the installed native authority. Missing
    // composition is an explicit refusal, never a legacy HTTP connection.
    let (configuration, broker): (BrokerConfiguration, Arc<dyn OidcBrokerClient>) =
        match crate::fn7_auth::installed() {
            Some(authority) => {
                let (configuration, client) = native_client::NativeOidcBrokerClient::connect(
                    authority, sidecar_origin, launch_token, admission_secret, session_jar,
                )?;
                (configuration, client)
            }
            None => return Err("account_auth_native_authority_unavailable".to_owned()),
        };
    binding.issuer = configuration.issuer_url.clone();
    binding.client_id = configuration.client_id.clone();
    let vault: Arc<dyn CredentialVault> =
        Arc::new(PackagedCredentialVault::new(executable_path, binding));
    let backend = Arc::new(ProductionAccountAuthBackend::new(
        configuration,
        broker,
        vault,
        Arc::new(LoopbackCallbackFactory),
        opener,
    ));
    backend.start_refresh_worker();
    Ok(backend)
}

impl ProductionAccountAuthBackend {
    pub fn new(
        configuration: BrokerConfiguration,
        broker: Arc<dyn OidcBrokerClient>,
        vault: Arc<dyn CredentialVault>,
        callback_factory: Arc<dyn CallbackFactory>,
        opener: BrowserOpener,
    ) -> Self {
        Self {
            configuration,
            broker,
            vault,
            callback_factory,
            opener,
            mutation: Mutex::new(BackendMutation::default()),
            mutation_wake: Condvar::new(),
            refresh_at: Mutex::new(None),
        }
    }

    fn schedule_refresh(&self, tokens: &OidcTokens) {
        self.schedule_refresh_at(tokens, unix_now_ms());
    }

    /// Stamp the next renewal, as an absolute WALL-CLOCK instant.
    ///
    /// It used to be a monotonic `Instant`. On Windows that is
    /// QueryPerformanceCounter, which does not advance while the machine is
    /// suspended — but the access token expires on the wall clock, and the
    /// account service answers an expired token with a 401 the sidecar cannot
    /// tell from a revocation. A laptop that slept through its renewal window
    /// woke with a dead session and a deadline that was, by its own clock,
    /// still minutes away.
    ///
    /// Policy: renew after max(30 s, TTL - 60 s), checked by the 15 s worker.
    /// The floor prevents a hot loop; it does not guarantee renewal before
    /// expiry for short-lived grants. A TTL below 30 s expires before this
    /// deadline, and polling/network delay adds more time. Providers need a
    /// sufficient TTL margin; do not shorten this floor without revisiting
    /// the bounded-renewal policy and its regression test.
    fn schedule_refresh_at(&self, tokens: &OidcTokens, now_ms: u64) {
        if let Ok(mut deadline) = self.refresh_at.lock() {
            *deadline = Some(
                now_ms
                    + tokens
                        .expires_in_seconds
                        .unwrap_or(3600)
                        .saturating_sub(60)
                        .max(30)
                        * 1000,
            );
        }
    }

    /// Whether the stamped renewal is due at this wall-clock instant.
    fn renewal_due(&self, now_ms: u64) -> bool {
        self.refresh_at
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|deadline| deadline <= now_ms)
    }

    fn preserve_rotated_refresh(&self, tokens: &OidcTokens, stored: &StoredCredential) -> Result<(), String> {
        // Rotation consumes the previous refresh token even when later remote
        // admission encounters a transient outage. Preserve the new credential
        // with the previously verified snapshot, without advancing online auth.
        self.vault.save(&json!({
            "refreshToken": tokens.refresh_token,
            "idToken": Self::effective_id_token(tokens, stored),
            "identitySnapshot": stored.identity_snapshot,
            "lastOnlineAuthAt": stored.last_online_auth_at,
        }))
    }

    /// The id_token to keep after a refresh: the new one when the grant
    /// carried one, otherwise the stored one (still the right end-session
    /// hint and offline snapshot for this subject).
    fn effective_id_token(tokens: &OidcTokens, stored: &StoredCredential) -> String {
        if !tokens.id_token.is_empty() {
            return tokens.id_token.clone();
        }
        stored.id_token.clone().unwrap_or_default()
    }

    /// Establish a session from the vault alone, with no network round trip.
    ///
    /// EVERY FAILURE IS SILENT AND HARMLESS. This is an optimisation on top of
    /// the online restore that follows it, not a step the restore depends on: a
    /// checkpoint too old for the operator's grace window, a sidecar that has
    /// not finished starting, a snapshot from a build that stored no
    /// checkpoint, all simply mean the boot behaves the way it did before —
    /// the online chain runs and the identity lands when it lands.
    fn establish_offline_session(
        &self,
        stored: &StoredCredential,
    ) -> Option<RestoredOfflineSession> {
        let last_online_auth_at = stored.last_online_auth_at.clone()?;
        let admission = self
            .broker
            .admit_offline(&stored.identity_snapshot, &last_online_auth_at)
            .ok()?;
        let grace_until = admission.offline_grace_until.clone();
        if grace_until.is_none() && !admission.offline_unlimited { return None; }
        self.broker.establish_session(&admission.grant_code).ok()?;
        // Offline sessions remain short-lived and are renewed locally while
        // connectivity is unavailable; offline access itself may be unlimited.
        if let Ok(mut deadline) = self.refresh_at.lock() { *deadline = Some(unix_now_ms() + 60_000); }
        Some(RestoredOfflineSession {
            user: admission.user,
            grace_until,
            last_online_auth_at,
        })
    }

    fn withdraw_renewal(&self, mutation: &mut BackendMutation) {
        mutation.generation += 1;
        if let Some((_, rotation_pending, token)) = &mutation.renewal {
            token.cancel();
            if !rotation_pending { mutation.renewal = None; }
        }
        self.mutation_wake.notify_all();
    }

    fn wait_for_rotation<'a>(&self, mut mutation: MutexGuard<'a, BackendMutation>, token: &CancellationToken) -> Result<MutexGuard<'a, BackendMutation>, String> {
        while mutation.renewal.as_ref().is_some_and(|(_, pending, _)| *pending) {
            if token.is_cancelled() { return Err("operation_canceled".into()); }
            mutation = self.mutation_wake.wait(mutation).map_err(|_| "credential_store_unavailable".to_owned())?;
        }
        if token.is_cancelled() { return Err("operation_canceled".into()); }
        Ok(mutation)
    }

    fn lease_locked(&self, mutation: &mut BackendMutation, stored: StoredCredential) -> RenewalLease {
        mutation.generation += 1;
        let token = CancellationToken::new();
        mutation.renewal = Some((mutation.generation, true, token.clone()));
        RenewalLease { generation: mutation.generation, vault_revision: mutation.vault_revision, cancellation: token, stored }
    }

    fn finish_renewal(&self, mutation: &mut BackendMutation, lease: &RenewalLease) {
        if mutation.renewal.as_ref().is_some_and(|(generation, _, _)| *generation == lease.generation) {
            mutation.renewal = None;
        }
        self.mutation_wake.notify_all();
    }

    fn lease_current(mutation: &BackendMutation, lease: &RenewalLease, token: &CancellationToken) -> bool {
        mutation.generation == lease.generation && !lease.cancellation.is_cancelled() && !token.is_cancelled()
    }

    fn begin_renewal(&self, due: Option<u64>, token: &CancellationToken, stage: bool, on_offline: &mut dyn FnMut(RestoredOfflineSession)) -> Result<Option<RenewalLease>, String> {
        let mut mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
        if token.is_cancelled() { return Err("operation_canceled".into()); }
        if due.is_some() && mutation.renewal.is_some() { return Ok(None); }
        while mutation.renewal.is_some() {
            if token.is_cancelled() { return Err("operation_canceled".into()); }
            mutation = self.mutation_wake.wait(mutation).map_err(|_| "credential_store_unavailable".to_owned())?;
        }
        if token.is_cancelled() { return Err("operation_canceled".into()); }
        if due.is_some_and(|now| !self.renewal_due(now)) { return Ok(None); }
        drop(mutation);
        self.settle_pending_sign_out(token)?;
        let mut mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
        if token.is_cancelled() { return Err("operation_canceled".into()); }
        if due.is_some() && mutation.renewal.is_some() { return Ok(None); }
        while mutation.renewal.is_some() {
            if token.is_cancelled() { return Err("operation_canceled".into()); }
            mutation = self.mutation_wake.wait(mutation).map_err(|_| "credential_store_unavailable".to_owned())?;
        }
        if token.is_cancelled() { return Err("operation_canceled".into()); }
        if due.is_some_and(|now| !self.renewal_due(now)) { return Ok(None); }
        let stored = match self.vault.load() {
            Ok(stored) => stored,
            Err(reason) if reason == VAULT_NOTHING_STORED => return Ok(None),
            Err(reason) => return Err(reason),
        };
        if stage {
            if let Some(offline) = self.establish_offline_session(&stored) { on_offline(offline); }
        }
        Ok(Some(self.lease_locked(&mut mutation, stored)))
    }

    fn run_renewal(&self, lease: &RenewalLease, token: &CancellationToken, offline_fallback: bool, strict_store: bool) -> Result<Value, String> {
        let subject = match lease.stored.identity_snapshot["sub"].as_str().filter(|value| !value.is_empty()) {
            Some(subject) => subject,
            None => {
                let mut mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
                self.finish_renewal(&mut mutation, lease);
                return Err("offline_snapshot_invalid".into());
            }
        };
        let refreshed = self.broker.refresh(&lease.stored.refresh_token);
        let tokens = {
            let mut mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
            let result: Result<OidcTokens, String> = (|| {
                // New selections and sign-in commits wait for this handoff.
                // Guest does not change the vault; logout advances its revision.
                let tokens = refreshed?;
                if mutation.vault_revision == lease.vault_revision {
                    self.preserve_rotated_refresh(&tokens, &lease.stored)?;
                }
                if !Self::lease_current(&mutation, lease, token) { return Err("operation_canceled".into()); }
                Ok(tokens)
            })();
            if let Some((generation, pending, _)) = mutation.renewal.as_mut() {
                if *generation == lease.generation { *pending = false; }
            }
            self.mutation_wake.notify_all();
            match result {
                Ok(tokens) => tokens,
                Err(reason) => {
                    let result = if !Self::lease_current(&mutation, lease, token) {
                        Err("operation_canceled".to_owned())
                    } else if reason == "invalid_grant" {
                        let _ = self.broker.destroy_session();
                        let _ = self.vault.clear();
                        mutation.vault_revision += 1;
                        Err(reason)
                    } else if offline_fallback && account_auth::restore_failure_is_transient(&reason) {
                        self.establish_offline_session(&lease.stored).map(|offline| offline.user).ok_or(reason)
                    } else { Err(reason) };
                    self.finish_renewal(&mut mutation, lease);
                    return result;
                }
            }
        };
        let admitted = if !tokens.id_token.is_empty() {
            self.broker.admit_refresh(&tokens.id_token, subject)
        } else {
            match tokens.refresh_reference.as_deref() {
                Some(reference) => self.broker.admit_refresh_by_reference(reference, subject),
                None => Err("exchange_invalid".to_owned()),
            }
        };
        let mut mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
        let result = (|| {
            if !Self::lease_current(&mutation, lease, token) { return Err("operation_canceled".into()); }
            let admission = match admitted {
                Ok(admission) => admission,
                Err(reason) => {
                    if definitive_renewal_refusal(&reason) {
                        let _ = self.broker.destroy_session();
                        let _ = self.vault.clear();
                        mutation.vault_revision += 1;
                    }
                    if offline_fallback && account_auth::restore_failure_is_transient(&reason) {
                        return self.establish_offline_session(&lease.stored).map(|offline| offline.user).ok_or(reason);
                    }
                    return Err(reason);
                }
            };
            self.broker.establish_session(&admission.grant_code)?;
            if !Self::lease_current(&mutation, lease, token) {
                let _ = self.broker.destroy_session();
                return Err("operation_canceled".into());
            }
            let stored_tokens = OidcTokens { id_token: Self::effective_id_token(&tokens, &lease.stored), ..tokens.clone() };
            if self.store_credential(&stored_tokens, &admission.user).is_err() {
                if strict_store {
                    self.compensate_failed_commit();
                    mutation.vault_revision += 1;
                    return Err("credential_store_unavailable".into());
                }
                crate::logging::info("account credential snapshot not written; rotated credential kept", None);
            }
            if !Self::lease_current(&mutation, lease, token) {
                let _ = self.broker.destroy_session();
                return Err("operation_canceled".into());
            }
            self.schedule_refresh(&tokens);
            Ok(admission.user)
        })();
        self.finish_renewal(&mut mutation, lease);
        result
    }

    fn renew_stored_session(&self, due: Option<u64>) -> Result<Option<Value>, String> {
        let token = CancellationToken::new();
        let Some(lease) = self.begin_renewal(due, &token, false, &mut |_| {})? else { return Ok(None); };
        let result = self.run_renewal(&lease, &token, true, false);
        if result.is_err() {
            let mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
            if Self::lease_current(&mutation, &lease, &token) {
                *self.refresh_at.lock().map_err(|_| "credential_store_unavailable".to_owned())? = Some(unix_now_ms() + 60_000);
            }
        }
        result.map(Some)
    }

    /// The periodic renewal only. The boot-time restore used to live here as
    /// a blocking call inside authority registration, invisible to the state
    /// machine: a session it re-established was never PUBLISHED, so the
    /// renderer kept the Guest it had read first, and a restore that failed
    /// (the network is often not up 3 s into a boot) was retried a minute
    /// later with nobody told. `AccountAuthAuthorityImpl::restore_at_boot`
    /// owns the boot restore now — off the registration thread, published as
    /// `success`, retried with its outcome logged.
    fn start_refresh_worker(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(15));
                let Some(backend) = weak.upgrade() else { return; };
                backend.renew_if_due(unix_now_ms());
            }
        });
    }

    /// Claim one renewal under the mutation lock; remote calls run under its
    /// lease so every other renewal skips this expiry while Guest can withdraw.
    fn renew_if_due(&self, now_ms: u64) -> bool {
        !matches!(self.renew_stored_session(Some(now_ms)), Ok(None))
    }

    fn pending_completion_current(&self, mutation: &BackendMutation, completion: &PendingCompletion, token: &CancellationToken) -> Result<bool, String> {
        if token.is_cancelled() || mutation.generation != completion.generation { return Ok(false); }
        self.vault.load_sign_out_pending().map(|pending| pending.as_ref() == Some(&completion.pending))
            .map_err(|_| "sign_out_incomplete".to_owned())
    }

    fn complete_pending_sign_out(&self, completion: PendingCompletion, token: &CancellationToken) -> Result<(), String> {
        let url = match completion.pending.id_token.as_deref() {
            Some(id_token) => self.broker.end_session_url(id_token).map_err(|_| "sign_out_incomplete".to_owned())?,
            None => None,
        };
        {
            let mutation = self.mutation.lock().map_err(|_| "sign_out_incomplete".to_owned())?;
            if !self.pending_completion_current(&mutation, &completion, token)? { return Err("operation_canceled".into()); }
        }
        // Browser dispatch belongs to this validated completion. It can take
        // time, so the local mutation guard never travels into the opener.
        if let Some(url) = url { (self.opener)(&url).map_err(|_| "sign_out_incomplete".to_owned())?; }
        let mutation = self.mutation.lock().map_err(|_| "sign_out_incomplete".to_owned())?;
        if !self.pending_completion_current(&mutation, &completion, token)? { return Err("operation_canceled".into()); }
        self.vault.clear_sign_out_pending().map_err(|_| "sign_out_incomplete".to_owned())
    }

    fn settle_pending_sign_out(&self, token: &CancellationToken) -> Result<(), String> {
        let completion = {
            let mut mutation = self.mutation.lock().map_err(|_| "sign_out_incomplete".to_owned())?;
            if token.is_cancelled() { return Err("operation_canceled".into()); }
            let loaded = self.vault.load_sign_out_pending();
            if matches!(&loaded, Ok(None)) { return Ok(()); }
            self.withdraw_renewal(&mut mutation);
            if let Ok(mut deadline) = self.refresh_at.lock() { *deadline = None; }
            let destroyed = self.broker.destroy_session();
            let Some(mut pending) = loaded.map_err(|_| "sign_out_incomplete".to_owned())? else { return Ok(()); };
            destroyed.map_err(|_| "sign_out_incomplete".to_owned())?;
            if pending.credential_clear_required {
                mutation.vault_revision += 1;
                *self.refresh_at.lock().map_err(|_| "sign_out_incomplete".to_owned())? = None;
                // The retried half of an interrupted sign-out ends the cleared
                // credential at the provider exactly like the first attempt.
                let signed_out = self.vault.load().ok().map(|credential| credential.refresh_token);
                self.vault.clear().map_err(|_| "sign_out_incomplete".to_owned())?;
                pending.credential_clear_required = false;
                self.vault.save_sign_out_pending(&pending).map_err(|_| "sign_out_incomplete".to_owned())?;
                if let Some(refresh_token) = signed_out { self.revoke_signed_out_credential(refresh_token); }
            }
            PendingCompletion { generation: mutation.generation, pending }
        };
        self.complete_pending_sign_out(completion, token)
    }

    fn store_credential(&self, tokens: &OidcTokens, user: &Value) -> Result<(), String> {
        let subject = user
            .get("subject")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if subject.is_empty() || tokens.id_token.is_empty() || tokens.refresh_token.is_empty() {
            return Err("exchange_invalid".to_owned());
        }
        let text = |key: &str| user.get(key).cloned().unwrap_or(Value::Null);
        let snapshot = json!({
            "sub": subject,
            "userId": text("userId"),
            "tenantId": text("tenantId"),
            "displayName": text("displayName"),
            "email": text("email"),
            "avatarUrl": text("avatarUrl"),
            "roles": user.get("roles").cloned().unwrap_or_else(|| json!([])),
            "issuer": text("issuer"),
            "created": user.get("created") == Some(&json!(true)),
            // CV-003: the sidecar's seal over exactly these fields. Offline
            // admission refuses a snapshot whose fields no longer match it.
            "offlineSeal": text("offlineSeal"),
            "offlineSealedAt": text("offlineSealedAt"),
        });
        let now = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .map_err(|_| "token_store_write_failed".to_owned())?;
        self.vault.save(&json!({
            "refreshToken": tokens.refresh_token,
            "idToken": tokens.id_token,
            "identitySnapshot": snapshot,
            "lastOnlineAuthAt": now,
        }))
    }

    fn compensate_failed_commit(&self) {
        if let Ok(mut deadline) = self.refresh_at.lock() { *deadline = None; }
        let _ = self.broker.destroy_session();
        // The canceled attempt has not committed a credential. Its session is
        // disposable; the previously selected identity is not.
    }

    /// Tell the identity provider that a credential this shell has just
    /// cleared is signed out, so the refresh token behind it stops working at
    /// the source and no copy of the vault can renew it later.
    ///
    /// Sign-out is local first and never waits for the network: by the time
    /// this runs the session is destroyed and the vault cleared. The provider
    /// is told off the caller's thread, so a laptop signing out offline is not
    /// held for a timeout. Best effort — an outage is logged, never a failed
    /// sign-out — and the token is moved into the worker, never logged.
    fn revoke_signed_out_credential(&self, refresh_token: String) {
        let broker = self.broker.clone();
        let spawned = std::thread::Builder::new()
            .name("account-sign-out-revocation".into())
            .spawn(move || {
                if broker.revoke_refresh(&refresh_token).is_err() {
                    crate::logging::info("account sign-out: provider session not revoked (offline or unavailable); credential already cleared locally", None);
                }
            });
        if spawned.is_err() {
            crate::logging::info("account sign-out: provider revocation not started; credential already cleared locally", None);
        }
    }
}

impl AccountAuthBackend for ProductionAccountAuthBackend {
    fn continue_as_guest(&self) -> Result<(), String> {
        self.continue_as_guest_cancellable(&CancellationToken::new())
    }
    fn continue_as_guest_cancellable(&self, cancellation: &CancellationToken) -> Result<(), String> {
        let mut mutation = self.mutation.lock().map_err(|_| "account_auth_skip_unavailable".to_owned())?;
        if !cancellation.commit() { return Err("operation_canceled".to_owned()); }
        self.withdraw_renewal(&mut mutation);
        if let Ok(mut deadline) = self.refresh_at.lock() { *deadline = None; }
        self.broker.destroy_session()
    }
    fn capabilities(&self) -> AccountAuthCapabilities {
        self.configuration.capabilities.clone()
    }

    fn list_accounts(&self) -> Value {
        self.vault.list().unwrap_or_else(|reason| {
            json!({
                "ok": false,
                "reason": reason,
                "activeAccountRef": Value::Null,
                "accounts": [],
            })
        })
    }

    fn sign_in(
        &self,
        mode: &str,
        cancellation: &CancellationToken,
        progress: &mut dyn FnMut(AuthProgress),
    ) -> Result<Value, String> {
        self.settle_pending_sign_out(cancellation)?;
        if cancellation.is_cancelled() {
            return Err("operation_canceled".to_owned());
        }
        let callback = self
            .callback_factory
            .bind(self.configuration.fixed_callback_port)?;
        let redirect_uri = callback.redirect_uri().to_owned();
        let plan = self.broker.begin(mode, &redirect_uri)?;
        (self.opener)(&plan.url).map_err(|_| "browser_open_failed".to_owned())?;
        let code = callback.wait_for_code(&plan.state, cancellation)?;
        if cancellation.is_cancelled() {
            return Err("operation_canceled".to_owned());
        }
        progress(AuthProgress::Exchanging);
        let tokens = self
            .broker
            .exchange(&code, &plan.code_verifier, &redirect_uri)?;
        if cancellation.is_cancelled() {
            return Err("operation_canceled".to_owned());
        }
        if tokens.id_token.is_empty() || tokens.refresh_token.is_empty() {
            return Err("exchange_invalid".to_owned());
        }
        progress(AuthProgress::Admitting);
        let admission = self
            .broker
            .admit_interactive(&tokens.id_token, &plan.nonce)?;

        let mut mutation = self
            .mutation
            .lock()
            .map_err(|_| "credential_store_unavailable".to_owned())?;
        if cancellation.is_cancelled() {
            return Err("operation_canceled".to_owned());
        }
        self.withdraw_renewal(&mut mutation);
        let mut mutation = self.wait_for_rotation(mutation, cancellation)?;
        self.broker.establish_session(&admission.grant_code)?;
        if !cancellation.commit() {
            self.compensate_failed_commit();
            return Err("operation_canceled".to_owned());
        }
        if self.store_credential(&tokens, &admission.user).is_err() {
            self.compensate_failed_commit();
            mutation.vault_revision += 1;
            return Err("credential_store_unavailable".to_owned());
        }
        mutation.vault_revision += 1;
        self.schedule_refresh(&tokens);
        Ok(admission.user)
    }

    fn sign_out(&self) -> Result<(), String> {
        self.sign_out_cancellable(&CancellationToken::new())
    }
    fn sign_out_cancellable(&self, cancellation: &CancellationToken) -> Result<(), String> {
        let existing = self.vault.load_sign_out_pending();
        if matches!(&existing, Ok(Some(_))) {
            return self.settle_pending_sign_out(cancellation);
        }
        let mut mutation = self
            .mutation
            .lock()
            .map_err(|_| "sign_out_incomplete".to_owned())?;
        if !cancellation.commit() { return Err("operation_canceled".to_owned()); }
        self.withdraw_renewal(&mut mutation);
        if let Ok(mut deadline) = self.refresh_at.lock() { *deadline = None; }
        let loaded = self.vault.load();
        let readable = loaded.is_ok() || loaded.as_ref().err().is_some_and(|reason| reason == VAULT_NOTHING_STORED);
        let stored = loaded.ok();
        // A staged logout withdraws this credential even if the OS refuses its
        // first clear. A delayed rotation may not reinstall it after retry.
        mutation.vault_revision += 1;
        let mut pending = PendingSignOut {
            id_token: stored
                .as_ref()
                .and_then(|credential| credential.id_token.clone()),
            credential_clear_required: true,
        };
        // An unreadable vault or unwritten intent must never keep the desktop
        // session/cookie alive. Preserve the credential for a reliable retry.
        let staged = if existing.is_ok() && readable {
            self.vault.save_sign_out_pending(&pending)
        } else { Err("sign_out_incomplete".into()) };
        let destroyed = self.broker.destroy_session();
        if staged.is_err() || destroyed.is_err() { return Err("sign_out_incomplete".into()); }
        self.vault
            .clear()
            .map_err(|_| "sign_out_incomplete".to_owned())?;
        pending.credential_clear_required = false;
        self.vault.save_sign_out_pending(&pending).map_err(|_| "sign_out_incomplete".to_owned())?;
        let completion = PendingCompletion { generation: mutation.generation, pending };
        drop(mutation);
        if let Some(credential) = stored { self.revoke_signed_out_credential(credential.refresh_token); }
        self.complete_pending_sign_out(completion, cancellation)
    }

    /// The boot-time half of `switch_account`: same refresh → admit → session
    /// chain against the credential the vault already selected, without the
    /// destroy/select that a switch needs. Nothing stored is `Ok(None)`. A
    /// failed refresh returns `Err` and leaves the credential in place: the
    /// laptop that boots offline signs in again by itself at the next boot, and
    /// the user is never signed out by a network error.
    /// Drop the established session, keeping the credential and staging no
    /// sign-out: `sign_out` would clear the vault and queue an end-session
    /// round trip to the identity provider, neither of which belongs to
    /// withdrawing a session the shell minted from the local snapshot and the
    /// online chain then refused. The renewal deadline goes with it — there is
    /// nothing to renew until the user signs in again.
    fn discard_session(&self) -> Result<(), String> {
        self.discard_session_cancellable(&CancellationToken::new())
    }
    fn discard_session_cancellable(&self, cancellation: &CancellationToken) -> Result<(), String> {
        let mut mutation = self
            .mutation
            .lock()
            .map_err(|_| "sign_out_incomplete".to_owned())?;
        if !cancellation.commit() { return Err("operation_canceled".into()); }
        self.withdraw_renewal(&mut mutation);
        if let Ok(mut deadline) = self.refresh_at.lock() {
            *deadline = None;
        }
        self.broker.destroy_session()
    }

    fn restore_session(&self) -> Result<Option<Value>, String> {
        self.restore_session_staged(&mut |_| {})
    }

    fn restore_session_staged(&self, on_offline: &mut dyn FnMut(RestoredOfflineSession)) -> Result<Option<Value>, String> {
        self.restore_session_cancellable(&CancellationToken::new(), on_offline)
    }

    fn restore_session_cancellable(&self, cancellation: &CancellationToken, on_offline: &mut dyn FnMut(RestoredOfflineSession)) -> Result<Option<Value>, String> {
        let Some(lease) = self.begin_renewal(None, cancellation, true, on_offline)? else { return Ok(None); };
        self.run_renewal(&lease, cancellation, false, false).map(Some)
    }

    fn switch_account(&self, account_ref: &str, progress: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
        self.switch_account_cancellable(account_ref, &CancellationToken::new(), progress)
    }

    fn switch_account_cancellable(&self, account_ref: &str, cancellation: &CancellationToken, _progress: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
        self.settle_pending_sign_out(cancellation)?;
        let lease = {
            let mut mutation = self.mutation.lock().map_err(|_| "account_switch_cleanup_failed".to_owned())?;
            if cancellation.is_cancelled() { return Err("operation_canceled".into()); }
            self.withdraw_renewal(&mut mutation);
            let mut mutation = self.wait_for_rotation(mutation, cancellation)?;
            *self.refresh_at.lock().map_err(|_| "account_switch_cleanup_failed".to_owned())? = None;
            self.broker.destroy_session().map_err(|_| "account_switch_cleanup_failed".to_owned())?;
            self.vault.select(account_ref)?;
            mutation.vault_revision += 1;
            let stored = self.vault.load()?;
            self.lease_locked(&mut mutation, stored)
        };
        self.run_renewal(&lease, cancellation, false, true)
    }

}

fn definitive_renewal_refusal(reason: &str) -> bool {
    matches!(reason, "account_session_revoked" | "account_suspended" | "account_deletion_pending"
        | "account_deleted" | "account_tenant_suspended" | "account_membership_suspended"
        | "identity_link_required" | "subject_mismatch" | "email_verification_required")
}


// Test responsibilities are kept separate while preserving every native test name.
#[cfg(test)]
mod tests {
    include!("account_auth_backend_tests/fixtures.rs");
    include!("account_auth_backend_tests/cancellation_ownership.rs");
    include!("account_auth_backend_tests/guest_repair.rs");
    include!("account_auth_backend_tests/restore_protocol.rs");
}
