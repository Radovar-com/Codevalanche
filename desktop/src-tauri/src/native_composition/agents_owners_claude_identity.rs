//! The Claude subscription route's account binding: the credential
//! fingerprint the run starts with, the official `auth status` answer read for
//! this run, and the account scope (`{accountRef, configDir}`) its session
//! records are bound to. FN-2 owns the fingerprint and the probe
//! (`codevalanche_ai_connections::accounts::claude`). The CLI's own status is
//! the only gate (signed in or not).
use codevalanche_agent_runtime::{runtime::plan_stores::claude_sessions as store, AgentError, AgentResult};
use codevalanche_ai_connections::{
    accounts::{claude, process::owned_executable, profiles::Provider},
    Context,
};
use std::{collections::BTreeMap, path::PathBuf};

fn failure(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}

/// `resolveCodevalancheDesktopClaudeConfigDir`: CLAUDE_CONFIG_DIR, else
/// `<HOME or USERPROFILE>/.claude`, normalized as the session store reads it.
pub fn config_dir(env: &BTreeMap<String, String>) -> Option<String> {
    let value = |name: &str| env.get(name).map(|v| store::js_trim(v).to_owned()).filter(|v| !v.is_empty());
    if let Some(dir) = value("CLAUDE_CONFIG_DIR") {
        return store::normalize_absolute_path(&dir);
    }
    let home = value("HOME")
        .or_else(|| value("USERPROFILE"))
        .or_else(|| std::env::home_dir().map(|home| home.to_string_lossy().into_owned()))?;
    let separator = std::path::MAIN_SEPARATOR;
    store::normalize_absolute_path(&format!("{home}{separator}.claude"))
}

/// `readClaudeAccountRef`: the probe's lower-cased email, 1 to 320 UTF-16 units.
fn account_ref(account: Option<String>) -> Option<String> {
    account.filter(|a| (1..=320).contains(&a.encode_utf16().count()))
}

/// One run's verified binding: what its session record is read and written under.
pub struct ClaudeAccount {
    pub credential_fingerprint: String,
    pub account_scope: Option<store::AccountScope>,
    context: Context,
    home: PathBuf,
}

/// The run's binding over FN-2's live context with the reservation's own launch
/// environment (its CLAUDE_CONFIG_DIR). The CLI's own `auth status` answer is
/// the only check: refuses with `claude_cli_not_signed_in` when there is no
/// credential or the CLI does not report a signed-in subscription. Which
/// account that is no longer has to equal a stored connection's, and a login
/// the CLI refreshes in between is not a refusal. The CLI asked is the one the
/// owner chose for the run: the launch environment does not carry that choice.
pub fn bind(mut context: Context, mut environment: BTreeMap<String, String>) -> AgentResult<ClaudeAccount> {
    let chosen = owned_executable(&context, Provider::Claude);
    if let Some(path) = chosen.as_ref().and_then(|chosen| chosen.path.to_str()) {
        environment.insert("CODEVALANCHE_CLAUDE_CLI_PATH".into(), path.to_owned());
    }
    context.env = environment;
    let home = Provider::Claude.home(&context).ok_or_else(|| failure("claude_cli_not_signed_in"))?;
    let (probe, _) = claude::probe_for_run(&context, &home);
    if !probe.signed_in() {
        return Err(failure("claude_cli_not_signed_in"));
    }
    let credential_fingerprint = probe.fingerprint.ok_or_else(|| failure("claude_cli_not_signed_in"))?;
    let account_scope = match account_ref(probe.account) {
        Some(account_ref) => Some(store::AccountScope {
            account_ref,
            config_dir: config_dir(&context.env).ok_or_else(|| failure("claude_cli_not_signed_in"))?,
        }),
        None => None,
    };
    Ok(ClaudeAccount { credential_fingerprint, account_scope, context, home })
}

impl ClaudeAccount {
    /// The fingerprint the session is recorded under once the turn ends. The
    /// official CLI may have refreshed its login (a new file, a new
    /// fingerprint); a finished turn is recorded under whatever the credential
    /// is now, with no second `auth status`.
    pub fn publication_fingerprint(&self) -> AgentResult<String> {
        let mut context = self.context.clone();
        context.now_ms = super::agents_owners_codex_identity::now_ms();
        Ok(claude::detect(&context, &self.home).fingerprint.unwrap_or_else(|| self.credential_fingerprint.clone()))
    }
}

#[cfg(test)]
#[path = "agents_owners_claude_identity_tests.rs"]
pub(crate) mod tests;
