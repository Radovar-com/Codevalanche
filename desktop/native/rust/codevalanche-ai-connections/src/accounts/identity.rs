//! n10 M0-8: which account a CLI login belongs to, as a digest.
//!
//! A run is bound to the account it started with. The CLI rewrites its login
//! file whenever it refreshes the token (same account, new token, new file
//! metadata), and Claude Code rewrites `.claude.json` for all kinds of state.
//! Neither is a change of account; only the account itself is. Never a
//! secret and never the account's name: only a digest of its ids, so a log or
//! an event can say "the account changed" and nothing more.
use super::profiles;
use std::path::Path;

/// What a login says about its account. Never a secret: only a digest.
#[derive(Clone, PartialEq, Eq)]
pub enum Identity {
    /// The digest of the account the login belongs to.
    Account(String),
    /// The login file is gone or empty.
    NoLogin,
    /// The file that names the account is there but cannot be read now (the
    /// CLI may be writing it): read it again before deciding anything.
    Unreadable,
    /// The login names no account (an API key, an older layout).
    NoAccount,
}
impl Identity {
    pub fn account(self) -> Option<String> {
        match self {
            Identity::Account(account) => Some(account),
            _ => None,
        }
    }
}

/// The login file is there and not empty (`None` otherwise).
fn login_present(path: &Path) -> Option<()> {
    super::claude::fingerprint(path).map(|_| ())
}

fn digest(harness: &str, parts: &[&str]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(format!("codevalanche.account_identity/{harness}/v1"));
    for part in parts {
        hash.update([0u8]);
        hash.update(part.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

/// A JSON file: `Ok(None)` when it does not exist, `Err` when it is there
/// but cannot be read or parsed.
fn document(path: &Path) -> Result<Option<serde_json::Value>, ()> {
    crate::storage::read_json(path).map_err(|_| ())
}

/// The app can explicitly name the same default folder the terminal
/// uses implicitly. A managed profile has no shared terminal metadata.
pub fn default_claude_home(home: &Path, env: &std::collections::BTreeMap<String, String>) -> bool {
    let Some(root) = env.get("HOME").or_else(|| env.get("USERPROFILE")) else { return false };
    let default = Path::new(root).join(".claude");
    home.is_absolute() && (home == default
        || (cfg!(windows) && home.to_string_lossy().eq_ignore_ascii_case(&default.to_string_lossy())))
}

/// Whether the terminal may have signed the shared login in to another account
/// than the one the app reads. Only fields present in both records are
/// compared. A file's modification time proves nothing: Claude Code rewrites
/// both for all kinds of state. `profileFetchedAt` does: every sign-in stamps
/// the record it writes with the time the account was read from the server.
/// A sign-in made in the app leaves the terminal's older record alone, so the
/// app's newer record is the account of the login, not a conflict.
pub fn conflicting_claude_accounts(home: &Path) -> bool {
    let Some(parent) = home.parent() else { return false };
    let Some(terminal) = profiles::read(&parent.join(".claude.json")) else { return false };
    let Some(local) = profiles::read(&home.join(".claude.json")) else { return false };
    let (local, terminal) = (&local["oauthAccount"], &terminal["oauthAccount"]);
    let differ = ["accountUuid", "organizationUuid", "emailAddress"].iter().any(|key| {
        let a = profiles::text(&local[*key]);
        let b = profiles::text(&terminal[*key]);
        a.zip(b).is_some_and(|(a, b)| a.to_lowercase() != b.to_lowercase())
    });
    // A terminal's record without a stamp is from before Claude Code wrote one:
    // it shows no newer sign-in, and an account that works stays connected.
    let read_at = |record: &serde_json::Value| record["profileFetchedAt"].as_f64();
    differ && read_at(terminal).is_some_and(|other| read_at(local).is_none_or(|own| other >= own))
}

/// Claude Code: `oauthAccount.accountUuid` and `organizationUuid` of the
/// `.claude.json` next to the login (the e-mail only when both ids are
/// missing), while `.credentials.json` is present. `named`: the home is a
/// `CLAUDE_CONFIG_DIR` folder, which keeps `.claude.json` inside it; the
/// default home keeps it beside it (`~/.claude.json`), as `usage` reads it.
/// The first of the two places where the file EXISTS decides (RV1 F2): an
/// old copy in the other place is never read while the first one is there.
pub fn claude_identity(home: &Path, named: bool) -> Identity {
    if login_present(&home.join(".credentials.json")).is_none() {
        return Identity::NoLogin;
    }
    let parent = home.parent().map(Path::to_path_buf);
    let candidates = if named { [Some(home.to_path_buf()), parent] } else { [parent, Some(home.to_path_buf())] };
    for folder in candidates.into_iter().flatten() {
        let record = match document(&folder.join(".claude.json")) {
            Ok(None) => continue,
            Ok(Some(record)) => record,
            Err(()) => return Identity::Unreadable,
        };
        let account = &record["oauthAccount"];
        let ids = (profiles::text(&account["accountUuid"]), profiles::text(&account["organizationUuid"]));
        return match ids {
            (None, None) => profiles::text(&account["emailAddress"])
                .map_or(Identity::NoAccount, |email| Identity::Account(digest("claude", &["email", &email.to_lowercase()]))),
            (account, organization) => {
                Identity::Account(digest("claude", &["ids", account.as_deref().unwrap_or(""), organization.as_deref().unwrap_or("")]))
            }
        };
    }
    Identity::NoAccount
}

/// Codex: `tokens.account_id` of `auth.json`, while it is present.
pub fn codex_identity(home: &Path) -> Identity {
    let path = home.join("auth.json");
    if login_present(&path).is_none() {
        return Identity::NoLogin;
    }
    match document(&path) {
        Ok(None) => Identity::NoLogin,
        Err(()) => Identity::Unreadable,
        Ok(Some(record)) => profiles::text(&record["tokens"]["account_id"])
            .map_or(Identity::NoAccount, |account| Identity::Account(digest("codex", &[&account]))),
    }
}

/// The account digest of a Claude login, when it names one now.
pub fn claude(home: &Path, named: bool) -> Option<String> {
    claude_identity(home, named).account()
}

/// The account digest of a Codex login, when it names one now.
pub fn codex(home: &Path) -> Option<String> {
    codex_identity(home).account()
}

#[cfg(test)]
#[path = "identity_tests.rs"]
mod tests;
