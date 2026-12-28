//! FN-7 account authentication in the shell, built once from the sidecar
//! environment the shell already prepared.
//!
//! Every arm that needs only the shell's own authority is answered here: the
//! offline account admission and its grant, the online (Supabase) account's
//! admission (its ID token read by `id_token`, its credential redeemed
//! from the shell's `custody`) and its grant, session issuance into the jar,
//! sign-out with the durable revocation record (and, for the online account,
//! the custody's withdrawal), the session projection, the development sign-in
//! fence and the OIDC protocol steps. What stays where its state lives, and
//! relays:
//!
//! * an identity change while Node is running, because Node's agent runs must
//!   be ended with it (`revokeCodevalancheDesktopAgentRuns*`) and only Node
//!   holds them until FN-3 owns the runtime: then Node admits and signs out,
//!   over the same custody (`custody_relay`); and
//! * an account backend other than Supabase, whose provisioning is a database
//!   only Node reaches.
pub mod accounts;
pub mod admission;
pub mod broker;
pub mod custody;
mod session_activity;
mod session_watch;
pub(crate) use session_watch::power_transition;
pub mod custody_relay;
pub mod id_token;
#[cfg(all(feature = "account-idle-probe", not(debug_assertions)))]
compile_error!("account-idle-probe requires a debug build");
#[cfg(all(feature = "account-idle-probe", debug_assertions))]
pub mod idle_probe;
pub mod local_profile;
pub mod routes;
pub mod store;
pub mod web_flow;
#[cfg(test)]
mod accounts_tests;
#[cfg(test)]
mod custody_tests;
#[cfg(test)]
mod local_profile_tests;
#[cfg(test)]
mod online_admission_tests;
#[cfg(test)]
mod oracle_tests;
#[cfg(test)]
mod sole_identity_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod web_flow_tests;

use crate::proxy::cookies::SessionCookieJar;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, OnceLock},
};
pub use store::SessionAuthority;

/// The public configuration the auth routes read from the sidecar environment.
#[derive(Clone, Default)]
pub struct AuthConfig {
    pub accounts_oidc: bool,
    pub supabase: bool,
    pub launch_token: String,
    pub admission_secret: String,
    pub offline_grace_days: f64,
    pub secure_cookie: bool,
    pub service_accounts: bool,
    /// `CODEVALANCHE_TRUST_PROXY_HEADERS`: callers are bucketed by a forwarded
    /// address only Node resolves, so its admissions stay there.
    pub trusts_proxy_headers: bool,
    /// The variables the dev-signin fence and the OIDC configuration read.
    pub values: HashMap<String, String>,
}

