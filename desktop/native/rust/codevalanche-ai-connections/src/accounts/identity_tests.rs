use super::*;
use std::fs;

fn claude_home(dir: &Path, account: &str, organization: &str, extra: &str) -> std::path::PathBuf {
    let home = dir.join(".claude");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join(".credentials.json"), r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-SECRET","refreshToken":"r1"}}"#).unwrap();
    fs::write(dir.join(".claude.json"), format!(r#"{{"oauthAccount":{{"accountUuid":"{account}","organizationUuid":"{organization}","emailAddress":"a@example.com"}},"numStartups":{extra}}}"#)).unwrap();
    home
}

#[test]
fn n10_m0_8_claude_identity_is_the_account_not_the_login_file() {
    let dir = tempfile::tempdir().unwrap();
    let home = claude_home(dir.path(), "acc-1", "org-1", "1");
    let first = claude(&home, false).expect("an account");
    // A token refresh and a state rewrite: same account.
    fs::write(home.join(".credentials.json"), r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-OTHER","refreshToken":"r2"}}"#).unwrap();
    claude_home(dir.path(), "acc-1", "org-1", "2");
    assert_eq!(claude(&home, false).as_deref(), Some(first.as_str()));
    assert!(!first.contains("acc-1") && !first.contains("org-1") && !first.contains("example.com"), "only a digest");
    // Another account or organization.
    claude_home(dir.path(), "acc-2", "org-1", "2");
    assert_ne!(claude(&home, false).as_deref(), Some(first.as_str()));
    claude_home(dir.path(), "acc-1", "org-2", "2");
    assert_ne!(claude(&home, false).as_deref(), Some(first.as_str()));
    // No login file, or an empty one: no identity.
    fs::write(home.join(".credentials.json"), "").unwrap();
    assert_eq!(claude(&home, false), None);
    fs::remove_file(home.join(".credentials.json")).unwrap();
    assert_eq!(claude(&home, false), None);
}

#[test]
fn n10_m0_8_claude_identity_falls_back_to_the_email_only_without_ids() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("named");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join(".credentials.json"), "{\"claudeAiOauth\":{}}").unwrap();
    fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"A@Example.com"}}"#).unwrap();
    let by_email = claude(&home, true).expect("the e-mail");
    fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"a@example.com"}}"#).unwrap();
    assert_eq!(claude(&home, true).as_deref(), Some(by_email.as_str()));
    fs::write(home.join(".claude.json"), "{\"oauthAccount\":{}}").unwrap();
    assert_eq!(claude(&home, true), None, "nothing names the account");
    fs::write(home.join(".claude.json"), "{\"oauthAc").unwrap();
    assert_eq!(claude(&home, true), None, "unreadable");
}

#[test]
fn n10_m0_8_codex_identity_is_the_account_id() {
    let dir = tempfile::tempdir().unwrap();
    let write = |account: &str, token: &str| fs::write(dir.path().join("auth.json"), format!(r#"{{"tokens":{{"account_id":"{account}","access_token":"{token}"}}}}"#)).unwrap();
    write("acct-1", "t1");
    let first = codex(dir.path()).expect("an account");
    write("acct-1", "t2");
    assert_eq!(codex(dir.path()).as_deref(), Some(first.as_str()));
    write("acct-2", "t2");
    assert_ne!(codex(dir.path()).as_deref(), Some(first.as_str()));
    fs::write(dir.path().join("auth.json"), r#"{"OPENAI_API_KEY":"sk-x"}"#).unwrap();
    assert_eq!(codex(dir.path()), None, "an API key has no account id");
}

/// RV1 F2: the first `.claude.json` that exists decides; an old copy in
/// the other place is never read while the first is being written.
#[test]
fn n10_m0_8_an_unreadable_first_state_file_never_falls_back_to_an_old_copy() {
    let dir = tempfile::tempdir().unwrap();
    let home = claude_home(dir.path(), "acc-1", "org-1", "1");
    // An old copy inside the default home names another account.
    fs::write(home.join(".claude.json"), r#"{"oauthAccount":{"accountUuid":"old","organizationUuid":"old"}}"#).unwrap();
    let first = claude(&home, false).expect("the account beside the home");
    fs::write(dir.path().join(".claude.json"), "{\"oauthAccount\":{\"accountU").unwrap();
    assert!(claude_identity(&home, false) == Identity::Unreadable, "read again, never the old copy");
    // Only when the first file does not exist is the other place read.
    fs::remove_file(dir.path().join(".claude.json")).unwrap();
    assert_ne!(claude(&home, false).as_deref(), Some(first.as_str()));
    assert!(matches!(claude_identity(&home, false), Identity::Account(_)));
    // No login at all, and a state file that names nobody.
    fs::write(home.join(".claude.json"), "{}").unwrap();
    assert!(claude_identity(&home, false) == Identity::NoAccount);
    fs::remove_file(home.join(".credentials.json")).unwrap();
    assert!(claude_identity(&home, false) == Identity::NoLogin);
    // Codex: an auth file caught mid-write is unreadable, not "no account".
    fs::write(dir.path().join("auth.json"), "{\"tokens\":{\"acc").unwrap();
    assert!(codex_identity(dir.path()) == Identity::Unreadable);
}
