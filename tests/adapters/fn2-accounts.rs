use super::AccountService;
use crate::{
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, sync::Arc};
#[test]
#[cfg(windows)]
fn fn2_accounts_native_executable_lease_blocks_replacement_until_released() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let path = root.path().join("isolated-codex.exe");
    fs::write(&path, b"native executable identity").unwrap();
    ctx.env
        .insert("FN2_CODEX_EXECUTABLE".into(), path.display().to_string());
    let owned = super::process::owned_executable(&ctx, super::profiles::Provider::Codex).unwrap();
    assert_eq!(owned.path, path);
    assert!(
        fs::write(&path, b"replacement").is_err(),
        "Native launch must keep the verified binary immutable until the child owns it"
    );
    drop(owned);
    fs::write(&path, b"replacement").unwrap();
}
struct NoTransport;
impl HttpTransport for NoTransport {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("accounts must use native CLI")
    }
}
struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unused".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unused".into())
    }
}
fn context(dir: &std::path::Path) -> Context {
    let home = dir.join("isolated-home");
    fs::create_dir_all(&home).unwrap();
    Context::new(
        dir.to_path_buf(),
        BTreeMap::from([
            ("HOME".into(), home.display().to_string()),
            ("USERPROFILE".into(), home.display().to_string()),
        ]),
        1_800_000_000_000,
        Arc::new(NoTransport),
        Arc::new(NoSecrets),
    )
    .unwrap()
}
fn response(
    service: &AccountService,
    ctx: &Context,
    method: &str,
    path: &str,
    body: Value,
) -> (u16, Value) {
    let r = service
        .handle(
            ctx,
            &Request::new(method, &format!("/api/codevalanche-desktop/{path}"), body),
        )
        .expect("owned");
    (r.status, serde_json::from_slice(&r.body).unwrap())
}
#[test]
fn fn2_accounts_empty_lists_have_exact_capacity_and_explicit_home() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    for provider in ["claude", "codex"] {
        assert_eq!(
            response(
                &service,
                &ctx,
                "GET",
                &format!("{provider}/accounts"),
                Value::Null
            ),
            (
                200,
                json!({"ok":true,"accounts":[],"capacity":{"connectionCount":0,"limit":10,"atLimit":false,"canAdd":true}})
            )
        );
    }
    assert!(!root.path().join("claude-account-profiles").exists());
}
#[test]
fn fn2_accounts_alias_is_trimmed_persisted_and_legacy_fallback_is_live() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("claude-account-profiles/acct_01234567");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join(".claude.json"),
        r#"{"oauthAccount":{"emailAddress":" Test@Example.com "}}"#,
    )
    .unwrap();
    fs::write(home.join("creator-profile.json"), r#"{"alias":"Old"}"#).unwrap();
    let (_, v) = response(&service, &ctx, "GET", "claude/accounts", Value::Null);
    assert_eq!(v["accounts"][0]["alias"], "Old");
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "claude/accounts",
        json!({"action":"alias","profileId":"acct_01234567","alias":"  Work  "}),
    );
    assert_eq!(status, 200);
    assert_eq!(v["accounts"][0]["accountRef"], "test@example.com");
    assert_eq!(v["accounts"][0]["alias"], "Work");
    assert_eq!(
        fs::read_to_string(home.join("codevalanche-profile.json")).unwrap(),
        "{\"alias\":\"Work\"}\n"
    );
    assert_eq!(v["accounts"][0]["credentialPresent"], false);
    assert_eq!(v["accounts"][0]["signedIn"], false);
    assert_eq!(
        response(
            &service,
            &ctx,
            "POST",
            "claude/accounts",
            json!({"action":"remove","profileId":"../acct_01234567"})
        )
        .0,
        404
    );
    assert!(home.exists());
    assert_eq!(
        response(
            &service,
            &ctx,
            "POST",
            "claude/accounts",
            json!({"action":"remove","profileId":"acct_01234567"})
        )
        .1,
        json!({"ok":true,"accounts":[]})
    );
    assert!(!home.exists());
}
#[test]
fn fn2_accounts_capacity_refuses_before_cli_spawn_and_keeps_excess() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    ctx.env
        .insert("ANTHROPIC_API_KEY".into(), "fixture-key".into());
    let service = AccountService::new();
    for n in 0..9 {
        fs::create_dir_all(
            root.path()
                .join(format!("claude-account-profiles/acct_{n:08x}")),
        )
        .unwrap();
    }
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "claude/accounts",
        json!({"action":"create"}),
    );
    assert_eq!(status, 409);
    assert_eq!(v["capacity"]["connectionCount"], 10);
    assert_eq!(v["message"], "This provider already has 10 connections.");
    assert_eq!(v["accounts"].as_array().unwrap().len(), 9);
}
#[test]
fn fn2_accounts_stale_authority_blocks_alias_without_disk_write() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("codex-account-profiles/acct_01234567");
    fs::create_dir_all(&home).unwrap();
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH".into(),
        "stale".into(),
    );
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "codex/accounts",
        json!({"action":"alias","profileId":"acct_01234567","alias":"forbidden"}),
    );
    assert_eq!(status, 409);
    assert_eq!(
        v["message"],
        "Codevalanche credential authority changed. Restart Codevalanche, then retry."
    );
    assert!(!home.join("codevalanche-profile.json").exists());
}
#[test]
fn fn2_accounts_hardlinked_alias_cannot_mutate_external_file() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("codex-account-profiles/acct_01234567");
    fs::create_dir_all(&home).unwrap();
    let target = root.path().join("external.json");
    fs::write(&target, "keep").unwrap();
    fs::hard_link(&target, home.join("codevalanche-profile.json")).unwrap();
    assert_eq!(
        response(
            &service,
            &ctx,
            "POST",
            "codex/accounts",
            json!({"action":"alias","profileId":"acct_01234567","alias":"forbidden"})
        )
        .0,
        400
    );
    assert_eq!(fs::read_to_string(target).unwrap(), "keep");
}
#[test]
fn fn2_accounts_unknown_action_and_auth_errors_preserve_contract() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    assert_eq!(
        response(
            &service,
            &ctx,
            "POST",
            "claude/auth",
            json!({"action":"bad"})
        ),
        (400, json!({"ok":false,"message":"Unknown action: bad"}))
    );
    assert_eq!(
        response(
            &service,
            &ctx,
            "POST",
            "codex/auth",
            json!({"action":"bad"})
        )
        .1,
        json!({"ok":false,"launched":false,"statusCode":400,"message":"Unsupported Codex auth action.","command":null,"args":[],"error":"unsupported_codex_auth_action"})
    );
    assert!(service
        .handle(&ctx, &Request::new("GET", "/api/other", Value::Null))
        .is_none());
}
fn jwt(claims: Value) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    format!(
        "{}.{}.c2ln",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
    )
}
/// The native source-home loader (like the original Node one) refuses a Codex
/// subscription credential that other POSIX accounts can read; a fixture written
/// under the default umask is 0644 there, so source-home fixtures are made private.
fn write_private_codex_auth(path: &std::path::Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
}
fn codex_auth(account: &str) -> Value {
    let claims = json!({"sub":"fixture-user","exp":2_000_000_000_i64,"email":"User@Example.com","https://api.openai.com/auth":{"chatgpt_account_id":account,"chatgpt_user_id":"user","chatgpt_plan_type":"plus"}});
    json!({"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":jwt(claims.clone()),"access_token":jwt(claims),"refresh_token":"fixture-refresh","account_id":account},"last_refresh":"2026-10-28T00:00:00Z"})
}

