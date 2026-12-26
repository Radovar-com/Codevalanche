//! The desktop OIDC broker (`codevalanche_desktop_host_domain::auth`) bound to
//! the shell: public configuration from the sidecar environment, the OS
//! CSPRNG, and a governed HTTPS door with no redirects, a deadline and a byte
//! bound enforced while reading. The Supabase token custody is the shell's
//! when the authority holds one (`custody::SupabaseCustody`): exchange,
//! refresh and provider revocation then answer here. Without one they are
//! refused here and relayed to Node, which then holds the custody.
use super::AuthConfig;
use codevalanche_desktop_host_domain::{
    auth::{
        capabilities, resolve_public_configuration, AccountTokenCustody, OidcBroker, OidcConfiguration, OidcFailure,
        OidcHttpRequest, OidcHttpResponse, OidcTokens, OidcTransport, SystemOidcEntropy,
    },
    HttpReply,
};
use serde_json::Value;
use std::{
    io::Read,
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::Arc,
    time::Duration,
};

/// Every OIDC action, and whether it needs a Supabase account's token custody
/// (which is Node's when the shell holds none).
pub fn needs_custody(action: &str, supabase: bool) -> bool {
    supabase && matches!(action, "exchange" | "refresh" | "revoke")
}

pub(super) fn public_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 192 && b == 0)
                || (a == 192 && b == 88 && c == 99)
                || (a == 198 && (b == 18 || b == 19))
                || (a == 198 && b == 51 && c == 100)
                || (a == 203 && b == 0 && c == 113))
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            s[0] & 0xe000 == 0x2000
                && s[0] != 0x2002
                && !(s[0] == 0x2001 && (s[1] < 0x200 || s[1] == 0xdb8))
                && !(s[0] == 0x3fff && s[1] & 0xf000 == 0)
        }
    }
}

/// `selectCodevalancheMainOidcOutboundClass`: a loopback identity provider
/// (the local Accounts stack) uses the loopback door, anything else the
/// remote one. Each door connects only to addresses of its own class, and the
/// others an answer carries are left out rather than refusing the host.
pub(super) fn admitted(host: &str, addresses: &[SocketAddr]) -> Vec<SocketAddr> {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    let loopback_door = host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    addresses
        .iter()
        .copied()
        .filter(|address| if loopback_door { address.ip().is_loopback() } else { account_address(&address.ip()) })
        .collect()
}

/// An address the account service may be reached at: a public one, or the two
/// kinds a working network answers in its place. IPv6-only networks (mobile
/// hotspots) translate a public IPv4 address under 64:ff9b::/96, and VPN and
/// proxy apps answer every name from 198.18.0.0/15. The host is fixed and its
/// certificate is checked, so neither can stand in for the service.
pub(super) fn account_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) if v4.octets()[0] == 198 && matches!(v4.octets()[1], 18 | 19) => true,
        IpAddr::V6(v6) if v6.segments()[..6] == [0x64, 0xff9b, 0, 0, 0, 0] => {
            let [.., a, b, c, d] = v6.octets();
            public_address(&IpAddr::from([a, b, c, d]))
        }
        _ => public_address(ip),
    }
}

/// The governed HTTPS door: resolved and classified before connecting, pinned
/// to exactly those addresses, no redirect, bounded in time and bytes.
pub struct GovernedTransport {
    connector: Arc<native_tls::TlsConnector>,
    /// Test identity providers listen on loopback without a public name.
    allow_plain_loopback: bool,
    /// What the app calls itself on every account request (see `client_user_agent`).
    user_agent: String,
}

impl GovernedTransport {
    pub fn system(version: Option<&str>) -> Option<Self> {
        Some(Self { connector: Arc::new(native_tls::TlsConnector::new().ok()?), allow_plain_loopback: false, user_agent: client_user_agent(version) })
    }

    /// A loopback test identity provider over plain HTTP. Never constructed
    /// outside tests: production keeps HTTPS and the address classes.
    #[cfg(test)]
    pub fn plain_loopback_for_tests() -> Self {
        Self { connector: Arc::new(native_tls::TlsConnector::new().expect("tls")), allow_plain_loopback: true, user_agent: client_user_agent(None) }
    }
}

/// How the app introduces itself to the account server: product, exact
/// version and system, e.g. `Codevalanche-Desktop/1.1.78+6 (Windows)`.
/// The owner reads it on each session to know which version a person signed
/// in with and which one they run now. It names the build only: nothing about
/// the person or what they do. A version with unexpected characters is dropped.
pub(super) fn client_user_agent(version: Option<&str>) -> String {
    let version = version
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 64 && v.bytes().all(|c| c.is_ascii_alphanumeric() || b".-+_".contains(&c)))
        .unwrap_or("unknown");
    format!("Codevalanche-Desktop/{version} ({})", if cfg!(windows) { "Windows" } else { std::env::consts::OS })
}