/// Node's JavaScript `String.prototype.trim` whitespace, enough for env values.
fn trimmed(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

impl AuthConfig {
    pub fn from_values(environment: &HashMap<&str, &str>) -> Self {
        let get = |key: &str| environment.get(key).copied();
        let node_env = get("NODE_ENV").unwrap_or("");
        let development = matches!(node_env, "development" | "test");
        let adapter = trimmed(get("CODEVALANCHE_IDENTITY_ADAPTER").unwrap_or("")).to_lowercase();
        let adapter = match adapter.as_str() {
            "local-dev" | "desktop-cookie" | "hmac-proxy" | "enterprise-oidc" => adapter,
            _ if get("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH") == Some("1") => "hmac-proxy".into(),
            _ => "local-dev".into(),
        };
        let service_accounts = get("CODEVALANCHE_SERVICE_MODE") == Some("accounts");
        // `resolveAdmissionOfflineGraceDays`: never unlimited, at most 30.
        let grace = get("CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS")
            .map(trimmed)
            .and_then(|raw| if raw.is_empty() { Some(0.0) } else { raw.parse::<f64>().ok() })
            .filter(|days| days.is_finite() && *days >= 0.0)
            .unwrap_or(30.0)
            .min(30.0);
        Self {
            accounts_oidc: get("CODEVALANCHE_ACCOUNTS_MODE") == Some("oidc"),
            supabase: get("CODEVALANCHE_ACCOUNTS_BACKEND") == Some("supabase"),
            launch_token: trimmed(get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN").unwrap_or("")).into(),
            admission_secret: trimmed(get("CODEVALANCHE_DESKTOP_ADMISSION_SECRET").unwrap_or("")).into(),
            offline_grace_days: grace,
            // `shouldUseSecureCodevalancheSessionCookie`.
            secure_cookie: service_accounts || (!development && adapter != "desktop-cookie"),
            service_accounts,
            trusts_proxy_headers: matches!(
                trimmed(get("CODEVALANCHE_TRUST_PROXY_HEADERS").unwrap_or("")).to_lowercase().as_str(),
                "1" | "true"
            ),
            values: environment
                .iter()
                .filter(|(key, _)| {
                    key.starts_with("CODEVALANCHE_") || matches!(**key, "NODE_ENV" | "PORT")
                })
                .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                .collect(),
        }
    }

    pub fn value(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(String::as_str)
    }
}

/// Whether Node may hold state an identity change must reach (its agent runs).
pub type NodeActivity = Arc<dyn Fn() -> bool + Send + Sync>;

pub struct AccountAuthority {
    pub config: AuthConfig,
    pub store: SessionAuthority,
    /// The online account's token custody, when the shell holds it: with
    /// `CODEVALANCHE_ACCOUNTS_BACKEND=supabase` and a TLS connector. Then
    /// Node holds none (`CUSTODY_ENV`) and asks through `custody_relay`.
    pub custody: Option<Arc<custody::SupabaseCustody>>,
    pub broker: broker::NativeBroker,
    pub admit_limit: admission::AdmitLimiter,
    node_activity: NodeActivity,
}

impl AccountAuthority {
    /// `None` when the environment carries no session secret Node would sign
    /// with: then nothing here can issue or revoke, and Node answers.
    pub fn from_values(environment: &HashMap<&str, &str>, node_activity: NodeActivity) -> Option<Self> {
        let config = AuthConfig::from_values(environment);
        let root = environment
            .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .map(|root| PathBuf::from(trimmed(root)))
            .filter(|root| !root.as_os_str().is_empty());
        let store = SessionAuthority::new(environment.get("CODEVALANCHE_SESSION_SECRET").copied()?, root)?;
        let custody = if config.supabase { custody::SupabaseCustody::system(&config.values) } else { None };
        let broker = broker::NativeBroker::from_config(&config, custody.clone());
        Some(Self { config, store, custody, broker, admit_limit: Default::default(), node_activity })
    }

    #[cfg(test)]
    pub fn with_broker(mut self, broker: broker::NativeBroker) -> Self {
        self.broker = broker;
        self
    }

    #[cfg(test)]
    pub fn with_custody(mut self, custody: Option<Arc<custody::SupabaseCustody>>) -> Self {
        self.custody = custody;
        self
    }

    pub fn node_holds_runs(&self) -> bool {
        (self.node_activity)()
    }
}

/// FN-7's own flag, the one its other row reads.
pub const FLAG: &str = "CODEVALANCHE_DESKTOP_FN7_NATIVE";
/// Tells the sidecar the shell holds the online account's custody, so Node
/// keeps none and asks through `custody_relay` (`supabaseDesktopAccount.ts`).
pub const CUSTODY_ENV: &str = "CODEVALANCHE_DESKTOP_ACCOUNT_CUSTODY";

static AUTHORITY: OnceLock<Arc<AccountAuthority>> = OnceLock::new();
static JAR: OnceLock<Arc<SessionCookieJar>> = OnceLock::new();

/// The authority this launch installed, if any.
pub fn installed() -> Option<Arc<AccountAuthority>> {
    AUTHORITY.get().cloned()
}

pub fn installed_jar() -> Option<Arc<SessionCookieJar>> {
    JAR.get().cloned()
}

/// A registered legacy supervisor may still own runs. A native-only launch
/// has no supervisor and therefore no legacy run owner.
fn node_running(origin: &str) -> bool {
    use crate::sidecar_supervisor::demand::DemandPhase;
    match crate::sidecar_supervisor::demand_registry::registered(origin) {
        Some(demand) => !matches!(demand.phase(), DemandPhase::Dormant | DemandPhase::Stopped),
        None => false,
    }
}

/// Installs the authority from the sidecar environment, once, before the
/// ingress and the account bridge are built. The flag is FN-7's own.
pub fn compose_at_boot(
    values: &mut std::collections::BTreeMap<String, String>,
    jar: &Arc<SessionCookieJar>,
) -> Result<bool, &'static str> {
    // Only this launch's decision tells Node who holds the custody.
    values.retain(|key, _| !key.eq_ignore_ascii_case(CUSTODY_ENV));
    if values.get(FLAG).map(String::as_str) != Some("1") {
        return Ok(false);
    }
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let origin = format!("http://127.0.0.1:{}", values.get("PORT").map(String::as_str).unwrap_or(""));
    let activity: NodeActivity = Arc::new(move || node_running(&origin));
    let authority = AccountAuthority::from_values(&refs, activity).ok_or("fn7_auth_secret_unavailable")?;
    #[cfg(all(feature = "account-idle-probe", debug_assertions))]
    let authority = idle_probe::prepare(authority, jar)?;
    let holds_custody = authority.custody.is_some();
    drop(refs);
    let authority = Arc::new(authority);
    if holds_custody {
        session_watch::start(&authority, values, jar)?;
    }
    let _ = JAR.set(jar.clone());
    AUTHORITY
        .set(authority)
        .map_err(|_| "fn7_auth_already_installed")?;
    if holds_custody {
        values.insert(CUSTODY_ENV.to_owned(), "shell".to_owned());
    }
    Ok(true)
}
