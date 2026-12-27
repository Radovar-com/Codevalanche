use super::*;
use std::fs;

const TOKEN: &str = "sk-ant-oat01-SECRET-TOKEN";

fn claude_home(dir: &Path) -> (std::path::PathBuf, BTreeMap<String, String>) {
    let home = dir.join("claude-home");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join(".credentials.json"), format!(r#"{{"claudeAiOauth":{{"accessToken":"{TOKEN}","refreshToken":"r1","expiresAt":1}}}}"#)).unwrap();
    state(&home, "acc-1", "org-1", 1);
    let env = BTreeMap::from([("CLAUDE_CONFIG_DIR".to_owned(), home.to_string_lossy().into_owned())]);
    (home, env)
}
/// Each write carries a later time than the one before, as in life: a fast disk
/// gives two writes in the same tick one time, and these are of one length.
fn state(home: &Path, account: &str, organization: &str, startups: u32) {
    static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let path = home.join(".claude.json");
    fs::write(&path, format!(r#"{{"numStartups":{startups},"projects":{{}},"oauthAccount":{{"accountUuid":"{account}","organizationUuid":"{organization}","emailAddress":"owner@example.com"}}}}"#)).unwrap();
    let written = std::time::SystemTime::now() + std::time::Duration::from_secs(WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    fs::OpenOptions::new().write(true).open(&path).unwrap().set_times(fs::FileTimes::new().set_modified(written)).unwrap();
}
fn later(path: &Path) {
    let file = fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(60))).unwrap();
}

/// Sol, M0 #8: Claude Code rewrites its login when it refreshes the token
/// (same content, a new mtime, or a new token) and `.claude.json` for its
/// own state. None of that is another account: the run keeps going.
#[test]
fn n10_m0_8_a_token_refresh_or_a_state_rewrite_does_not_end_the_run() {
    let dir = tempfile::tempdir().unwrap();
    let (home, env) = claude_home(dir.path());
    let binding = AccountBinding::observe(Provider::Claude, home.clone(), &env);
    assert!(matches!(binding.bound, Bound::Account(_)), "bound to the account");
    let login = home.join(".credentials.json");
    let same = fs::read(&login).unwrap();
    fs::write(&login, &same).unwrap();
    assert_eq!(binding.change(), None, "rewritten with the same content");
    later(&login);
    assert_eq!(binding.change(), None, "only the mtime changed");
    fs::write(&login, r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-NEW","refreshToken":"r2","expiresAt":2}}"#).unwrap();
    assert_eq!(binding.change(), None, "a new token on the same account");
    state(&home, "acc-1", "org-1", 2);
    assert_eq!(binding.change(), None, "Claude rewrote its state, not the account");
}

/// Another account, a login that is gone, or an account nobody can read
/// end the run (fail closed), and say only why.
#[test]
fn n10_m0_8_another_account_a_missing_login_or_an_unreadable_account_ends_the_run() {
    let dir = tempfile::tempdir().unwrap();
    let (home, env) = claude_home(dir.path());
    let binding = AccountBinding::observe(Provider::Claude, home.clone(), &env);
    state(&home, "acc-2", "org-1", 2);
    assert_eq!(binding.change(), Some(AccountChange::AccountChanged));
    state(&home, "acc-1", "org-2", 2);
    assert_eq!(binding.change(), Some(AccountChange::AccountChanged), "another organization");
    state(&home, "acc-1", "org-1", 3);
    assert_eq!(binding.change(), None);
    fs::write(home.join(".claude.json"), "{\"numStartups\":3,\"oauthAcc").unwrap();
    let started = std::time::Instant::now();
    assert_eq!(binding.change(), Some(AccountChange::AccountUnreadable));
    assert!(started.elapsed() >= UNREADABLE_RETRY_GAP * UNREADABLE_RETRIES, "read again before giving up");
    state(&home, "acc-1", "org-1", 4);
    fs::remove_file(home.join(".credentials.json")).unwrap();
    assert_eq!(binding.change(), Some(AccountChange::CredentialsMissing));
    // What the owner and the journal get: the reason, nothing that names the account.
    for change in [AccountChange::AccountChanged, AccountChange::CredentialsMissing, AccountChange::AccountUnreadable] {
        let error = super::super::account_stale(change);
        let said = format!("{} {} {:?}", error.code, error.message, error.details);
        assert_eq!(error.code, "native_account_credentials_stale");
        for secret in ["acc-1", "org-1", "owner@example.com", TOKEN, "r1"] {
            assert!(!said.contains(secret), "{said}");
        }
    }
}

#[test]
fn n10_m0_8_codex_is_bound_to_its_account_id_and_an_api_key_to_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let auth = dir.path().join("auth.json");
    let write = |account: &str, token: &str| fs::write(&auth, format!(r#"{{"tokens":{{"account_id":"{account}","access_token":"{token}"}}}}"#)).unwrap();
    write("acct-1", "t1");
    let binding = AccountBinding::observe(Provider::Codex, dir.path().to_owned(), &BTreeMap::new());
    write("acct-1", "t2");
    later(&auth);
    assert_eq!(binding.change(), None, "a refreshed Codex login");
    write("acct-2", "t2");
    assert_eq!(binding.change(), Some(AccountChange::AccountChanged));
    // A login that names no account stays bound to its file, as before.
    fs::write(&auth, r#"{"OPENAI_API_KEY":"sk-x"}"#).unwrap();
    let key = AccountBinding::observe(Provider::Codex, dir.path().to_owned(), &BTreeMap::new());
    assert!(matches!(key.bound, Bound::Login(Some(_))));
    later(&auth);
    assert_eq!(key.change(), Some(AccountChange::AccountChanged));
}

/// Writes `content` to `path` from another thread after `after`.
fn restore_later(path: &Path, content: Vec<u8>, after: std::time::Duration) -> std::thread::JoinHandle<()> {
    let path = path.to_owned();
    std::thread::spawn(move || {
        std::thread::sleep(after);
        fs::write(path, content).unwrap();
    })
}

/// RV1 F1: the CLI rewrites its login in place (truncate, then write) or
/// by delete and rename; caught in between, the login is read again.
#[test]
fn n10_m0_8_a_login_caught_mid_write_is_read_again_before_anything_ends() {
    let dir = tempfile::tempdir().unwrap();
    let (home, env) = claude_home(dir.path());
    let login = home.join(".credentials.json");
    let content = fs::read(&login).unwrap();
    let binding = AccountBinding::observe(Provider::Claude, home.clone(), &env);
    fs::write(&login, "").unwrap();
    let writer = restore_later(&login, content.clone(), std::time::Duration::from_millis(150));
    assert_eq!(binding.change(), None, "an empty login for an instant ends nothing");
    writer.join().unwrap();
    fs::remove_file(&login).unwrap();
    let writer = restore_later(&login, content.clone(), std::time::Duration::from_millis(150));
    assert_eq!(binding.change(), None, "a login gone for an instant ends nothing");
    writer.join().unwrap();
    fs::write(&login, "").unwrap();
    let started = std::time::Instant::now();
    assert_eq!(binding.change(), Some(AccountChange::CredentialsMissing));
    assert!(started.elapsed() >= UNREADABLE_RETRY_GAP * UNREADABLE_RETRIES, "read again before giving up");
    // A login bound to its file (no account named) is read again too.
    let codex = dir.path().join("codex");
    fs::create_dir_all(&codex).unwrap();
    fs::write(codex.join("auth.json"), r#"{"OPENAI_API_KEY":"sk-x"}"#).unwrap();
    let key = AccountBinding::observe(Provider::Codex, codex.clone(), &BTreeMap::new());
    assert!(matches!(key.bound, Bound::Login(Some(_))));
    let same = fs::read(codex.join("auth.json")).unwrap();
    let metadata = fs::metadata(codex.join("auth.json")).unwrap().modified().unwrap();
    fs::write(codex.join("auth.json"), "").unwrap();
    let path = codex.join("auth.json");
    let writer = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        fs::write(&path, same).unwrap();
        fs::OpenOptions::new().write(true).open(&path).unwrap().set_times(fs::FileTimes::new().set_modified(metadata)).unwrap();
    });
    let answer = key.change();
    writer.join().unwrap();
    assert_ne!(answer, Some(AccountChange::CredentialsMissing), "an empty key file for an instant is not a sign-out");
}

/// RV1 F4: a state file caught mid-write when the run starts is read
/// again, so the run is still bound to the account, not to the login file.
#[test]
fn n10_m0_8_a_state_file_caught_mid_write_at_the_start_still_binds_the_account() {
    let dir = tempfile::tempdir().unwrap();
    let (home, env) = claude_home(dir.path());
    let state_file = home.join(".claude.json");
    let content = fs::read(&state_file).unwrap();
    fs::write(&state_file, "{\"numStartups\":1,\"oauthAcc").unwrap();
    let writer = restore_later(&state_file, content, std::time::Duration::from_millis(150));
    let binding = AccountBinding::observe(Provider::Claude, home.clone(), &env);
    writer.join().unwrap();
    assert!(matches!(binding.bound, Bound::Account(_)), "bound to the account");
    fs::write(home.join(".credentials.json"), r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-NEW","refreshToken":"r2","expiresAt":2}}"#).unwrap();
    assert_eq!(binding.change(), None, "the first refresh after it ends nothing");
}

/// RV1 F2 through the binding: an old copy of the state file never
/// answers while the real one is being written.
#[test]
fn n10_m0_8_an_old_state_copy_never_ends_the_run_while_the_real_one_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let (home, env) = claude_home(dir.path());
    // `CLAUDE_CONFIG_DIR` home: the parent's `.claude.json` is the default account's.
    fs::write(dir.path().join(".claude.json"), r#"{"oauthAccount":{"accountUuid":"default","organizationUuid":"default"}}"#).unwrap();
    let binding = AccountBinding::observe(Provider::Claude, home.clone(), &env);
    let state_file = home.join(".claude.json");
    let content = fs::read(&state_file).unwrap();
    fs::write(&state_file, "{\"numStartups\":2,\"oauthAcc").unwrap();
    let writer = restore_later(&state_file, content, std::time::Duration::from_millis(150));
    assert_eq!(binding.change(), None, "the default account's copy is not this run's account");
    writer.join().unwrap();
}

/// The reads `change` makes for an account binding, scripted: what each read
/// returns, and how many reads were made. No files and no clocks.
fn scripted(reads: &[Identity]) -> (Option<AccountChange>, usize) {
    let mut left = reads.iter().cloned();
    let mut made = 0;
    let change = account_change("acc-a", || { made += 1; left.next().expect("no read past the script") }, || {});
    (change, made)
}
fn other(account: &str) -> Identity {
    Identity::Account(account.into())
}

/// Sol #24, S24-M08-01: a read that could not name the account, then an
/// old copy naming another account for an instant, then the run's own
/// account again: the first sight of the other account is not a
/// confirmation, so the run keeps going (the third read was made).
#[test]
fn n10_s24_m08_unreadable_then_another_account_once_then_its_own_keeps_the_run() {
    for (name, first) in [("unreadable", Identity::Unreadable), ("no login", Identity::NoLogin), ("no account", Identity::NoAccount)] {
        let (change, made) = scripted(&[first, other("acc-b"), other("acc-a")]);
        assert_eq!((change, made), (None, 3), "{name} -> B -> A");
    }
}

/// The control: the same other account read twice in a row ends the run.
#[test]
fn n10_s24_m08_unreadable_then_the_same_other_account_twice_ends_the_run() {
    let (change, made) = scripted(&[Identity::Unreadable, other("acc-b"), other("acc-b")]);
    assert_eq!((change, made), (Some(AccountChange::AccountChanged), 3));
    let (change, made) = scripted(&[other("acc-b"), other("acc-b")]);
    assert_eq!((change, made), (Some(AccountChange::AccountChanged), 2));
}

/// Two different other accounts are not one confirmed; nor is another
/// account seen for the first time at the last read: the run keeps going
/// and the next check reads again.
#[test]
fn n10_s24_m08_another_account_never_confirmed_by_a_second_read_does_not_end_the_run() {
    let (change, _) = scripted(&[other("acc-b"), Identity::Unreadable, other("acc-b"), other("acc-a")]);
    assert_eq!(change, None, "B, unreadable, B: not two in a row; then A");
    let (change, made) = scripted(&[Identity::Unreadable, Identity::Unreadable, Identity::Unreadable, other("acc-b")]);
    assert_eq!((change, made), (None, 4), "B first seen at the last read");
    let (change, _) = scripted(&[other("acc-b"), other("acc-c"), other("acc-b"), other("acc-c")]);
    assert_eq!(change, None, "never the same other account twice in a row");
}

/// Unchanged: a login that stays unreadable or missing still ends the run.
#[test]
fn n10_s24_m08_an_account_that_stays_unreadable_or_missing_still_ends_the_run() {
    let unreadable = [Identity::Unreadable, Identity::Unreadable, Identity::Unreadable, Identity::Unreadable];
    assert_eq!(scripted(&unreadable), (Some(AccountChange::AccountUnreadable), 4));
    let gone = [Identity::Unreadable, Identity::NoLogin, Identity::NoLogin, Identity::NoLogin];
    assert_eq!(scripted(&gone), (Some(AccountChange::CredentialsMissing), 4));
}

/// RV1 R1: the CLI replaces `.claude.json` by delete and rename; for an
/// instant the file is missing and an old copy in the other place (here
/// the default account's, beside a `CLAUDE_CONFIG_DIR` home) answers.
/// Another account is read once more before the run ends.
#[test]
fn n10_m0_8_a_state_file_missing_for_an_instant_never_ends_the_run_through_an_old_copy() {
    let dir = tempfile::tempdir().unwrap();
    let (home, env) = claude_home(dir.path());
    fs::write(dir.path().join(".claude.json"), r#"{"oauthAccount":{"accountUuid":"default","organizationUuid":"default"}}"#).unwrap();
    let binding = AccountBinding::observe(Provider::Claude, home.clone(), &env);
    let state_file = home.join(".claude.json");
    let content = fs::read(&state_file).unwrap();
    fs::remove_file(&state_file).unwrap();
    let writer = restore_later(&state_file, content, std::time::Duration::from_millis(50));
    assert_eq!(binding.change(), None, "the old copy answered for an instant only");
    writer.join().unwrap();
    // Still another account after the second read: the run ends.
    fs::remove_file(&state_file).unwrap();
    let started = std::time::Instant::now();
    assert_eq!(binding.change(), Some(AccountChange::AccountChanged));
    assert!(started.elapsed() >= UNREADABLE_RETRY_GAP, "read once more first");
}