impl OidcTransport for GovernedTransport {
    fn send(&self, request: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure> {
        let unavailable = || OidcFailure::new(503, "network_error");
        let url = url::Url::parse(request.url).map_err(|_| unavailable())?;
        let host = url.host_str().ok_or_else(unavailable)?.to_owned();
        let port = url.port_or_known_default().ok_or_else(unavailable)?;
        let plain = url.scheme() == "http";
        if !(url.scheme() == "https" || (plain && self.allow_plain_loopback))
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(unavailable());
        }
        let addresses: Vec<SocketAddr> = (host.as_str(), port).to_socket_addrs().map_err(|_| unavailable())?.collect();
        let addresses = admitted(&host, &addresses);
        if addresses.is_empty() || (plain && !addresses.iter().all(|a| a.ip().is_loopback())) {
            return Err(unavailable());
        }
        let expected = format!("{host}:{port}");
        let pinned = addresses.clone();
        let timeout = Duration::from_millis(request.timeout_ms.max(1));
        let agent = ureq::AgentBuilder::new()
            .tls_connector(self.connector.clone())
            .user_agent(&self.user_agent)
            .redirects(0)
            .timeout(timeout)
            .resolver(move |netloc: &str| {
                if netloc == expected { Ok(pinned.clone()) } else { Err(std::io::Error::other("unapproved DNS name")) }
            })
            .build();
        let call = agent.request(request.method, url.as_str());
        let call = match request.content_type {
            Some(kind) => call.set("content-type", kind),
            None => call,
        };
        let outcome = if request.method == "GET" { call.call() } else { call.send_string(request.body) };
        let response = match outcome {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(_) => return Err(unavailable()),
        };
        let status = response.status();
        let mut body = Vec::new();
        response
            .into_reader()
            .take(request.max_response_bytes as u64 + 1)
            .read_to_end(&mut body)
            .map_err(|_| unavailable())?;
        if body.len() > request.max_response_bytes {
            return Err(OidcFailure::new(503, "idp_unavailable"));
        }
        Ok(OidcHttpResponse { status, body })
    }
}

/// Without the shell's custody, a Supabase account's stays with Node (see the
/// module note); the callers never reach these then, and refuse rather than pretend.
struct NodeHeldCustody;
impl AccountTokenCustody for NodeHeldCustody {
    fn remember_tokens(&self, _: &OidcTokens) -> Result<(), OidcFailure> {
        Err(OidcFailure::new(503, "account_custody_unavailable"))
    }
    fn remember_refresh(&self, _: &OidcTokens) -> Result<Option<String>, OidcFailure> {
        Err(OidcFailure::new(503, "account_custody_unavailable"))
    }
    fn revoke_access_token(&self, _: &str) -> Result<String, OidcFailure> {
        Err(OidcFailure::new(503, "account_custody_unavailable"))
    }
}

/// The broker this launch answers OIDC protocol steps with. Its discovery
/// cache lives as long as the authority, so its collaborators do too.
pub struct NativeBroker {
    broker: Option<OidcBroker<'static>>,
    pub supabase: bool,
    /// The custody actions answer here (the shell holds the custody).
    pub native_custody: bool,
    /// `projectCodevalancheWebOidcCapabilities` of the resolved configuration,
    /// `None` when it did not resolve (`web_oidc_unconfigured`).
    pub web_capabilities: Option<Value>,
}

impl NativeBroker {
    /// `resolveCodevalancheDesktopAuthConfig` over the configuration file the
    /// shell already chose for the sidecar (`CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH`).
    pub fn from_config(config: &AuthConfig, custody: Option<Arc<super::custody::SupabaseCustody>>) -> Self {
        // `resolveCodevalancheDesktopAuthConfigCandidates` as Node's routes call
        // it: the override, then the copy beside the module, under the
        // sidecar's working directory. The first that exists is read; one that
        // cannot be read is invalid, as a JSON that does not parse.
        let candidates = [
            config.value("CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH").map(str::trim).filter(|path| !path.is_empty()).map(std::path::PathBuf::from),
            config
                .value("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY")
                .filter(|path| !path.trim().is_empty())
                .map(|cwd| std::path::Path::new(cwd.trim()).join("lib/desktop/runtime-shared/creator-desktop-auth-config.json")),
        ];
        let file = candidates
            .into_iter()
            .flatten()
            .find(|path| path.exists())
            .map(|path| std::fs::read(path).unwrap_or_default());
        let configuration = resolve_public_configuration(
            &config.values,
            file.as_deref(),
            config.value("NODE_ENV") == Some("production"),
        );
        match GovernedTransport::system(config.value("CODEVALANCHE_DESKTOP_CURRENT_VERSION")) {
            Some(transport) => Self::with_custody(configuration, Box::new(transport), config.supabase, custody),
            None => Self {
                web_capabilities: configuration.config.as_ref().map(capabilities),
                broker: None,
                supabase: config.supabase,
                native_custody: false,
            },
        }
    }

