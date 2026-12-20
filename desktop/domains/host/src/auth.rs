//! Desktop OIDC broker logic. This module has no session signer, revoker, IPC,
//! environment reads, or private token store. The shell supplies its governed
//! native HTTP door and the account authority's token custody in process.
//! Before mounting, admission must run before the body is read; 131's ordinary
//! session-required extension is insufficient for these pre-login requests.
use crate::HttpReply;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use url::Url;

pub const MAX_REQUEST_BYTES: usize = 16 * 1024;
const MAX_VALUE_BYTES: usize = 8 * 1024;
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
const DISCOVERY_TTL_MS: u64 = 300_000;

#[derive(Clone)]
pub struct OidcConfig {
    pub issuer_url: String,
    pub client_id: String,
    pub scopes: Vec<String>,
    pub registration_path: Option<String>,
    pub enabled_brokers: Vec<String>,
    /// Per-mode provider hints, in the order the configuration lists them (the
    /// order they appear in the redirect's query string).
    pub idp_hints: HashMap<String, Vec<(String, String)>>,
    pub fixed_callback_port: Option<u16>,
    pub packaged: bool,
}

/// Public configuration already resolved by the host at startup. No secret is
/// ever copied into a config response. A missing/disabled config is represented
/// explicitly, rather than as a fabricated issuer.
pub struct OidcConfiguration {
    pub status: &'static str,
    pub reason: String,
    pub config: Option<OidcConfig>,
}
impl OidcConfiguration {
    pub fn configured(config: OidcConfig) -> Self {
        Self {
            status: "configured",
            reason: String::new(),
            config: Some(config),
        }
    }
}

