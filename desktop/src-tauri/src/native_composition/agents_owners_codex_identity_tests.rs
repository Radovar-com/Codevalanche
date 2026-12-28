//! The Codex subscription identity: its scope and its refusals.
use super::*;
use base64::Engine;

pub(crate) const NOW: i64 = 1_800_000_000_000;

fn jwt(claims: serde_json::Value) -> String {
    let part = |v: serde_json::Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string());
    format!("{}.{}.c2ln", part(serde_json::json!({"alg":"none"})), part(claims))
}
pub(crate) fn auth(exp: i64) -> String {
    let claims = serde_json::json!({
        "sub": "user-sub",
        "email": " Person@Example.com ",
        "exp": exp,
        "https://api.openai.com/auth": {"chatgpt_account_id":"acct_123","chatgpt_user_id":"user_1","chatgpt_plan_type":"plus"},
    });
    serde_json::json!({
        "auth_mode": "chatgpt",
        "OPENAI_API_KEY": null,
        "tokens": {"id_token": jwt(claims.clone()), "access_token": jwt(claims), "refresh_token": "rt", "account_id": "acct_123"},
        "last_refresh": "2026-10-01T00:00:00.000Z",
    })
    .to_string()
}
fn home(contents: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("auth.json");
    std::fs::write(&file, contents).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    dir
}
fn code(result: AgentResult<store::ThreadIdentity>) -> String {
    result.err().map(|e| e.code).unwrap_or_default()
}

#[test]
fn the_scope_follows_account_bytes_file_and_home() {
    let dir = home(&auth(NOW / 1000 + 3600));
    let path = dir.path().to_string_lossy().into_owned();
    let first = subscription_identity(&path, "gpt-5", NOW).unwrap();
    assert_eq!(first.account.driver_id, "codex");
    assert_eq!(first.account.account_ref.as_deref(), Some("acct_123"));
    assert_eq!(first.codex_home, path);
    assert_eq!(subscription_identity(&format!("{path}/"), "gpt-5", NOW).unwrap(), first);
    let auth_stat = lstat(&dir.path().join("auth.json")).unwrap();
    let home_stat = lstat(dir.path()).unwrap();
    let sha = Sha256::digest(auth(NOW / 1000 + 3600).as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>();
    assert_eq!(
        first.account.credential_scope,
        store::subscription_credential_scope("acct_123", &sha, &auth_stat.file_identity(), &home_stat.directory_identity())
    );
    // Rewriting the same bytes moves the file's stamps, so the scope rotates.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(dir.path().join("auth.json"), auth(NOW / 1000 + 3600)).unwrap();
    assert_ne!(subscription_identity(&path, "gpt-5", NOW).unwrap().account.credential_scope, first.account.credential_scope);
}

#[test]
fn refusals_match_the_incumbent() {
    assert_eq!(code(subscription_identity("relative/home", "m", NOW)), "codex_runtime_identity_auth_invalid");
    let missing = tempfile::tempdir().unwrap();
    let path = missing.path().join("absent").to_string_lossy().into_owned();
    assert_eq!(code(subscription_identity(&path, "m", NOW)), "codex_runtime_identity_auth_absent");
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(code(subscription_identity(&empty.path().to_string_lossy(), "m", NOW)), "codex_runtime_identity_auth_absent");
    let expired = home(&auth(NOW / 1000 - 1));
    assert_eq!(code(subscription_identity(&expired.path().to_string_lossy(), "m", NOW)), "codex_runtime_identity_reconnect_required");
    let key = home(r#"{"auth_mode":"apikey","OPENAI_API_KEY":"sk"}"#);
    assert_eq!(code(subscription_identity(&key.path().to_string_lossy(), "m", NOW)), "codex_runtime_identity_auth_unsupported");
    let broken = home("{");
    assert_eq!(code(subscription_identity(&broken.path().to_string_lossy(), "m", NOW)), "codex_runtime_identity_auth_invalid");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let open = home(&auth(NOW / 1000 + 3600));
        std::fs::set_permissions(open.path().join("auth.json"), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(code(subscription_identity(&open.path().to_string_lossy(), "m", NOW)), "codex_runtime_identity_auth_invalid");
        let linked = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(open.path(), linked.path().join("home")).unwrap();
        let path = linked.path().join("home").to_string_lossy().into_owned();
        assert_eq!(code(subscription_identity(&path, "m", NOW)), "codex_runtime_identity_auth_invalid");
    }
}

/// A sign-in file that is a link, has a second name, is empty or is larger
/// than 1 MiB is not the person's own file: the run gets no account from it.
#[cfg(unix)]
#[test]
fn a_linked_empty_or_oversized_sign_in_file_is_refused() {
    let good = auth(NOW / 1000 + 3600);
    let refused = |dir: &tempfile::TempDir| code(subscription_identity(&dir.path().to_string_lossy(), "m", NOW));
    let padded = |bytes: usize| format!("{good}{}", " ".repeat(bytes - good.len()));

    let linked = home(&good);
    let file = linked.path().join("auth.json");
    std::fs::rename(&file, linked.path().join("real.json")).unwrap();
    std::os::unix::fs::symlink(linked.path().join("real.json"), &file).unwrap();
    assert_eq!(refused(&linked), "codex_runtime_identity_auth_invalid");

    let twice = home(&good);
    let second = twice.path().join("second.json");
    std::fs::hard_link(twice.path().join("auth.json"), &second).unwrap();
    assert_eq!(refused(&twice), "codex_runtime_identity_auth_invalid");
    std::fs::remove_file(&second).unwrap();
    assert_eq!(refused(&twice), "", "the same file with one name is accepted");

    assert_eq!(refused(&home("")), "codex_runtime_identity_auth_invalid");
    assert_eq!(refused(&home(&padded(1024 * 1024))), "", "the limit itself is accepted");
    assert_eq!(refused(&home(&padded(1024 * 1024 + 1))), "codex_runtime_identity_auth_invalid");
}