    /// A broker over a scripted transport and fixed randomness (tests only).
    #[cfg(test)]
    pub fn with_entropy(
        configuration: OidcConfiguration,
        transport: Box<dyn OidcTransport>,
        entropy: Box<dyn codevalanche_desktop_host_domain::auth::OidcEntropy>,
        supabase: bool,
    ) -> Self {
        let transport: &'static dyn OidcTransport = Box::leak(transport);
        let entropy: &'static dyn codevalanche_desktop_host_domain::auth::OidcEntropy = Box::leak(entropy);
        let web_capabilities = configuration.config.as_ref().map(capabilities);
        let broker = OidcBroker::new(configuration, transport, entropy, &NodeHeldCustody, supabase);
        Self { broker: Some(broker), supabase, native_custody: false, web_capabilities }
    }

    pub fn with(configuration: OidcConfiguration, transport: Box<dyn OidcTransport>, supabase: bool) -> Self {
        Self::with_custody(configuration, transport, supabase, None)
    }

    /// A broker whose custody actions use the shell's custody when one is
    /// given (built once per authority, so leaking it is bounded).
    pub fn with_custody(
        configuration: OidcConfiguration,
        transport: Box<dyn OidcTransport>,
        supabase: bool,
        custody: Option<Arc<super::custody::SupabaseCustody>>,
    ) -> Self {
        let transport: &'static dyn OidcTransport = Box::leak(transport);
        let web_capabilities = configuration.config.as_ref().map(capabilities);
        let native_custody = custody.is_some();
        let holder: &'static dyn AccountTokenCustody = match custody {
            Some(custody) => Box::leak(Box::new(super::custody::BrokerCustody(custody))),
            None => &NodeHeldCustody,
        };
        let broker = OidcBroker::new(configuration, transport, &SystemOidcEntropy, holder, supabase);
        Self { broker: Some(broker), supabase, native_custody, web_capabilities }
    }

    /// `createCodevalancheWebOidcAuthorization` (see the domain's `web_authorization`).
    pub fn web_authorization(
        &self,
        mode: &str,
        redirect_uri: impl FnOnce() -> Result<String, &'static str>,
        reauthenticate: bool,
        now_ms: u64,
    ) -> Result<codevalanche_desktop_host_domain::auth::AuthorizationRequest, &'static str> {
        self.broker.as_ref().ok_or("web_oidc_unconfigured")?.web_authorization(mode, redirect_uri, reauthenticate, now_ms)
    }

    /// `exchangeCodevalancheWebOidcCode`: the ID token an authorization code buys.
    pub fn web_exchange(&self, code: &str, code_verifier: &str, redirect_uri: &str, now_ms: u64) -> Result<String, &'static str> {
        self.broker.as_ref().ok_or("web_oidc_unconfigured")?.web_exchange(code, code_verifier, redirect_uri, now_ms)
    }

    fn relays(&self, action: &str) -> bool {
        !self.native_custody && needs_custody(action, self.supabase)
    }

    /// The broker's answer to `body`, or `None` when this action is Node's
    /// (custody) or no broker could be built.
    pub fn execute(&self, body: &Value, now_ms: u64) -> Option<HttpReply> {
        let action = body.get("action").and_then(Value::as_str).unwrap_or("");
        if self.relays(action) {
            return None;
        }
        let bytes = serde_json::to_vec(body).ok()?;
        Some(self.broker.as_ref()?.execute(&bytes, now_ms))
    }

    /// The raw-bytes form for HTTP, where the body may not even parse.
    pub fn execute_bytes(&self, bytes: &[u8], now_ms: u64) -> Option<HttpReply> {
        if let Ok(body) = serde_json::from_slice::<Value>(bytes) {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("");
            if self.relays(action) {
                return None;
            }
        }
        Some(self.broker.as_ref()?.execute(bytes, now_ms))
    }
}
