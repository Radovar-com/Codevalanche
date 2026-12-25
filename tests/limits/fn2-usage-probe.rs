use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::json;
use std::{collections::BTreeMap, fs, process::Command, sync::Arc};
struct NoExternal;
impl HttpTransport for NoExternal {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("quota must use native CLI, never Node/HTTP")
    }
}
impl SecretCustody for NoExternal {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("absent".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("absent".into())
    }
}
/// The app gives the CLI only the environment it names, so the fake CLI is told
/// what to do through a file next to it. The last line for a name counts.
fn tell(ctx: &Context, name: &str, value: &str) {
    use std::io::Write;
    let orders = std::path::Path::new(ctx.env("FN2_CODEX_EXECUTABLE").unwrap()).with_extension("orders");
    writeln!(fs::OpenOptions::new().create(true).append(true).open(orders).unwrap(), "{name}={value}").unwrap();
}
fn fixture() -> (tempfile::TempDir, Context) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join(".codex");
    fs::create_dir_all(&home).unwrap();
    let claims = json!({"sub":"user-fixture","email":"test@example.invalid","exp":3_000_000_000i64,"https://api.openai.com/auth":{"chatgpt_account_id":"account-fixture","chatgpt_user_id":"user-fixture","chatgpt_plan_type":"plus"}});
    let token = format!(
        "{}.{}.{}",
        URL_SAFE_NO_PAD.encode(b"{\"alg\":\"RS256\"}"),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap()),
        URL_SAFE_NO_PAD.encode(b"synthetic-signature")
    );
    fs::write(home.join("auth.json"),serde_json::to_vec(&json!({"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":token,"access_token":token,"refresh_token":"synthetic-refresh","account_id":"account-fixture"},"last_refresh":"2026-10-28T00:00:00Z"})).unwrap()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(home.join("auth.json"), fs::Permissions::from_mode(0o600)).unwrap();
    }
    let executable = root.path().join(if cfg!(windows) {
        "codex-fixture.exe"
    } else {
        "codex-fixture"
    });
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/limits/fn2-codex-metadata-fixture.rs");
    assert!(Command::new("rustup")
        .args(["run", "1.100.1", "rustc", "--edition=2021"])
        .arg(source)
        .arg("-o")
        .arg(&executable)
        .status()
        .unwrap()
        .success());
    let env = BTreeMap::from([
        ("HOME".into(), root.path().display().to_string()),
        ("USERPROFILE".into(), root.path().display().to_string()),
        ("CODEX_HOME".into(), home.display().to_string()),
        (
            "FN2_CODEX_EXECUTABLE".into(),
            executable.display().to_string(),
        ),
    ]);
    let ctx = Context::new(
        root.path().to_owned(),
        env,
        1_800_000_000_000,
        Arc::new(NoExternal),
        Arc::new(NoExternal),
    )
    .unwrap();
    tell(&ctx, "FN2_QUOTA_COUNTER", &root.path().join("counter").display().to_string());
    assert!(
        crate::accounts::profiles::codex_identity(&home, ctx.now_ms).is_some(),
        "synthetic source identity must be ready"
    );
    if let Err(error) = crate::accounts::metadata_home::PreparedMetadataHome::prepare(&ctx) {
        panic!("synthetic metadata isolation failed: {error}");
    }
    (root, ctx)
}
#[test]
fn idle_subscription_without_an_account_does_not_open_a_cli() {
    use crate::accounts::process::CODEX_LOOKUPS;
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let env = BTreeMap::from([
        ("HOME".into(), home.display().to_string()),
        ("USERPROFILE".into(), home.display().to_string()),
        ("PATH".into(), String::new()),
        ("FN2_CODEX_EXECUTABLE".into(), home.join("absent").display().to_string()),
    ]);
    let ctx = Context::new(root.path().to_owned(), env, 1_800_000_000_000, Arc::new(NoExternal), Arc::new(NoExternal)).unwrap();
    let before = CODEX_LOOKUPS.get();
    assert!(!super::CodexProbe::new().refresh(&ctx, true));
    assert_eq!(CODEX_LOOKUPS.get() - before, 0);
}

