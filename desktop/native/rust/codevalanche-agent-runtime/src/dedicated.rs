//! What Pi, Muse and OpenCode share (`piExternalAgentProvider.ts`,
//! `museExternalAgentProvider.ts`, `opencodeExternalAgentProvider.ts`): the
//! facts of one admitted run, and the door through which a managed API key
//! reaches the run's environment.
use crate::provider_routes::env::Env;

/// `CODEVALANCHE_ACP_API_KEY_PROVIDERS`.
pub const API_KEY_PROVIDERS: [&str; 8] = ["anthropic", "openai", "gemini", "deepseek", "grok", "zai", "moonshot", "meta"];

/// The run environment of a leased connection key (`createCodevalancheAcpEnvironment`
/// with a credential). Held only for the run.
#[derive(Clone)]
pub struct Lease {
    /// The variables the key adds (`<PROVIDER>_API_KEY`).
    pub environment: Env,
}
impl std::fmt::Debug for Lease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lease").finish_non_exhaustive()
    }
}
/// `codevalancheAcpCredentialBindingAvailable` plus the lease itself. The
/// connections owner (L5b/L5e) is the only implementation that returns one;
/// until it lands every managed key binding is refused.
pub trait Credentials: Send + Sync {
    fn lease(&self, connection_id: &str, provider_id: &str) -> Option<Lease>;
}
/// No connection owner is attached: no key binding is available.
pub struct NoCredentials;
impl Credentials for NoCredentials {
    fn lease(&self, _connection_id: &str, _provider_id: &str) -> Option<Lease> {
        None
    }
}

/// Names whose values must never reach the person or the journal.
pub fn secret_values(environment: &Env) -> Vec<String> {
    static CELL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = CELL.get_or_init(|| regex::Regex::new(r"(?i)KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL").expect("static pattern"));
    environment.iter().filter(|(name, _)| pattern.is_match(name)).map(|(_, value)| value.clone()).collect()
}