/// Resolve only public configuration from host-owned inputs. `file` must be
/// the first existing candidate selected by the shell (explicit path, bundled
/// runtime-shared config, then legacy resource paths). This function performs
/// no ambient reads and cannot accidentally read a user's installed profile.
pub fn resolve_public_configuration(
    env: &HashMap<String, String>,
    file: Option<&[u8]>,
    packaged: bool,
) -> OidcConfiguration {
    let rejected = |status, reason: &str| OidcConfiguration {
        status,
        reason: reason.into(),
        config: None,
    };
    let get = |key: &str| env.get(key).map(String::as_str);
    let parsed: Option<Value> = match file {
        Some(bytes) => match serde_json::from_slice(bytes) {
            Ok(value) => Some(value),
            Err(_) => return rejected("misconfigured", "auth_config_invalid"),
        },
        None => None,
    };
    if file.is_none()
        && !(get("CODEVALANCHE_OIDC_ISSUER_URL").is_some_and(|v| !v.is_empty())
            && get("CODEVALANCHE_OIDC_CLIENT_ID").is_some_and(|v| !v.is_empty()))
    {
        return rejected("disabled", "auth_config_missing");
    }
    let parsed = parsed.unwrap_or(Value::Null);
    let enabled = match get("CODEVALANCHE_ACCOUNTS_ENABLED")
        .map(js_trim)
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "1" | "true" => true,
        "0" | "false" => false,
        _ => parsed["enabled"] == true,
    };
    if !enabled {
        return rejected("disabled", "accounts_not_enabled");
    }
    let oidc = &parsed["oidc"];
    let chosen = |key: &str, field: &str| -> String {
        get(key)
            .map(js_trim)
            .filter(|v| !v.is_empty())
            .or_else(|| oidc[field].as_str())
            .unwrap_or("")
            .into()
    };
    let issuer = well_formed_url(&chosen("CODEVALANCHE_OIDC_ISSUER_URL", "issuerUrl"));
    let client = chosen("CODEVALANCHE_OIDC_CLIENT_ID", "clientId");
    let client = js_trim(&client).to_owned();
    let scopes = if let Some(value) = get("CODEVALANCHE_OIDC_SCOPES")
        .map(js_trim)
        .filter(|v| !v.is_empty())
    {
        value
            .split(|c: char| js_trim(&c.to_string()).is_empty())
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>()
    } else {
        oidc["scopes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|v| !js_trim(v).is_empty())
            .map(str::to_owned)
            .collect()
    };
    let registration = chosen("CODEVALANCHE_OIDC_REGISTRATION_PATH", "registrationPath");
    let registration = js_trim(&registration).to_owned();
    let registration_absolute = if !registration.is_empty() && !registration.starts_with('/') {
        well_formed_url(&registration)
    } else {
        None
    };
    // JS tests `parsed && parsed.version !== 1`: null, false and zero do not
    // carry a version, while a truthy non-record remains misconfigured.
    let parsed_truthy = !parsed.is_null() && parsed != false && parsed != 0 && parsed != "";
    let invalid_version = parsed_truthy && parsed["version"] != 1;
    if invalid_version
        || issuer
            .as_ref()
            .is_none_or(|url| packaged && url.scheme() != "https")
        || client.is_empty()
        || ["openid", "email", "offline_access"]
            .iter()
            .any(|required| !scopes.iter().any(|v| v == required))
        || (!registration.is_empty()
            && !registration.starts_with('/')
            && registration_absolute.is_none())
        || (packaged
            && registration_absolute
                .as_ref()
                .is_some_and(|url| url.scheme() != "https"))
    {
        return rejected("misconfigured", "auth_config_invalid");
    }
    let brokers = match get("CODEVALANCHE_OIDC_ENABLED_BROKERS").filter(|v| !js_trim(v).is_empty())
    {
        Some(value) => value.to_owned(),
        None => oidc["enabledBrokers"]
            .as_array()
            .map(|values| {
                values
                    .iter()
                    .map(|v| {
                        v.as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_default(),
    };
    let port = get("CODEVALANCHE_OIDC_FIXED_CALLBACK_PORT")
        .map(js_trim)
        .filter(|v| !v.is_empty())
        .and_then(|value| value.parse::<f64>().ok())
        .or_else(|| {
            if get("CODEVALANCHE_OIDC_FIXED_CALLBACK_PORT").is_some_and(|v| !js_trim(v).is_empty())
            {
                None
            } else {
                oidc["fixedCallbackPort"].as_f64()
            }
        });
    let fixed_callback_port = port
        .filter(|port| port.is_finite() && port.fract() == 0.0 && *port > 0.0 && *port < 65536.0)
        .map(|port| port as u16);
    let mut hints = HashMap::new();
    if let Some(raw) = oidc["idpHints"].as_object() {
        for (mode, params) in raw {
            if let Some(params) = params.as_object() {
                hints.insert(
                    mode.clone(),
                    params
                        .iter()
                        .filter_map(|(key, value)| {
                            value
                                .as_str()
                                .filter(|v| !key.is_empty() && !v.is_empty())
                                .map(|v| (key.clone(), v.to_owned()))
                        })
                        .collect(),
                );
            }
        }
    }
    let issuer = issuer.unwrap().to_string();
    let issuer = issuer.strip_suffix('/').unwrap_or(&issuer).to_owned();
    OidcConfiguration::configured(OidcConfig {
        issuer_url: issuer,
        client_id: client,
        scopes,
        registration_path: if registration.is_empty() {
            None
        } else {
            Some(registration)
        },
        enabled_brokers: brokers
            .split(',')
            .map(js_trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .collect(),
        idp_hints: hints,
        fixed_callback_port,
        packaged,
    })
}

#[derive(Debug)]
pub struct OidcFailure {
    pub status: u16,
    pub reason: String,
}
impl OidcFailure {
    pub fn new(status: u16, reason: &str) -> Self {
        Self {
            status,
            reason: reason.into(),
        }
    }
    fn reply(self) -> HttpReply {
        let reason = if !self.reason.is_empty()
            && self
                .reason
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        {
            self.reason.as_str()
        } else {
            "oidc_operation_failed"
        };
        let status = match reason {
            "invalid_grant" => 401,
            "network_error"
            | "idp_unavailable"
            | "discovery_unavailable"
            | "operation_canceled" => 503,
            _ if (400..600).contains(&self.status) => self.status,
            _ => 503,
        };
        reply(status, json!({"ok":false,"reason":reason}))
    }
}

/// Implementations MUST enforce the deadline and byte bound while receiving,
/// refuse redirects, and use the existing DNS/IP governed native door. The
/// broker checks bounds again before parsing. Tokens never belong in logs.
pub trait OidcTransport: Send + Sync {
    fn send(&self, request: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure>;
}
pub struct OidcHttpRequest<'a> {
    pub method: &'static str,
    pub url: &'a str,
    pub content_type: Option<&'static str>,
    pub body: &'a str,
    pub timeout_ms: u64,
    pub max_response_bytes: usize,
}
pub struct OidcHttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}
pub trait OidcEntropy: Send + Sync {
    /// Must use the OS CSPRNG. Failure aborts authorization; no fallback seed.
    fn fill(&self, bytes: &mut [u8]) -> Result<(), OidcFailure>;
}

/// Platform CSPRNG, shared by every authorization operation; never a PRNG
/// seeded from wall time or a credential. No Cargo dependency is needed.
pub struct SystemOidcEntropy;
impl OidcEntropy for SystemOidcEntropy {
    fn fill(&self, bytes: &mut [u8]) -> Result<(), OidcFailure> {
        #[cfg(windows)]
        {
            #[link(name = "bcrypt")]
            unsafe extern "system" {
                fn BCryptGenRandom(
                    algorithm: *mut std::ffi::c_void,
                    buffer: *mut u8,
                    length: u32,
                    flags: u32,
                ) -> i32;
            }
            let length = u32::try_from(bytes.len())
                .map_err(|_| OidcFailure::new(503, "oidc_operation_failed"))?;
            // BCRYPT_USE_SYSTEM_PREFERRED_RNG; null algorithm is required.
            if unsafe { BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), length, 2) } < 0 {
                return Err(OidcFailure::new(503, "oidc_operation_failed"));
            }
            Ok(())
        }
        #[cfg(unix)]
        {
            use std::io::Read;
            std::fs::File::open("/dev/urandom")
                .and_then(|mut source| source.read_exact(bytes))
                .map_err(|_| OidcFailure::new(503, "oidc_operation_failed"))
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = bytes;
            Err(OidcFailure::new(503, "oidc_operation_failed"))
        }
    }
}

/// Private side of the account authority. The same owner that admits an
/// online identity must keep the access token/one-shot refresh reference.
/// Implementations must never route these methods through Node.
pub trait AccountTokenCustody: Send + Sync {
    fn remember_tokens(&self, tokens: &OidcTokens) -> Result<(), OidcFailure>;
    fn remember_refresh(&self, tokens: &OidcTokens) -> Result<Option<String>, OidcFailure>;
    fn revoke_access_token(&self, access_token: &str) -> Result<String, OidcFailure>;
}
pub struct OidcTokens {
    pub access_token: Option<String>,
    pub id_token: Option<String>,
    pub refresh_token: Option<String>,
    pub expires_in_seconds: Value,
}

#[derive(Clone)]
struct Discovery {
    authorization: String,
    token: String,
    end_session: Option<String>,
}
struct CachedDiscovery {
    fetched_at: u64,
    document: Discovery,
}
enum Operation<'a> {
    Config,
    Begin {
        mode: &'a str,
        redirect: &'a str,
    },
    Exchange {
        code: &'a str,
        verifier: &'a str,
        redirect: &'a str,
    },
    Refresh(&'a str),
    Revoke(&'a str),
    EndSession(&'a str),
}

/// An authorization request as the browser flow needs it.
pub struct AuthorizationRequest {
    pub url: Url,
    pub state: String,
    pub nonce: String,
    pub code_verifier: String,
}

/// Why a browser sign-in step could not be taken, by the name the sign-in
/// page's error code carries.
pub type WebFlowReason = &'static str;

pub struct OidcBroker<'a> {
    configuration: OidcConfiguration,
    transport: &'a dyn OidcTransport,
    entropy: &'a dyn OidcEntropy,
    custody: &'a dyn AccountTokenCustody,
    supabase: bool,
    discovery: Mutex<Option<CachedDiscovery>>,
}
impl<'a> OidcBroker<'a> {
    pub fn new(
        configuration: OidcConfiguration,
        transport: &'a dyn OidcTransport,
        entropy: &'a dyn OidcEntropy,
        custody: &'a dyn AccountTokenCustody,
        supabase: bool,
    ) -> Self {
        Self {
            configuration,
            transport,
            entropy,
            custody,
            supabase,
            discovery: Mutex::new(None),
        }
    }
    /// `admission` is the existing launch-token + private admission-secret
    /// proof. A closure keeps the body unread until that proof succeeded.
    pub fn dispatch(
        &self,
        admission: Result<(), OidcFailure>,
        read_body: impl FnOnce() -> Result<Vec<u8>, OidcFailure>,
        now_ms: u64,
    ) -> HttpReply {
        if let Err(error) = admission {
            return error.reply();
        }
        match read_body() {
            Ok(body) => self.execute(&body, now_ms),
            Err(error) => error.reply(),
        }
    }
    /// In-process shell calls may use this only after the same admission gate;
    /// renderer HTTP must use `dispatch` so attacker bodies stay unread.
    pub fn execute(&self, bytes: &[u8], now_ms: u64) -> HttpReply {
        let result = (|| {
            if bytes.len() > MAX_REQUEST_BYTES {
                return Err(OidcFailure::new(400, "oidc_request_too_large"));
            }
            let body: Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
            let operation = parse_operation(&body)?;
            if matches!(operation, Operation::Config) {
                return Ok(self.configuration_reply());
            }
            let config = self
                .configuration
                .config
                .as_ref()
                .ok_or_else(|| OidcFailure::new(503, &self.configuration.reason))?;
            if let Operation::Begin { mode, .. } = operation {
                if !mode_enabled(config, mode) {
                    return Err(OidcFailure::new(400, "sign_in_method_unavailable"));
                }
            }
            if matches!(operation, Operation::Revoke(_)) && !self.supabase {
                return Ok(reply(200, json!({"ok":true,"outcome":"unsupported"})));
            }
            let discovery = self.discover(config, now_ms)?;
            match operation {
                Operation::Config => unreachable!(),
                Operation::Begin { mode, redirect } => {
                    self.begin(config, &discovery, mode, redirect)
                }
                Operation::Exchange {
                    code,
                    verifier,
                    redirect,
                } => {
                    let tokens = self.tokens(
                        &discovery,
                        &[
                            ("grant_type", "authorization_code"),
                            ("code", code),
                            ("redirect_uri", redirect),
                            ("client_id", &config.client_id),
                            ("code_verifier", verifier),
                        ],
                    )?;
                    if self.supabase {
                        self.custody.remember_tokens(&tokens)?;
                    }
                    Ok(reply(
                        200,
                        json!({"ok":true,"idToken":tokens.id_token,"refreshToken":tokens.refresh_token,"expiresInSeconds":tokens.expires_in_seconds}),
                    ))
                }
                Operation::Refresh(refresh) => {
                    let tokens = self.refresh(config, &discovery, refresh)?;
                    let reference = if self.supabase {
                        if tokens.id_token.as_ref().is_some_and(|id| !id.is_empty()) {
                            self.custody.remember_tokens(&tokens)?;
                            None
                        } else {
                            self.custody.remember_refresh(&tokens)?
                        }
                    } else {
                        None
                    };
                    Ok(reply(
                        200,
                        json!({"ok":true,"idToken":tokens.id_token,"refreshReference":reference,"refreshToken":tokens.refresh_token.as_deref().unwrap_or(refresh),"expiresInSeconds":tokens.expires_in_seconds}),
                    ))
                }
                Operation::Revoke(refresh) => {
                    let tokens = match self.refresh(config, &discovery, refresh) {
                        Err(error) if error.reason == "invalid_grant" => {
                            return Ok(reply(200, json!({"ok":true,"outcome":"already_ended"})))
                        }
                        value => value?,
                    };
                    let token = tokens
                        .access_token
                        .as_deref()
                        .filter(|token| !token.is_empty())
                        .ok_or_else(|| OidcFailure::new(503, "revocation_unavailable"))?;
                    let outcome = self.custody.revoke_access_token(token)?;
                    Ok(reply(200, json!({"ok":true,"outcome":outcome})))
                }
                Operation::EndSession(id_token) => {
                    let Some(endpoint) = discovery.end_session else {
                        return Ok(reply(200, json!({"ok":true,"url":null})));
                    };
                    let mut url = well_formed_url(&endpoint)
                        .ok_or_else(|| OidcFailure::new(400, "logout_request_invalid"))?;
                    let token = js_trim(id_token);
                    if token.is_empty() {
                        return Err(OidcFailure::new(400, "logout_request_invalid"));
                    }
                    url.set_fragment(None);
                    set_query(&mut url, "id_token_hint", token);
                    Ok(reply(200, json!({"ok":true,"url":url.as_str()})))
                }
            }
        })();
        result.unwrap_or_else(OidcFailure::reply)
    }
    /// `createCodevalancheWebOidcAuthorization`: the browser sign-in request
    /// for `mode`, redirecting to `redirect_uri`. Browser login never asks for
    /// offline access, and `reauthenticate` forces a fresh login at the provider.
    pub fn web_authorization(
        &self,
        mode: &str,
        redirect_uri: impl FnOnce() -> Result<String, WebFlowReason>,
        reauthenticate: bool,
        now_ms: u64,
    ) -> Result<AuthorizationRequest, WebFlowReason> {
        let config = self.configuration.config.as_ref().ok_or("web_oidc_unconfigured")?;
        if !mode_enabled(config, mode) {
            return Err("sign_in_method_unavailable");
        }
        let discovery = self.discover(config, now_ms).map_err(|_| "idp_unreachable")?;
        // The redirect is resolved after discovery, as the sign-in does.
        let redirect_uri = redirect_uri()?;
        let mut projected = config.clone();
        projected.scopes.retain(|scope| scope != "offline_access");
        let mut request = self
            .authorization_request(&projected, &discovery, mode, &redirect_uri)
            .map_err(|_| "oidc_operation_failed")?;
        if reauthenticate {
            set_query(&mut request.url, "prompt", "login");
            set_query(&mut request.url, "max_age", "0");
        }
        Ok(request)
    }

    /// `exchangeCodevalancheWebOidcCode`: the ID token an authorization code
    /// buys. No custody is touched: the browser flow admits it right away.
    pub fn web_exchange(
        &self,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        now_ms: u64,
    ) -> Result<String, WebFlowReason> {
        let config = self.configuration.config.as_ref().ok_or("web_oidc_unconfigured")?;
        let discovery = self.discover(config, now_ms).map_err(|_| "idp_unreachable")?;
        let tokens = self
            .tokens(
                &discovery,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", code),
                    ("redirect_uri", redirect_uri),
                    ("client_id", &config.client_id),
                    ("code_verifier", code_verifier),
                ],
            )
            .map_err(|failure| match failure.reason.as_str() {
                "invalid_grant" => "callback_already_used",
                "idp_unavailable" | "network_error" => "idp_unreachable",
                _ => "exchange_rejected",
            })?;
        tokens.id_token.filter(|token| !token.is_empty()).ok_or("exchange_rejected")
    }

    fn configuration_reply(&self) -> HttpReply {
        let config = self.configuration.config.as_ref();
        let status = match self.configuration.status {
            "configured" => "configured",
            "disabled" => "disabled",
            _ => "misconfigured",
        };
        reply(
            200,
            json!({"ok":true,"status":status,"capabilities":config.map(capabilities).unwrap_or_else(||json!({"signup":false,"enabledBrokers":[]})),"issuerUrl":config.map(|c|&c.issuer_url),"clientId":config.map(|c|&c.client_id),"fixedCallbackPort":config.and_then(|c|c.fixed_callback_port)}),
        )
    }
    fn discover(&self, config: &OidcConfig, now_ms: u64) -> Result<Discovery, OidcFailure> {
        // Hold the single-flight lock across discovery. A slow provider cannot
        // fan out requests for each concurrent login in the same host.
        let mut cache = self
            .discovery
            .lock()
            .map_err(|_| OidcFailure::new(503, "discovery_unavailable"))?;
        if let Some(cached) = cache
            .as_ref()
            .filter(|cached| now_ms.saturating_sub(cached.fetched_at) < DISCOVERY_TTL_MS)
        {
            return Ok(cached.document.clone());
        }
        let issuer = well_formed_url(&config.issuer_url)
            .ok_or_else(|| OidcFailure::new(503, "discovery_invalid"))?;
        if config.packaged && issuer.scheme() != "https" {
            return Err(OidcFailure::new(503, "discovery_invalid"));
        }
        let issuer_text = issuer.as_str().trim_end_matches('/');
        let response = self.request(
            "GET",
            &format!("{issuer_text}/.well-known/openid-configuration"),
            None,
            "",
        )?;
        if !(200..300).contains(&response.status) {
            return Err(OidcFailure::new(
                response.status,
                if retryable(response.status) {
                    "discovery_unavailable"
                } else {
                    "discovery_invalid"
                },
            ));
        }
        let value: Value = serde_json::from_slice(&response.body)
            .map_err(|_| OidcFailure::new(503, "discovery_invalid"))?;
        if !value.is_object() {
            return Err(OidcFailure::new(503, "discovery_invalid"));
        }
        if value["issuer"].as_str().unwrap_or("").trim_end_matches('/') != issuer_text {
            return Err(OidcFailure::new(503, "discovery_issuer_mismatch"));
        }
        let endpoint = |key: &str| -> Result<String, OidcFailure> {
            let url = value[key]
                .as_str()
                .and_then(well_formed_url)
                .ok_or_else(|| OidcFailure::new(503, "discovery_invalid"))?;
            if config.packaged && url.scheme() != "https" {
                return Err(OidcFailure::new(503, "discovery_invalid"));
            }
            Ok(url.into())
        };
        let authorization = endpoint("authorization_endpoint")?;
        let token = endpoint("token_endpoint")?;
        endpoint("jwks_uri")?;
        let end_session = value["end_session_endpoint"]
            .as_str()
            .and_then(well_formed_url);
        if config.packaged
            && end_session
                .as_ref()
                .is_some_and(|url| url.scheme() != "https")
        {
            return Err(OidcFailure::new(503, "discovery_invalid"));
        }
        let document = Discovery {
            authorization,
            token,
            end_session: end_session.map(Into::into),
        };
        *cache = Some(CachedDiscovery {
            fetched_at: now_ms,
            document: document.clone(),
        });
        Ok(document)
    }
    fn request(
        &self,
        method: &'static str,
        url: &str,
        content_type: Option<&'static str>,
        body: &str,
    ) -> Result<OidcHttpResponse, OidcFailure> {
        let response = self
            .transport
            .send(OidcHttpRequest {
                method,
                url,
                content_type,
                body,
                timeout_ms: 8_000,
                max_response_bytes: MAX_RESPONSE_BYTES,
            })
            .map_err(|error| {
                OidcFailure::new(
                    503,
                    if error.reason == "operation_canceled" {
                        "operation_canceled"
                    } else if method == "GET" {
                        "discovery_unavailable"
                    } else {
                        "network_error"
                    },
                )
            })?;
        if response.body.len() > MAX_RESPONSE_BYTES {
            return Err(OidcFailure::new(
                503,
                if method == "GET" {
                    "discovery_invalid"
                } else {
                    "exchange_invalid"
                },
            ));
        }
        Ok(response)
    }
    fn begin(
        &self,
        config: &OidcConfig,
        discovery: &Discovery,
        mode: &str,
        redirect: &str,
    ) -> Result<HttpReply, OidcFailure> {
        let request = self.authorization_request(config, discovery, mode, redirect)?;
        Ok(reply(
            200,
            json!({"ok":true,"url":request.url.as_str(),"state":request.state,"nonce":request.nonce,"codeVerifier":request.code_verifier,"issuerUrl":config.issuer_url,"clientId":config.client_id}),
        ))
    }
    /// The authorization request itself: the endpoint with the broker's hints,
    /// then the security-critical parameters written last.
    fn authorization_request(
        &self,
        config: &OidcConfig,
        discovery: &Discovery,
        mode: &str,
        redirect: &str,
    ) -> Result<AuthorizationRequest, OidcFailure> {
        let endpoint = if mode == "signup" {
            match config.registration_path.as_deref() {
                Some(path) if path.starts_with('/') => {
                    format!("{}{path}", config.issuer_url.trim_end_matches('/'))
                }
                Some(path) => path.into(),
                None => discovery.authorization.clone(),
            }
        } else {
            discovery.authorization.clone()
        };
        let mut url = well_formed_url(&endpoint)
            .ok_or_else(|| OidcFailure::new(503, "oidc_operation_failed"))?;
        if mode == "signup"
            && config
                .registration_path
                .as_ref()
                .is_some_and(|path| !path.starts_with('/'))
        {
            url.set_fragment(None);
        }
        if mode != "signup" && mode != "signin" {
            if let Some(hints) = config.idp_hints.get(mode) {
                for (key, value) in hints {
                    set_query(&mut url, key, value);
                }
            }
        }
        let mut verifier = [0; 32];
        let mut state = [0; 24];
        let mut nonce = [0; 24];
        self.entropy.fill(&mut verifier)?;
        self.entropy.fill(&mut state)?;
        self.entropy.fill(&mut nonce)?;
        let verifier = base64url(&verifier);
        let state = base64url(&state);
        let nonce = base64url(&nonce);
        let challenge = base64url(&Sha256::digest(verifier.as_bytes()));
        for (key, value) in [
            ("client_id", config.client_id.as_str()),
            ("redirect_uri", redirect),
            ("response_type", "code"),
            ("scope", &config.scopes.join(" ")),
            ("state", &state),
            ("nonce", &nonce),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ] {
            set_query(&mut url, key, value);
        }
        Ok(AuthorizationRequest { url, state, nonce, code_verifier: verifier })
    }
    fn refresh(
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
            // Any 4xx answer to a refresh (Supabase says refresh_token_not_found,
            // not invalid_grant) means the stored token is dead: sign out.
            // 408/425/429 and 5xx are already idp_unavailable.
            if error.reason == "exchange_invalid" && (400..500).contains(&error.status) {
                error.reason = "invalid_grant".into();
            }
            error
        })
    }
    fn tokens(
        &self,
        discovery: &Discovery,
        parameters: &[(&str, &str)],
    ) -> Result<OidcTokens, OidcFailure> {
        let body = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(parameters.iter().copied())
            .finish();
        let response = self.request(
            "POST",
            &discovery.token,
            Some("application/x-www-form-urlencoded"),
            &body,
        )?;
        if (300..400).contains(&response.status) {
            return Err(OidcFailure::new(503, "exchange_invalid"));
        }
        let value: Value = serde_json::from_slice(&response.body).map_err(|_| {
            OidcFailure::new(
                503,
                if retryable(response.status) {
                    "idp_unavailable"
                } else {
                    "exchange_invalid"
                },
            )
        })?;
        if !(200..300).contains(&response.status) {
            // Supabase Auth answers `{ error_code }` where the OAuth standard
            // says `{ error }`; the standard field wins when it is a string.
            let code = value["error"].as_str().or_else(|| value["error_code"].as_str());
            let reason = if retryable(response.status)
                || matches!(code, Some("temporarily_unavailable" | "server_error"))
            {
                "idp_unavailable"
            } else if code == Some("invalid_grant") {
                "invalid_grant"
            } else {
                "exchange_invalid"
            };
            return Err(OidcFailure::new(response.status, reason));
        }
        if !value.is_object() && !value.is_array() {
            return Err(OidcFailure::new(503, "exchange_invalid"));
        }
        if let Some(expires) = value.get("expires_in") {
            if !expires
                .as_f64()
                .is_some_and(|n| n.is_finite() && n > 0.0 && n <= 86400.0)
            {
                return Err(OidcFailure::new(503, "exchange_invalid"));
            }
        }
        let text = |key: &str| value[key].as_str().map(str::to_owned);
        Ok(OidcTokens {
            access_token: text("access_token"),
            id_token: text("id_token"),
            refresh_token: text("refresh_token"),
            expires_in_seconds: value["expires_in"].clone(),
        })
    }
}
fn parse_operation(value: &Value) -> Result<Operation<'_>, OidcFailure> {
    let object = value.as_object().ok_or_else(invalid)?;
    let exact = |keys: &[&str]| {
        object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
    };
    let text = |key: &str| max_text(&value[key], MAX_VALUE_BYTES).ok_or_else(invalid);
    let redirect = || -> Result<&str, OidcFailure> {
        let raw = max_text(&value["redirectUri"], 2048)
            .ok_or_else(|| OidcFailure::new(400, "redirect_uri_invalid"))?;
        let url = well_formed_url(raw)
            .filter(|url| url.scheme() == "http" && url.fragment().is_none() && is_loopback(url));
        if js_trim(raw) != raw || url.is_none() {
            return Err(OidcFailure::new(400, "redirect_uri_invalid"));
        }
        Ok(raw)
    };
    match value["action"].as_str() {
        Some("config") if exact(&["action"]) => Ok(Operation::Config),
        Some("begin")
            if exact(&["action", "mode", "redirectUri"])
                && matches!(
                    value["mode"].as_str(),
                    Some("signin" | "signup" | "google" | "apple" | "github")
                ) =>
        {
            Ok(Operation::Begin {
                mode: value["mode"].as_str().unwrap(),
                redirect: redirect()?,
            })
        }
        Some("exchange") if exact(&["action", "code", "codeVerifier", "redirectUri"]) => {
            Ok(Operation::Exchange {
                code: text("code")?,
                verifier: text("codeVerifier")?,
                redirect: redirect()?,
            })
        }
        Some("refresh") if exact(&["action", "refreshToken"]) => {
            Ok(Operation::Refresh(text("refreshToken")?))
        }
        Some("revoke") if exact(&["action", "refreshToken"]) => {
            Ok(Operation::Revoke(text("refreshToken")?))
        }
        Some("endSession") if exact(&["action", "idToken"]) => {
            Ok(Operation::EndSession(text("idToken")?))
        }
        _ => Err(invalid()),
    }
}
fn invalid() -> OidcFailure {
    OidcFailure::new(400, "oidc_request_invalid")
}
fn max_text(value: &Value, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|text| !text.is_empty() && text.len() <= max)
}
fn retryable(status: u16) -> bool {
    matches!(status, 408 | 425 | 429) || status >= 500
}
fn reply(status: u16, body: Value) -> HttpReply {
    HttpReply::json(status, body).no_store("no-store, max-age=0")
}
fn well_formed_url(text: &str) -> Option<Url> {
    Url::parse(js_trim(text)).ok().filter(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
    })
}
fn is_loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
fn mode_enabled(config: &OidcConfig, mode: &str) -> bool {
    match mode {
        "signin" => true,
        "signup" => config
            .registration_path
            .as_ref()
            .is_some_and(|path| !path.is_empty()),
        _ => config.enabled_brokers.iter().any(|value| value == mode),
    }
}
pub fn capabilities(config: &OidcConfig) -> Value {
    let brokers = ["google", "apple", "github"]
        .into_iter()
        .filter(|mode| config.enabled_brokers.iter().any(|value| value == mode))
        .collect::<Vec<_>>();
    json!({"signup":config.registration_path.as_ref().is_some_and(|path|!path.is_empty()),"enabledBrokers":brokers})
}
fn set_query(url: &mut Url, key: &str, value: &str) {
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
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut output = String::with_capacity((bytes.len() * 4).div_ceil(3));
    for chunk in bytes.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or(0) as usize;
        let c = chunk.get(2).copied().unwrap_or(0) as usize;
        output.push(ALPHABET[a >> 2] as char);
        output.push(ALPHABET[((a & 3) << 4) | (b >> 4)] as char);
        if chunk.len() > 1 {
            output.push(ALPHABET[((b & 15) << 2) | (c >> 6)] as char);
        }
        if chunk.len() > 2 {
            output.push(ALPHABET[c & 63] as char);
        }
    }
    output
}