fn calls(ctx: &Context) -> usize {
    fs::read_to_string(ctx.user_data.join("counter"))
        .unwrap_or_default()
        .lines()
        .count()
}
#[test]
fn native_quota_publication_is_bound_to_auth_and_binary_then_reused_for_five_minutes() {
    let (_root, ctx) = fixture();
    let probe = super::CodexProbe::new();
    assert!(probe.refresh(&ctx, true));
    let snapshot = super::super::read_snapshot(&ctx);
    assert_eq!(snapshot["codex"]["rateLimitWindows"][0]["usedPercent"], 17);
    assert!(snapshot["codex"]["connectionId"].is_null());
    assert_eq!(
        snapshot["codex"]["credentialFingerprint"],
        super::super::credential_fingerprint(
            &super::super::codex_credential_fingerprint(&std::path::PathBuf::from(
                ctx.env("CODEX_HOME").unwrap()
            ))
            .unwrap()
        )
        .unwrap()
    );
    assert_eq!(calls(&ctx), 1);
    assert!(probe.refresh(&ctx, true));
    assert_eq!(calls(&ctx), 1);
}

#[test]
fn a_codex_balance_reading_is_reused_without_quota_windows() {
    let (_root, ctx) = fixture();
    tell(&ctx, "FN2_CREDITS_WITHOUT_WINDOWS", "1");
    let probe = super::CodexProbe::new();
    assert!(probe.refresh(&ctx, true));
    assert!(probe.refresh(&ctx, true));
    let snapshot = super::super::read_bound_snapshot(&ctx);
    assert_eq!(snapshot["codex"]["rateLimitCredits"]["unlimited"], true);
    assert_eq!(snapshot["codex"]["rateLimitWindows"], json!([]));
    assert_eq!(calls(&ctx), 1);
}
#[test]
fn a_rotated_source_cannot_publish_a_late_native_quota_reply() {
    let (_root, ctx) = fixture();
    let auth = std::path::Path::new(ctx.env("CODEX_HOME").unwrap()).join("auth.json");
    tell(&ctx, "FN2_QUOTA_ROTATE", &auth.display().to_string());
    assert!(!super::CodexProbe::new().refresh(&ctx, true));
    assert!(super::super::read_snapshot(&ctx)["codex"].is_null());
}
#[test]
fn native_quota_failures_are_cooled_down_and_parallel_reads_share_one_process() {
    let (_root, ctx) = fixture();
    tell(&ctx, "FN2_QUOTA_SLEEP", "1");
    let probe = Arc::new(super::CodexProbe::new());
    std::thread::scope(|scope| {
        let mut tasks = vec![];
        for _ in 0..8 {
            let probe = probe.clone();
            let ctx = &ctx;
            tasks.push(scope.spawn(move || probe.refresh(ctx, true)));
        }
        for task in tasks {
            assert!(task.join().unwrap());
        }
    });
    assert_eq!(calls(&ctx), 1);
    let (_root, mut failed) = fixture();
    tell(&failed, "FN2_QUOTA_FAIL", "1");
    let probe = super::CodexProbe::new();
    assert!(!probe.refresh(&failed, true));
    assert!(!probe.refresh(&failed, true));
    assert_eq!(calls(&failed), 1);
    failed.now_ms += 5001;
    assert!(!probe.refresh(&failed, true));
    assert_eq!(calls(&failed), 2);
}
fn consume_lines(ctx: &Context) -> Vec<String> {
    fs::read_to_string(ctx.user_data.join("counter"))
        .unwrap_or_default()
        .lines()
        .filter(|line| line.starts_with("consume "))
        .map(str::to_owned)
        .collect()
}
fn consume(ctx: &Context, body: serde_json::Value) -> (u16, serde_json::Value) {
    let response = super::super::UsageService::new()
        .handle(ctx, &crate::Request::new("POST", "/api/codevalanche-desktop/usage/reset-credits/consume", body))
        .unwrap();
    (response.status, serde_json::from_slice(&response.body).unwrap())
}
const KEY: &str = "0f8e2a4c-6b1d-4c3e-9a7f-2d5b8c1e4f60";
#[test]
fn saved_resets_keep_id_kind_title_and_expiry_for_the_page() {
    let (_root, ctx) = fixture();
    tell(&ctx, "FN2_RESET_CREDITS", "1");
    assert!(super::CodexProbe::new().refresh(&ctx, true));
    let response = super::super::UsageService::new()
        .handle(&ctx, &crate::Request::new("GET", "/api/codevalanche-desktop/usage", serde_json::Value::Null))
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body["providers"]["codex"]["rateLimitCredits"], json!({"hasCredits":true,"unlimited":false,"balance":"250.25","observedAt":ctx.now_ms}));
    let credits = &body["codexResetCredits"];
    assert_eq!(credits["availableCount"], 1);
    // The redeemed one keeps its expiry for the count, but gets no Use button.
    assert_eq!(credits["expiresAt"], json!([1_900_000_000i64, 1_900_000_100i64]));
    assert_eq!(credits["credits"], json!([{"id":"credit-a","resetType":"codexRateLimits","status":"available","title":"Weekly reset","grantedAt":1_890_000_000i64,"expiresAt":1_900_000_000i64}]));
}
#[test]
fn using_a_listed_reset_sends_its_id_and_key_then_reads_the_limits_again() {
    let (_root, ctx) = fixture();
    tell(&ctx, "FN2_RESET_CREDITS", "1");
    assert!(super::CodexProbe::new().refresh(&ctx, true));
    assert_eq!(calls(&ctx), 1);
    let (status, body) = consume(&ctx, json!({"creditId":"credit-a","idempotencyKey":KEY}));
    assert_eq!((status, body), (200, json!({"ok":true,"outcome":"reset"})));
    let sent = consume_lines(&ctx);
    assert_eq!(sent.len(), 1);
    assert!(sent[0].contains("\"creditId\":\"credit-a\"") && sent[0].contains(&format!("\"idempotencyKey\":\"{KEY}\"")), "{}", sent[0]);
    // A fresh reading, although the last one is under five minutes old.
    assert_eq!(calls(&ctx) - sent.len(), 2);
    // A retry carries the same key; Codex answers it without spending a second reset.
    tell(&ctx, "FN2_RESET_OUTCOME", "alreadyRedeemed");
    assert_eq!(consume(&ctx, json!({"creditId":"credit-a","idempotencyKey":KEY})), (200, json!({"ok":true,"outcome":"alreadyRedeemed"})));
    for outcome in ["nothingToReset", "noCredit"] {
        tell(&ctx, "FN2_RESET_OUTCOME", outcome);
        assert_eq!(consume(&ctx, json!({"creditId":"credit-a","idempotencyKey":KEY})), (200, json!({"ok":true,"outcome":outcome})));
    }
    tell(&ctx, "FN2_RESET_OUTCOME", "somethingNew");
    assert_eq!(consume(&ctx, json!({"creditId":"credit-a","idempotencyKey":KEY})).0, 502);
}
#[test]
fn a_reset_is_never_used_without_a_listed_id_and_a_uuid_key() {
    let (_root, ctx) = fixture();
    tell(&ctx, "FN2_RESET_CREDITS", "1");
    for body in [json!({}), json!({"creditId":"credit-a"}), json!({"creditId":"credit-a","idempotencyKey":"retry-1"}),
        json!({"creditId":"","idempotencyKey":KEY}), json!({"creditId":" credit-a","idempotencyKey":KEY}), json!({"creditId":7,"idempotencyKey":KEY})] {
        assert_eq!(consume(&ctx, body).0, 400);
    }
    // Before any reading, and for a reset the reading did not list (or listed as redeemed), nothing starts.
    assert_eq!(consume(&ctx, json!({"creditId":"credit-a","idempotencyKey":KEY})).0, 404);
    assert!(super::CodexProbe::new().refresh(&ctx, true));
    assert_eq!(consume(&ctx, json!({"creditId":"credit-b","idempotencyKey":KEY})).0, 404);
    assert_eq!(consume(&ctx, json!({"creditId":"credit-z","idempotencyKey":KEY})).0, 404);
    assert!(consume_lines(&ctx).is_empty());
    let response = super::super::UsageService::new()
        .handle(&ctx, &crate::Request::new("GET", "/api/codevalanche-desktop/usage/reset-credits/consume", serde_json::Value::Null))
        .unwrap();
    assert_eq!(response.status, 405);
}