#[test]
fn subscription_checks_refusals_are_bound_to_the_original_login_and_home() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(dir.path());
    let first = dir.path().join("first");
    let second = dir.path().join("second");
    for home in [&first, &second] {
        fs::create_dir(home).unwrap();
        write_private_codex_auth(&home.join("auth.json"), &serde_json::to_vec(&codex_auth("fixture")).unwrap());
    }
    let initial = super::codex::credential_fingerprint(&first).unwrap();
    let other = super::codex::credential_fingerprint(&second).unwrap();
    assert!(super::codex::record_run_refusal(&ctx, &first, &initial));
    assert!(super::codex::run_refused(&ctx, &first));
    assert!(!super::codex::run_refused(&ctx, &second));
    assert!(super::codex::record_run_refusal(&ctx, &second, &other));
    assert!(super::codex::run_refused(&ctx, &first));
    write_private_codex_auth(&first.join("auth.json"), &serde_json::to_vec(&codex_auth("replacement-account")).unwrap());
    assert!(!super::codex::record_run_refusal(&ctx, &first, &initial));
    assert!(!super::codex::run_refused(&ctx, &first));
    assert!(super::codex::run_refused(&ctx, &second));
    let note = fs::read_to_string(ctx.user_data.join("codex-run-refusals.json")).unwrap();
    assert!(!note.contains("fixture-refresh"));
    assert!(!note.contains("replacement-account"));
}