/// Logout's existing CSRF policy. This makes no revocation decision; only the
/// shared session owner may end the session after this check succeeds.
pub fn logout_same_origin(
    request_url: &str,
    host: Option<&str>,
    origin: Option<&str>,
    fetch_site: Option<&str>,
) -> Result<(), &'static str> {
    if fetch_site.is_some_and(|site| {
        let site = js_trim(site).to_lowercase();
        !site.is_empty() && site != "same-origin" && site != "none"
    }) {
        return Err("sec-fetch-site rejected by logout CSRF guard");
    }
    let Some(origin) = origin.map(js_trim).filter(|origin| !origin.is_empty()) else {
        return Ok(());
    };
    let request_authority = host
        .map(js_trim)
        .filter(|host| !host.is_empty())
        .map(str::to_lowercase)
        .or_else(|| Url::parse(request_url).ok().map(|url| authority(&url)));
    let origin = Url::parse(origin).ok().map(|url| authority(&url));
    if request_authority
        .as_ref()
        .is_none_or(|host| host.is_empty())
        || origin != request_authority
    {
        return Err("origin rejected by logout CSRF guard");
    }
    Ok(())
}
fn authority(url: &Url) -> String {
    match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or("")),
        None => url.host_str().unwrap_or("").to_owned(),
    }
}