#[test]
fn fn2_accounts_codex_identity_validates_both_jwts_and_reads_rotation_live() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("codex-account-profiles/acct_01234567");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&codex_auth("account-a")).unwrap(),
    )
    .unwrap();
    let (_, first) = response(&service, &ctx, "GET", "codex/accounts", Value::Null);
    assert_eq!(first["accounts"][0]["accountRef"], "account-a");
    assert_eq!(first["accounts"][0]["email"], "user@example.com");
    assert_eq!(first["accounts"][0]["planTier"], "plus");
    assert_eq!(first["accounts"][0]["signedIn"], true);
    fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&codex_auth("account-b")).unwrap(),
    )
    .unwrap();
    let (_, second) = response(&service, &ctx, "GET", "codex/accounts", Value::Null);
    assert_eq!(second["accounts"][0]["accountRef"], "account-b");
    assert_ne!(
        second["accounts"][0]["connectionId"],
        first["accounts"][0]["connectionId"]
    );
    let mut malformed = codex_auth("account-b");
    malformed["tokens"]["access_token"] = codex_auth("account-a")["tokens"]["access_token"].clone();
    fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&malformed).unwrap(),
    )
    .unwrap();
    let (_, v) = response(&service, &ctx, "GET", "codex/accounts", Value::Null);
    assert_eq!(v["accounts"][0]["accountRef"], Value::Null);
    assert_eq!(v["accounts"][0]["signedIn"], false);
}
#[test]
fn fn2_accounts_codex_expiration_accepts_javascript_safe_integer_semantics() {
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    for case in oracle["codexExpirations"].as_array().unwrap() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("codex");
        fs::create_dir(&home).unwrap();
        let claims = json!({"sub":"fixture-user","exp":serde_json::from_str::<Value>(case["exp"].as_str().unwrap()).unwrap(),"https://api.openai.com/auth":{"chatgpt_account_id":"fixture-account","chatgpt_user_id":"fixture-user","chatgpt_plan_type":"plus"}});
        let token = jwt(claims);
        fs::write(home.join("auth.json"),serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{"id_token":token,"access_token":token,"refresh_token":"fixture-refresh","account_id":"fixture-account"}})).unwrap()).unwrap();
        assert_eq!(
            super::profiles::codex_identity(&home, 1_800_000_000_000).is_some(),
            case["selected"] == true,
            "{}",
            case["exp"]
        );
    }
}
#[test]
fn fn2_accounts_codex_structural_expiry_refusal_is_reconnect_not_malformed_json() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = root.path().join("source-codex");
    fs::create_dir(&home).unwrap();
    let claims = json!({"sub":"fixture-user","https://api.openai.com/auth":{"chatgpt_account_id":"fixture-account","chatgpt_user_id":"fixture-user"}});
    let token = jwt(claims);
    write_private_codex_auth(&home.join("auth.json"),&serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{"id_token":token,"access_token":token,"refresh_token":"fixture-refresh","account_id":"fixture-account"}})).unwrap());
    ctx.env
        .insert("CODEX_HOME".into(), home.display().to_string());
    let error = super::metadata_home::PreparedMetadataHome::prepare(&ctx)
        .err()
        .unwrap();
    assert_eq!(error, "source_auth_reconnect_required");
}
#[test]
fn fn2_accounts_codex_posix_permission_policy_is_separate_from_jwt_shape() {
    for (mode, uid, own, platform, expected) in [
        (
            0o644,
            1000,
            Some(1000),
            "darwin",
            "group_or_other_accessible",
        ),
        (0o600, 2000, Some(1000), "darwin", "not_owned_by_this_user"),
        (0o600, 1000, Some(1000), "linux", "ok"),
        (0o777, 2000, Some(1000), "win32", "ok"),
    ] {
        assert_eq!(
            super::profiles::codex_permission_reason(mode, uid, own, platform),
            expected
        );
    }
}
fn fixture() -> std::path::PathBuf {
    static FIXTURE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    FIXTURE
        .get_or_init(|| {
            let dir = tempfile::tempdir().unwrap().keep();
            let source = dir.join("fixture.rs");
            let executable = dir.join(if cfg!(windows) {
                "fixture.exe"
            } else {
                "fixture"
            });
            fs::write(&source, include_str!("fn2-accounts-fixture.rs")).unwrap();
            let result = std::process::Command::new("rustup")
                .args(["run", "1.100.1", "rustc", "--edition=2021"])
                .arg(&source)
                .arg("-o")
                .arg(&executable)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            executable
        })
        .clone()
}
#[test]
fn fn2_accounts_windows_native_claude_probe_records_exact_credential_and_withdraws_rotation() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("isolated-home/.claude");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join(".credentials.json"),
        "opaque fixture owned by CLI",
    )
    .unwrap();
    ctx.env.insert(
        "CODEVALANCHE_ENTITLEMENTS_API_TOKEN".into(),
        "unrelated-provider-secret".into(),
    );
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        fixture().display().to_string(),
    );
    ctx.env.insert("FN2_CLI_MODE".into(), "claude".into());
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH".into(),
        root.path()
            .join("claude-auth-verification.json")
            .display()
            .to_string(),
    );
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(status, 200);
    assert_eq!(v["signedIn"], true, "{v}");
    assert_eq!(v["accountRef"], "fixture@example.com");
    assert_eq!(v["plan"], "max");
    assert_eq!(v["version"], Value::Null);
    let marker: Value = serde_json::from_slice(
        &fs::read(root.path().join("claude-auth-verification.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(marker["version"], 3);
    assert_eq!(marker["state"], "verified");
    ctx.now_ms += 10_001;
    ctx.env.insert(
        "FN2_ROTATE_CREDENTIAL".into(),
        home.join(".credentials.json").display().to_string(),
    );
    let (_, v) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(v["signedIn"], false);
    assert_eq!(v["accountRef"], Value::Null);
    assert_eq!(v["plan"], Value::Null);
}
#[test]
fn fn2_accounts_windows_native_codex_status_and_token_stdin_only() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let service = AccountService::new();
    ctx.env.insert(
        "FN2_CODEX_EXECUTABLE".into(),
        fixture().display().to_string(),
    );
    ctx.env.insert("FN2_CLI_MODE".into(), "codex".into());
    let proof = root.path().join("stdin-proof");
    ctx.env
        .insert("FN2_STDIN_PROOF".into(), proof.display().to_string());
    let (status, v) = response(&service, &ctx, "GET", "codex/auth", Value::Null);
    assert_eq!(status, 200);
    assert_eq!(v["auth"]["authenticated"], true, "{v}");
    assert_eq!(v["auth"]["authMode"], "chatgpt");
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "codex/auth",
        json!({"action":"access_token_login","accessToken":" fixture-secret-token "}),
    );
    assert_eq!(status, 200);
    assert_eq!(v["ok"], true);
    assert_eq!(fs::read_to_string(proof).unwrap(), "stdin-only");
    assert!(!serde_json::to_string(&v)
        .unwrap()
        .contains("fixture-secret-token"));
}
#[test]
fn fn2_accounts_metadata_home_sanitizes_tokens_and_withdraws_exact_source_rotation() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = root.path().join("source-codex");
    fs::create_dir(&home).unwrap();
    ctx.env
        .insert("CODEX_HOME".into(), home.display().to_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(
            home.join("auth.json"),
            serde_json::to_vec(&codex_auth("account-a")).unwrap(),
        )
        .unwrap();
        fs::set_permissions(home.join("auth.json"), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            super::metadata_home::PreparedMetadataHome::prepare(&ctx)
                .err()
                .as_deref(),
            Some("source_auth_insecure_permissions"),
            "A POSIX credential readable by other accounts is refused before any copy"
        );
        assert!(!root.path().join(".native-codex-metadata").exists());
    }
    write_private_codex_auth(
        &home.join("auth.json"),
        &serde_json::to_vec(&codex_auth("account-a")).unwrap(),
    );
    ctx.env
        .insert("OPENAI_API_KEY".into(), "must-never-reach-metadata".into());
    ctx.env
        .insert("NODE_OPTIONS".into(), "must-never-reach-metadata".into());
    let prepared = super::metadata_home::PreparedMetadataHome::prepare(&ctx).unwrap();
    let path = prepared.home.clone();
    assert_ne!(path, home);
    assert!(path.starts_with(root.path()));
    let auth: Value = serde_json::from_slice(&fs::read(path.join("auth.json")).unwrap()).unwrap();
    assert!(auth["tokens"]["refresh_token"]
        .as_str()
        .unwrap()
        .starts_with("codevalanche-disabled-refresh-"));
    assert!(prepared.context.env("OPENAI_API_KEY").is_none());
    assert!(prepared.context.env("NODE_OPTIONS").is_none());
    assert!(prepared.assert_current().is_ok());
    fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&codex_auth("account-b")).unwrap(),
    )
    .unwrap();
    assert!(prepared.assert_current().is_err());
    drop(prepared);
    assert!(!path.exists());
    assert!(home.join("auth.json").exists());
}
#[test]
fn fn2_accounts_request_string_limits_count_code_points_like_zod() {
    // zod 4 counts code points (scripts/fn3/zod-length-oracle.mts): 1025
    // emoji pass `max(1024)` in no measure, 513 emoji (1026 UTF-16 units) do.
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("codex-account-profiles/acct_01234567");
    fs::create_dir_all(&home).unwrap();
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "codex/accounts",
        json!({"action":"alias","profileId":"acct_01234567","alias":"😀".repeat(1025)}),
    );
    assert_eq!(status, 400);
    assert_eq!(v["error"], "Unknown account action.");
    assert!(!home.join("codevalanche-profile.json").exists());
    let (status, _) = response(
        &service,
        &ctx,
        "POST",
        "codex/accounts",
        json!({"action":"alias","profileId":"acct_01234567","alias":"😀".repeat(513)}),
    );
    assert_eq!(status, 200);
}
#[test]
fn fn2_accounts_codex_login_waits_for_delayed_auth_url_and_owns_process() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let service = AccountService::new();
    ctx.env.insert(
        "FN2_CODEX_EXECUTABLE".into(),
        fixture().display().to_string(),
    );
    ctx.env.insert("FN2_DELAY_URL_MS".into(), "750".into());
    ctx.env.insert("FN2_LOGIN_LINGER".into(), "1".into());
    let start = std::time::Instant::now();
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "codex/auth",
        json!({"action":"login"}),
    );
    assert_eq!(status, 202);
    assert_eq!(
        v["authUrl"],
        "https://auth.openai.com/oauth/authorize?fixture=1"
    );
    assert!(start.elapsed() >= std::time::Duration::from_millis(700));
    let start = std::time::Instant::now();
    drop(service);
    assert!(start.elapsed() < std::time::Duration::from_secs(2));
}
#[test]
fn fn2_accounts_metadata_refuses_managed_host_config() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = root.path().join("source-codex");
    fs::create_dir(&home).unwrap();
    write_private_codex_auth(
        &home.join("auth.json"),
        &serde_json::to_vec(&codex_auth("account-a")).unwrap(),
    );
    ctx.env
        .insert("CODEX_HOME".into(), home.display().to_string());
    let programdata = root.path().join("programdata");
    fs::create_dir_all(programdata.join("OpenAI/Codex")).unwrap();
    fs::write(
        programdata.join("OpenAI/Codex/config.toml"),
        "forced_login_method='api'",
    )
    .unwrap();
    ctx.env
        .insert("FN2_PROGRAMDATA".into(), programdata.display().to_string());
    let prepared = super::metadata_home::PreparedMetadataHome::prepare(&ctx);
    if cfg!(windows) {
        assert_eq!(
            prepared.err().as_deref(),
            Some("host_config_isolation_failed")
        );
    } else {
        // ProgramData is the Windows managed-config root. POSIX hosts are guarded by
        // the fixed /etc/codex (and macOS Application Support) files instead, which a
        // test cannot plant; the Windows root must not leak into that decision.
        let host_managed = [
            "/etc/codex/config.toml",
            "/etc/codex/managed_config.toml",
            "/etc/codex/requirements.toml",
            "/Library/Application Support/OpenAI/Codex/config.toml",
        ]
        .iter()
        .any(|path| fs::symlink_metadata(path).is_ok());
        match prepared {
            Ok(_) => assert!(!host_managed),
            Err(error) => {
                assert!(host_managed, "{error}");
                assert_eq!(error, "host_config_isolation_failed");
            }
        }
    }
}
#[test]
fn fn2_accounts_absent_codex_and_stale_claude_preserve_original_messages() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let service = AccountService::new();
    let (status, v) = response(&service, &ctx, "GET", "codex/auth", Value::Null);
    assert_eq!(status, 503);
    assert_eq!(v["auth"]["message"],"The Codex runtime included with Codevalanche is unavailable; update or reinstall Codevalanche");
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH".into(),
        "stale".into(),
    );
    let (status, v) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"login"}),
    );
    assert_eq!(status, 409);
    assert_eq!(v["message"],"Codevalanche credential authority changed. Restart Codevalanche, then retry the Claude action.");
}
#[test]
fn fn2_accounts_display_alias_truncates_at_64_utf16_units() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    let home = root.path().join("codex-account-profiles/acct_01234567");
    fs::create_dir_all(&home).unwrap();
    let (_, v) = response(
        &service,
        &ctx,
        "POST",
        "codex/accounts",
        json!({"action":"alias","profileId":"acct_01234567","alias":"😀".repeat(40)}),
    );
    assert_eq!(v["accounts"][0]["alias"], "😀".repeat(32));
}
#[test]
fn fn2_accounts_display_alias_keeps_only_whole_characters_at_utf16_boundary() {
    // Maintainer explicitly approved whole scalar characters plus explicit invalid
    // UTF16 wire refusal, rather than creating an isolated surrogate with slice.
    for provider in ["claude", "codex"] {
        for (prefix, expected_emoji) in [(63, false), (62, true)] {
            let root = tempfile::tempdir().unwrap();
            let ctx = context(root.path());
            let service = AccountService::new();
            let home = root
                .path()
                .join(format!("{provider}-account-profiles/acct_01234567"));
            fs::create_dir_all(&home).unwrap();
            let input = format!("{}😀", "a".repeat(prefix));
            let expected = format!(
                "{}{}",
                "a".repeat(prefix),
                if expected_emoji { "😀" } else { "" }
            );
            let (status, response) = response(
                &service,
                &ctx,
                "POST",
                &format!("{provider}/accounts"),
                json!({"action":"alias","profileId":"acct_01234567","alias":input}),
            );
            assert_eq!(status, 200);
            assert_eq!(response["accounts"][0]["alias"], expected);
            assert!(expected.encode_utf16().count() <= 64);
            let mut bytes = serde_json::to_vec(&json!({"alias":expected})).unwrap();
            bytes.push(b'\n');
            assert_eq!(
                fs::read(home.join("codevalanche-profile.json")).unwrap(),
                bytes
            );
        }
    }
}
#[test]
fn fn2_accounts_marker_without_os_home_stays_under_explicit_context() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    ctx.env.clear();
    let path = super::claude::marker_path(&ctx, &root.path().join("claude-config"));
    assert!(path.is_absolute());
    assert!(path.starts_with(root.path()));
}
#[test]
#[cfg(windows)]
fn fn2_accounts_codex_source_home_keeps_windows_terminal_profile_precedence() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    ctx.env.insert(
        "HOME".into(),
        root.path().join("different-home").display().to_string(),
    );
    assert_eq!(
        super::profiles::Provider::Codex.inherited_home(&ctx).unwrap(),
        root.path().join("isolated-home/.codex")
    );
}
#[test]
fn fn2_accounts_codex_login_refuses_explicit_home_outside_managed_authority() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("profile");
    fs::create_dir(&profile).unwrap();
    let mut ctx = context(&profile);
    ctx.env.insert(
        "FN2_CODEX_EXECUTABLE".into(),
        fixture().display().to_string(),
    );
    let foreign = root.path().join("foreign-home");
    let service = AccountService::new();
    // A selected account must never silently fall back to another one.
    let (status, reason) = super::codex::launch(&ctx, Some(&foreign), false, &service.logins).unwrap_err();
    assert_eq!(status, 500);
    assert_eq!(reason, super::process::validate_codex_auxiliary_home(&profile, &foreign).unwrap_err());
    assert!(!profile.join("providers/codex-subscription").exists());
    assert!(!root.path().join("foreign-home").exists());

    // An inherited hint is different. Since F7 the route ignores a foreign
    // hint and starts login in the app-owned home, even for an empty account.
    ctx.env.insert("CODEVALANCHE_DESKTOP_CODEX_HOME".into(), foreign.display().to_string());
    assert_eq!(super::process::codex_account_home(&ctx, None), profile.join("providers/codex-subscription"));
    let (status, reply) = response(&service, &ctx, "POST", "codex/auth", json!({"action":"login"}));
    assert_eq!(status, 202);
    assert_eq!(reply["launched"], true);
    assert!(profile.join("providers/codex-subscription").is_dir());
    assert!(!foreign.exists());
}
#[test]
fn fn2_accounts_claude_transient_probe_retains_bound_account_and_ten_second_cooldown() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = root.path().join("claude-config");
    fs::create_dir(&home).unwrap();
    fs::write(home.join(".credentials.json"), "fixture opaque credential").unwrap();
    ctx.env
        .insert("CLAUDE_CONFIG_DIR".into(), home.display().to_string());
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        fixture().display().to_string(),
    );
    ctx.env.insert("FN2_CLI_MODE".into(), "claude".into());
    let count = root.path().join("probe-count");
    ctx.env
        .insert("FN2_CLAUDE_PROBE_COUNT".into(), count.display().to_string());
    let service = AccountService::new();
    let (_, first) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(first["accountRef"], "fixture@example.com");
    let (_, second) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(second["connectionId"], first["connectionId"]);
    assert_eq!(fs::read_to_string(&count).unwrap(), "1");
    ctx.now_ms += 10_001;
    ctx.env.insert("FN2_CLAUDE_NO_ANSWER".into(), "1".into());
    let (_, transient) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(transient["signedIn"], true);
    assert_eq!(transient["accountRef"], first["accountRef"]);
    assert_eq!(transient["connectionId"], first["connectionId"]);
    assert_eq!(fs::read_to_string(&count).unwrap(), "2");
    ctx.env.remove("CODEVALANCHE_CLAUDE_CLI_PATH");
    ctx.env.insert("PATH".into(), "".into());
    let (_, removed) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(
        removed["installed"], false,
        "The answer cooldown must not resurrect a removed native executable"
    );
    assert_eq!(removed["signedIn"], false);
}
#[test]
fn fn2_accounts_claude_keychain_sentinel_is_only_default_macos_probe_evidence() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = super::profiles::Provider::Claude.home(&ctx).unwrap();
    let candidate = |ctx: &Context, home: &std::path::Path, installed, platform| {
        super::claude::default_keychain_fingerprint(ctx, home, installed, platform)
    };
    assert_eq!(
        candidate(&ctx, &home, true, "darwin"),
        Some("codevalanche.claude-code.default-macos-keychain.v1")
    );
    assert_eq!(candidate(&ctx, &home, false, "darwin"), None);
    for platform in ["win32", "linux"] {
        assert_eq!(candidate(&ctx, &home, true, platform), None);
    }
    assert_eq!(
        candidate(
            &ctx,
            &root.path().join("claude-account-profiles/acct_01234567"),
            true,
            "darwin"
        ),
        None
    );
    ctx.env
        .insert("CLAUDE_CONFIG_DIR".into(), home.display().to_string());
    assert_eq!(candidate(&ctx, &home, true, "darwin"), None);
}
#[test]
#[cfg(target_os = "macos")]
fn fn2_accounts_macos_keychain_sentinel_requires_live_official_probe_and_marker() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = super::profiles::Provider::Claude.home(&ctx).unwrap();
    fs::create_dir(&home).unwrap();
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        fixture().display().to_string(),
    );
    ctx.env.insert("FN2_CLI_MODE".into(), "claude".into());
    let before = super::claude::detect(&ctx, &home);
    assert!(before.present);
    assert!(
        !before.signed_in(),
        "A Keychain sentinel alone never proves subscription access"
    );
    let (after, _) = super::claude::probe(&ctx, &home);
    assert!(after.signed_in());
    assert_eq!(after.account.as_deref(), Some("fixture@example.com"));
    assert!(!home.join(".credentials.json").exists());
    assert!(super::claude::marker_path(&ctx, &home).is_file());
}
#[test]
fn fn2_accounts_claude_verification_uses_volatile_record_when_optional_marker_cannot_write() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    let home = root.path().join("claude-config");
    fs::create_dir(&home).unwrap();
    fs::write(home.join(".credentials.json"), "fixture opaque credential").unwrap();
    let parent = root.path().join("not-a-directory");
    fs::write(&parent, "keep").unwrap();
    ctx.env
        .insert("CLAUDE_CONFIG_DIR".into(), home.display().to_string());
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        fixture().display().to_string(),
    );
    ctx.env.insert("FN2_CLI_MODE".into(), "claude".into());
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH".into(),
        parent.join("verification.json").display().to_string(),
    );
    let service = AccountService::new();
    let (_, value) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(value["signedIn"], true, "{value}");
    assert_eq!(value["accountRef"], "fixture@example.com");
    assert_eq!(super::claude::detect(&ctx, &home).state, "verified");
    assert_eq!(fs::read_to_string(parent).unwrap(), "keep");
}
#[test]
fn fn2_accounts_ecmascript_trim_preserves_nel_and_trims_bom_in_actions_aliases() {
    let root = tempfile::tempdir().unwrap();
    let ctx = context(root.path());
    let service = AccountService::new();
    fs::create_dir_all(root.path().join("codex-account-profiles/acct_01234567")).unwrap();
    let (status, value) = response(
        &service,
        &ctx,
        "POST",
        "codex/accounts",
        json!({"action":"\u{feff}alias\u{feff}","profileId":"acct_01234567","alias":"\u{feff}Work\u{feff}"}),
    );
    assert_eq!(status, 200);
    assert_eq!(value["accounts"][0]["alias"], "Work");
    let (_, value) = response(
        &service,
        &ctx,
        "POST",
        "codex/accounts",
        json!({"action":"alias","profileId":"acct_01234567","alias":"\u{85}Work\u{85}"}),
    );
    assert_eq!(value["accounts"][0]["alias"], "\u{85}Work\u{85}");
}
#[test]
fn fn2_accounts_claude_auth_environment_preserves_owner_values_and_exact_exclusions() {
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    for case in oracle["claudeAuthEnvironments"].as_array().unwrap() {
        let root = tempfile::tempdir().unwrap();
        let mut ctx = context(root.path());
        ctx.env = case["raw"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
            .collect();
        let command = super::process::command(
            &ctx,
            std::path::Path::new("fixture"),
            super::profiles::Provider::Claude,
            None,
            &["auth", "status", "--json"],
        );
        let actual = command
            .get_envs()
            .filter_map(|(key, value)| {
                value.map(|value| {
                    (
                        key.to_string_lossy().into_owned(),
                        json!(value.to_string_lossy()),
                    )
                })
            })
            .collect::<serde_json::Map<_, _>>();
        let mut expected = case["expected"].clone();
        // Unlike the Windows recording, subscriptions isolate the token and POSIX keeps Path too.
        let token = "ANTHROPIC_AUTH_TOKEN";
        assert_eq!(expected.as_object_mut().unwrap().remove(token), Some(json!("owner auth token")));
        assert!(!actual.contains_key(token) && case["raw"][token] == "owner auth token");
        if !cfg!(windows) {
            if let Some(alias) = case["raw"].get("Path") {
                expected["Path"] = alias.clone();
            }
        }
        assert_eq!(Value::Object(actual), expected);
    }
}

#[test]
#[cfg(windows)]
fn fn2_accounts_claude_official_cmd_vendor_route_remains_available() {
    let root = tempfile::tempdir().unwrap();
    let mut ctx = context(root.path());
    ctx.env
        .insert("SystemRoot".into(), std::env::var("SystemRoot").unwrap());
    let npm = root.path().join("appdata/npm");
    let package = npm.join("node_modules/@anthropic-ai/claude-code");
    fs::create_dir_all(&package).unwrap();
    fs::write(
        package.join("package.json"),
        r#"{"name":"@anthropic-ai/claude-code","version":"1.0.0","bin":{"claude":"cli.js"}}"#,
    )
    .unwrap();
    fs::write(package.join("cli.js"),"if(process.argv.slice(2).join(' ')===''auth status --json'') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email:'Fixture@Example.com',subscriptionType:'max'})); else if(process.argv.includes(''--version'')) console.log(''2.1.79'');".replace("''","'")).unwrap();
    fs::write(npm.join("claude.cmd"),"@echo off\r\n\"%~dp0\\node.exe\" \"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n").unwrap();
    ctx.env.insert(
        "APPDATA".into(),
        root.path().join("appdata").display().to_string(),
    );
    ctx.env.insert("PATH".into(), "".into());
    // CODEVALANCHE_TEST_NODE (the FN-2 runner's pinned v24.24.0) first; the
    // gitignored worktree toolchain is absent in other checkouts, and a missing
    // Node used to surface only as installed=false.
    let node = std::env::var_os("CODEVALANCHE_TEST_NODE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../../test-results/fn2/toolchain/node-v24.24.0-win-x64/node.exe")
                .components()
                .collect()
        });
    assert!(
        node.is_absolute() && node.is_file(),
        "test Node missing at {}: set CODEVALANCHE_TEST_NODE or install test-results/fn2/toolchain/node-v24.24.0-win-x64",
        node.display()
    );
    // The person's own Node sits beside their shim; the application supplies none.
    fs::copy(&node, npm.join("node.exe")).unwrap();
    ctx.env.insert("FN2_CLI_MODE".into(), "claude".into());
    let home = super::profiles::Provider::Claude.home(&ctx).unwrap();
    fs::create_dir(&home).unwrap();
    fs::write(home.join(".credentials.json"), "opaque vendor credential").unwrap();
    let service = AccountService::new();
    let (_, value) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(
        value["installed"], true,
        "The original official npm .cmd entry cannot disappear during the native migration"
    );
    assert_eq!(value["signedIn"], true);
    assert_eq!(value["accountRef"], "fixture@example.com");
    let native = package.join("bin/claude.exe");
    fs::create_dir_all(native.parent().unwrap()).unwrap();
    fs::copy(fixture(), &native).unwrap();
    ctx.env.remove("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE");
    let owned = super::process::owned_executable(&ctx, super::profiles::Provider::Claude).unwrap();
    assert_eq!(
        std::path::Path::new(owned.base_command().get_program()),
        native
    );
    assert_eq!(owned.base_command().get_args().count(), 0);
    drop(owned);
    let (_, native_status) = response(
        &service,
        &ctx,
        "POST",
        "claude/auth",
        json!({"action":"refresh"}),
    );
    assert_eq!(native_status["signedIn"], true);
}
#[test]
fn fn2_accounts_codex_auth_environment_matches_original_command_and_login_builders() {
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    for case in oracle["codexAuthEnvironments"].as_array().unwrap() {
        let root = tempfile::tempdir().unwrap();
        let mut ctx = context(root.path());
        ctx.env = case["raw"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(key, value)| {
                (
                    key.clone(),
                    value
                        .as_str()
                        .unwrap()
                        .replace("<ROOT>", &root.path().display().to_string()),
                )
            })
            .collect();
        fs::create_dir_all(root.path().join("runtime/codex-cli/codex-path")).unwrap();
        fs::create_dir_all(root.path().join("node_modules/@openai/codex/bin")).unwrap();
        fs::write(
            root.path().join("node_modules/@openai/codex/bin/codex.js"),
            "/* isolated vendor fixture */",
        )
        .unwrap();
        let login = case["mode"] == "login";
        let home = root.path().join("providers/codex-subscription");
        let command = super::process::command(
            &ctx,
            &root.path().join("runtime/codex-cli/bin/codex.exe"),
            super::profiles::Provider::Codex,
            login.then_some(home.as_path()),
            if login {
                &["login"]
            } else {
                &["login", "status"]
            },
        );
        let actual = command
            .get_envs()
            .filter_map(|(key, value)| {
                value.map(|value| {
                    (
                        key.to_string_lossy().into_owned(),
                        json!(value
                            .to_string_lossy()
                            .replace(&root.path().display().to_string(), "<ROOT>")),
                    )
                })
            })
            .collect::<serde_json::Map<_, _>>();
        let mut expected = case["expected"].clone();
        // The oracle was recorded by Node on win32. Values the builder composes
        // natively (the runtime PATH prefix, the managed package root and the
        // login-owned CODEX_HOME) use the host separator and PATH delimiter; raw
        // owner values (HOME, the command-mode CODEX_HOME, ...) pass through verbatim.
        if !cfg!(windows) {
            let mut composed = vec!["PATH", "CODEX_MANAGED_PACKAGE_ROOT"];
            if login {
                composed.push("CODEX_HOME");
            }
            for key in composed {
                if let Some(value) = expected[key].as_str() {
                    expected[key] = json!(value.replace('\\', "/").replace(';', ":"));
                }
            }
        }
        assert_eq!(Value::Object(actual), expected, "{}", case["mode"]);
    }
}
/// `claude auth login` played by a shell script that writes down how it was called: it waits for the browser, or ends at once.
#[cfg(unix)]
fn claude_sign_in_played_by(root: &std::path::Path, waits: bool) -> (Context, std::path::PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let mut ctx = context(root);
    let (program, calls) = (root.join("claude"), root.join("calls.txt"));
    let login = if waits { "exec sleep 30" } else { "echo 'no browser' >&2; exit 1" };
    fs::write(
        &program,
        format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$*\" in\n  --version) echo '2.1.98 (Claude Code)' ;;\n  'auth login') {login} ;;\nesac\n",
            calls.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    ctx.env.insert("CODEVALANCHE_CLAUDE_CLI_PATH".into(), program.display().to_string());
    ctx.env.insert("PATH".into(), "/usr/bin:/bin".into());
    (ctx, calls)
}
/// The same on Windows, where Claude Code is a native program and no shell script can stand in for it.
#[cfg(windows)]
fn claude_sign_in_played_by(root: &std::path::Path, waits: bool) -> (Context, std::path::PathBuf) {
    let mut ctx = context(root);
    let (source, program, calls) = (root.join("claude.rs"), root.join("claude.exe"), root.join("calls.txt"));
    let login = if waits { "std::thread::sleep(std::time::Duration::from_secs(30))" } else { "{ eprintln!(\"no browser\"); std::process::exit(1) }" };
    fs::write(
        &source,
        format!(
            "use std::io::Write;\nfn main() {{\n    let args = std::env::args().skip(1).collect::<Vec<_>>().join(\" \");\n    writeln!(std::fs::OpenOptions::new().create(true).append(true).open(r\"{}\").unwrap(), \"{{args}}\").unwrap();\n    match args.as_str() {{ \"--version\" => println!(\"2.1.98 (Claude Code)\"), \"auth login\" => {login}, _ => {{}} }}\n}}\n",
            calls.display()
        ),
    )
    .unwrap();
    let built = std::process::Command::new("rustup")
        .args(["run", "1.100.1", "rustc", "--edition=2021"])
        .arg(&source)
        .arg("-o")
        .arg(&program)
        .output()
        .unwrap();
    assert!(built.status.success(), "{}", String::from_utf8_lossy(&built.stderr));
    ctx.env.insert("CODEVALANCHE_CLAUDE_CLI_PATH".into(), program.display().to_string());
    ctx.env.insert("PATH".into(), "".into());
    (ctx, calls)
}
#[test]
fn a_claude_sign_in_that_ends_at_once_is_not_reported_as_opened() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, calls) = claude_sign_in_played_by(root.path(), false);
    let service = AccountService::new();
    let (status, answer) = response(&service, &ctx, "POST", "claude/auth", json!({"action":"login"}));
    assert!(fs::read_to_string(&calls).unwrap().contains("auth login"));
    assert_eq!((status, &answer["ok"]), (500, &json!(false)), "{answer}");
}
#[test]
fn a_claude_sign_in_that_waits_for_the_browser_is_reported_as_opened() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, calls) = claude_sign_in_played_by(root.path(), true);
    let service = AccountService::new();
    let start = std::time::Instant::now();
    let (status, answer) = response(&service, &ctx, "POST", "claude/auth", json!({"action":"login"}));
    assert_eq!((status, &answer["ok"]), (200, &json!(true)), "{answer}");
    assert!(start.elapsed() < std::time::Duration::from_secs(5));
    assert!(fs::read_to_string(&calls).unwrap().contains("auth login"));
    drop(service);
    #[cfg(windows)]
    fs::remove_file(root.path().join("claude.exe")).expect("the sign-in is still running after its owner is gone");
}

#[cfg(feature = "connections")]
mod subscription_checks {
    use super::*;
    use crate::accounts::{codex, codex_home, process::LoginManager, profiles::{self, Provider}};
    use crate::configured::{authentication, guard::RunGuard, identity, managed, observation::Catalog};
    use std::path::{Path, PathBuf};

    struct World {
        _root: tempfile::TempDir,
        ctx: Context,
        connection: String,
        home: PathBuf,
        person: PathBuf,
    }

    fn world() -> World {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("app");
        crate::configured::fsx::ensure_private_directory(&data).unwrap();
        let mut ctx = context(&data);
        let person = PathBuf::from(ctx.env("HOME").unwrap());
        ctx.env.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), data.display().to_string());
        let connection = identity::ensure_slot(
            &identity::Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")), "codex-primary"
        ).unwrap();
        let home = codex_home::own_home(&ctx).unwrap();
        fs::create_dir_all(&home).unwrap();
        ctx.env.insert("FN2_CODEX_EXECUTABLE".into(), fixture().display().to_string());
        ctx.env.insert("FN2_DEVICE_CHALLENGE".into(), "1".into());
        ctx.env.insert("FN2_LOGIN_LINGER".into(), "1".into());
        World { _root: root, ctx, connection, home, person }
    }

    fn write_private(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_private_codex_auth(path, text.as_bytes());
    }

    fn login(home: &Path, account: &str, at: u64) {
        let path = home.join("auth.json");
        write_private(&path, &codex_auth(account).to_string());
        fs::File::options().write(true).open(path).unwrap().set_modified(
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(at)
        ).unwrap();
    }

    fn cli(w: &World, mode: &str) {
        fs::write(w.home.join("status-mode"), mode).unwrap();
    }

    fn hold_fixture(w: &World) -> fs::File {
        let gate = fs::File::create_new(w.home.join("fixture-owner.lock")).unwrap();
        gate.try_lock().unwrap();
        gate
    }

    fn fixture_activity(w: &World) -> fs::File {
        fs::File::options()
            .read(true)
            .write(true)
            .open(w.home.join("fixture-active.lock"))
            .expect("the fixture must have reached its owner gate")
    }

    #[test]
    fn device_login_returns_the_complete_challenge_and_browser_login_keeps_its_url() {
        let w = world();
        let manager = LoginManager::default();
        for device in [true, false] {
            let gate = device.then(|| hold_fixture(&w));
            let request = crate::Request::new("POST", "/api/codevalanche-desktop/codex/auth",
                json!({"action":if device {"device_login"} else {"login"}}));
            let reply = codex::handle(&w.ctx, &request, &manager);
            let active = device.then(|| fixture_activity(&w));
            if let Some(file) = &active {
                assert!(matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)));
            }
            manager.terminate(&w.home);
            if let Some(file) = active {
                file.try_lock().expect("the device process must have exited");
            }
            drop(gate);
            assert_eq!(reply.status, 202);
            let result: Value = serde_json::from_slice(&reply.body).unwrap();
            if device {
                assert_eq!(result["authUrl"], "https://auth.openai.com/codex/device");
                assert!(result["userCode"] == "ABCD-12345");
                assert!(!result["message"].as_str().unwrap().contains("ABCD-12345"));
            } else {
                assert_eq!(result["authUrl"], "https://auth.openai.com/oauth/authorize?fixture=1");
                assert!(result.get("userCode").is_none());
            }
        }
    }

    fn observer() -> authentication::Observer {
        authentication::Observer::new(Catalog::new(60_000, 15_000, Arc::new(|| 1_800_000_000_000)))
    }

    fn observe(w: &World, observer: &authentication::Observer) -> Value {
        let body = json!({"connectionId":w.connection,
            "expectedManagedRevision":0,"intent":"verify"}).to_string();
        let reply = authentication::serve(&w.ctx, observer, body.as_bytes());
        assert_eq!(reply.status, 200);
        let result: Value = serde_json::from_str(&reply.body).unwrap();
        result["authentication"].clone()
    }

    #[test]
    fn a_status_timeout_is_inconclusive_and_an_explicit_logout_is_final() {
        let w = world();
        login(&w.home, "acct-a", 1_799_999_000);
        let gate = hold_fixture(&w);
        cli(&w, "timeout");
        assert_eq!(observe(&w, &observer()), "inconclusive");
        fixture_activity(&w).try_lock().expect("the timed out process must have exited");
        drop(gate);
        cli(&w, "logout");
        assert_eq!(observe(&w, &observer()), "failed");
    }

    #[test]
    fn a_transient_status_failure_can_recover_in_the_same_check() {
        let w = world();
        login(&w.home, "acct-a", 1_799_999_000);
        cli(&w, "recover");
        assert_eq!(observe(&w, &observer()), "verified");
    }

    #[test]
    fn a_run_refusal_overrides_both_the_receipt_and_local_status_until_login_changes() {
        let w = world();
        login(&w.home, "acct-a", 1_799_999_000);
        cli(&w, "verified");
        let observer = observer();
        assert_eq!(observe(&w, &observer), "verified");
        let target = authentication::Target::Slot {
            slot: "codex-primary",
            connection_id: w.connection.clone(),
        };
        let note = json!({"format":"codevalanche.desktop.codex_run_refusals.v1","entries":{
            (if cfg!(windows) { w.home.to_string_lossy().to_lowercase() } else { w.home.display().to_string() }):{"credentialFingerprint":codex::credential_fingerprint(&w.home).unwrap(),
                "refusedAt":crate::accounts::iso(w.ctx.now_ms)}
        }});
        write_private(&w.ctx.user_data.join("codex-run-refusals.json"), &note.to_string());
        assert!(codex::run_refused(&w.ctx, &w.home));
        assert_eq!(observer.evidence(&w.ctx, &target).unwrap().state, "failed");
        assert_eq!(observe(&w, &observer), "failed");
        login(&w.home, "acct-a", 1_799_999_100);
        assert!(!codex::run_refused(&w.ctx, &w.home));
        assert_eq!(observe(&w, &observer), "verified");
    }

    #[test]
    fn local_limits_follow_the_selected_login_even_inside_the_cache_interval() {
        let mut w = world();
        // Only local fixtures, without starting either provider's CLI.
        for key in ["FN2_CODEX_EXECUTABLE", "CODEVALANCHE_CLAUDE_CLI_PATH"] {
            let absent = w.person.join("unavailable");
            w.ctx.env.insert(key.into(), absent.to_str().unwrap().into());
        }
        let shared = w.person.join(".codex");
        login(&w.home, "business", 1_799_999_000);
        login(&shared, "personal", 1_799_999_000);
        let record = json!({"timestamp":"2027-01-15T07:59:00.000Z","type":"event_msg",
            "payload":{"type":"token_count","rate_limits":{"primary":{
                "used_percent":91,"window_minutes":300,"resets_at":1_800_003_600
            }}}});
        write_private(&shared.join("sessions/2027/01/15/rollout-reading.jsonl"), &record.to_string());
        let service = crate::usage::UsageService::new();
        let mut req = crate::Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null);
        req.query.insert("local".into(), "codex".into());
        let local = || {
            let reply = service.handle(&w.ctx, &req).unwrap();
            assert_eq!(reply.status, 200);
            let body: Value = serde_json::from_slice(&reply.body).unwrap();
            assert!(body["local"].is_object());
            body["local"]["codex"].clone()
        };
        assert!(local().is_null());
        login(&w.home, "personal", 1_799_999_010);
        assert_eq!(local()["rateLimitWindows"][0]["usedPercent"].as_f64(), Some(91.0));
        login(&shared, "business", 1_799_999_980);
        assert!(local().is_null());
        login(&w.home, "business", 1_799_999_985);
        assert!(local().is_null(), "the reading predates the new login");
    }

    #[test]
    fn history_setup_is_not_offered_again_for_a_different_private_account() {
        let w = world();
        let req = crate::Request::new("GET", "/api/codevalanche-desktop/codex/history-separation", Value::Null);
        let state = || {
            let reply = crate::accounts::AccountService::new().handle(&w.ctx, &req).unwrap();
            assert_eq!(reply.status, 200);
            serde_json::from_slice::<Value>(&reply.body).unwrap()
        };
        login(&w.person.join(".codex"), "personal", 1_799_999_000);
        login(&w.home, "business", 1_799_999_000);
        assert_eq!(state()["ownSignIn"], true);
        assert!(!codex_home::own_sign_in(&w.ctx));
        write_private(&w.person.join(".codex/auth.json"), "{}");
        write_private(&w.home.join("auth.json"), "{}");
        assert_eq!(state()["needsSignIn"], false);
        login(&w.person.join(".codex"), "personal", 1_799_999_000);
        assert_eq!(state()["ownSignIn"], false);
        assert_eq!(state()["needsSignIn"], true);
        login(&w.home, "business", 1_799_999_000);
        assert_eq!(state()["ownSignIn"], true);
        assert_eq!(state()["needsSignIn"], false);
        assert_eq!(state()["separated"], false);
        assert!(!codex_home::own_sign_in(&w.ctx));
        login(&w.home, "personal", 1_799_999_100);
        assert_eq!(state()["separated"], true);
    }

    #[test]
    fn readding_the_same_account_uses_the_attached_profile_in_either_order() {
        for (old, new) in [("acct_00000001", "acct_ffffffff"), ("acct_ffffffff", "acct_00000001")] {
            let mut w = world();
            let settings = w.ctx.user_data.join("settings-fixture.json");
            write_private(&settings, r#"{"schemaVersion":"1.0.0","providers":[]}"#);
            w.ctx.env.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), settings.to_str().unwrap().into());
            let env = identity::Env::new(w.ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
            let root = Provider::Codex.root(&w.ctx);
            let add = |profile: &str| {
                crate::configured::fsx::ensure_private_directory(&root.join(profile)).unwrap();
                let id = identity::ensure_account(&env, "codex", profile).unwrap();
                login(&root.join(profile), "business", 1_799_999_000);
                id
            };
            let old_id = add(old);
            let legacy = profiles::connection_id("codex", "business");
            let guard = |id: &str| RunGuard::capture(&w.ctx, "codex", Some(id));
            let change = |action: Value| {
                let reply = managed::serve(&w.ctx, action.to_string().as_bytes());
                assert_eq!(reply.status, 200);
            };
            change(json!({"action":"delete","connectionId":old_id,"expectedRevision":0}));
            assert!(managed::is_detached(&env, &old_id));
            assert!(!guard(&legacy).can_dispatch_new_prompt());
            let new_id = add(new);
            let active = guard(&legacy);
            assert_eq!(active.configured_connection_id(), Some(new_id.as_str()));
            assert!(active.can_dispatch_new_prompt());
            assert!(!guard(&old_id).can_dispatch_new_prompt());
            let visible = profiles::list(&w.ctx, Provider::Codex);
            assert_eq!(visible.len(), 1);
            assert_eq!(visible[0]["profileId"], new);
            assert!(root.join(old).join("auth.json").is_file());
            change(json!({"action":"patch","connectionId":new_id,"expectedRevision":0,
                "patch":{"enabledForNewRuns":false}}));
            assert!(!guard(&legacy).can_dispatch_new_prompt());
        }
    }
}