pub fn dev_signin_available(
    request_url: &str,
    headers: &HashMap<String, String>,
    env: &HashMap<String, String>,
) -> bool {
    let get = |key: &str| env.get(key).map(String::as_str);
    if !matches!(get("NODE_ENV"), Some("development" | "test"))
        || get("CODEVALANCHE_DEV_SIGNIN") != Some("1")
        || get("CODEVALANCHE_ALLOW_LOCAL_DEV") != Some("1")
        || get("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH") == Some("1")
    {
        return false;
    }
    let Ok(url) = Url::parse(request_url) else {
        return false;
    };
    if !is_loopback(&url) {
        return false;
    }
    let header = |key: &str| {
        headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.as_str())
    };
    let host = header("host")
        .map(str::to_owned)
        .unwrap_or_else(|| authority(&url));
    let normalized = js_trim(&host).to_lowercase();
    let loopback = Url::parse(&format!("http://{normalized}/"))
        .ok()
        .is_some_and(|parsed| {
            is_loopback(&parsed)
                && authority(&parsed) == normalized
                && parsed.path() == "/"
                && parsed.query().is_none()
                && parsed.fragment().is_none()
                && parsed.username().is_empty()
                && parsed.password().is_none()
        });
    let allowed = env
        .get("CODEVALANCHE_DESKTOP_ALLOWED_HOSTS")
        .is_some_and(|value| {
            value
                .split(',')
                .map(js_trim)
                .filter(|entry| !entry.is_empty() && entry.encode_utf16().count() <= 255)
                .take(16)
                .any(|entry| entry.eq_ignore_ascii_case(&normalized))
        });
    normalized.encode_utf16().count() <= 255
        && (loopback || allowed)
        && logout_same_origin(
            request_url,
            Some(&host),
            header("origin"),
            header("sec-fetch-site"),
        )
        .is_ok()
}
pub fn dev_signin_redirect(request_url: &str, candidate: Option<&str>) -> String {
    let Ok(request) = Url::parse(request_url) else {
        return String::new();
    };
    let fallback = request
        .join("/studio")
        .expect("HTTP origin accepts studio path");
    candidate
        .filter(|candidate| candidate.starts_with('/'))
        .and_then(|candidate| request.join(candidate).ok())
        .filter(|resolved| resolved.origin() == request.origin())
        .unwrap_or(fallback)
        .into()
}

#[cfg(test)]
#[path = "../../../../tests/settings/fn7-auth-native.rs"]
mod tests;
