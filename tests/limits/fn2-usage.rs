use crate::{
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
struct NoExternal;
impl HttpTransport for NoExternal {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("local usage has no outbound HTTP")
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
fn context() -> (tempfile::TempDir, Context) {
    let root = tempfile::tempdir().unwrap();
    let env = BTreeMap::from([
        ("HOME".into(), root.path().to_string_lossy().into_owned()),
        (
            "USERPROFILE".into(),
            root.path().to_string_lossy().into_owned(),
        ),
    ]);
    let ctx = Context::new(
        root.path().to_owned(),
        env,
        1_700_000_000_000,
        Arc::new(NoExternal),
        Arc::new(NoExternal),
    )
    .unwrap();
    (root, ctx)
}
#[test]
fn relative_usage_override_matches_the_original_process_working_directory(){
 let(_root,mut ctx)=context();ctx.env.insert("CODEVALANCHE_DESKTOP_USAGE_STORE_PATH".into(),"relative-fixture/usage.json".into());
 assert_eq!(super::store_path(&ctx),std::env::current_dir().unwrap().join("relative-fixture/usage.json"));
}
#[test]
fn absent_usage_returns_the_exact_public_envelope() {
    let (_root, ctx) = context();
    let response = super::UsageService::new()
        .handle(
            &ctx,
            &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null),
        )
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap(),
        json!({"ok":true,"providers":{},"connections":{},"codexResetCredits":null,"defaultSourceBindings":{"codex":null,"anthropic-cli":null}})
    );
}
#[test]
fn usage_normalization_retains_unknown_as_null_and_aliases_the_legacy_local_provider() {
    let normalized =
        super::normalize_snapshot(&json!({"codevalanche-local":{"lastTurnInputTokens":2},"bad":5}));
    assert!(normalized.get("codevalanche-local").is_none());
    assert!(normalized.get("bad").is_none());
    assert_eq!(normalized["creator-local"]["providerId"], "creator-local");
    assert_eq!(normalized["creator-local"]["lastTurnInputTokens"], 2);
    assert_eq!(normalized["creator-local"]["rateLimitWindows"], json!([]));
    assert!(normalized["creator-local"]["fiveHourStatus"].is_null());
}
#[test]
fn codex_windows_keep_provider_names_absence_and_observation_time() {
    let windows = super::read_codex_windows(
        &json!({"wrapped":{"rate_limits":{"primary":{"limit_name":"plan","window_duration_mins":300,"used_percent":0,"resets_in_seconds":60},"secondary":{"usedPercent":17,"resetsAt":1_700_000_000_000i64}}}}),
        1_700_000_000_000,
    );
    assert_eq!(
        windows,
        json!([{"windowName":"plan","windowMinutes":300,"usedPercent":0,"resetsAt":1_700_000_060i64,"observedAt":1_700_000_000_000i64},{"windowName":"secondary","windowMinutes":null,"usedPercent":17,"resetsAt":1_700_000_000i64,"observedAt":1_700_000_000_000i64}])
    );
}
#[test]
fn quota_write_never_replaces_unknown_future_bytes_or_a_peer_lock() {
    let (_root, ctx) = context();
    let path = super::store_path(&ctx);
    std::fs::write(&path, b"{\"future\":{\"unsupported\":true}}").unwrap();
    let before = std::fs::read(&path).unwrap();
    assert!(!super::write_provider_usage(
        &ctx,
        "openai",
        &json!({"lastTurnInputTokens":2}),
        super::WriteOptions::default()
    ));
    assert_eq!(std::fs::read(&path).unwrap(), before);
    std::fs::write(&path, b"{}").unwrap();
    let lock = std::path::PathBuf::from(format!("{}.lock", path.display()));
    std::fs::write(&lock, b"unknown-holder").unwrap();
    assert!(!super::write_provider_usage(
        &ctx,
        "openai",
        &json!({"lastTurnInputTokens":2}),
        super::WriteOptions::default()
    ));
    assert_eq!(std::fs::read(&path).unwrap(), b"{}");
    assert!(lock.exists());
}
#[test]
fn credential_rotation_discards_old_limits_and_presentation_hides_fingerprints() {
    let (_root, ctx) = context();
    assert!(super::write_provider_usage(
        &ctx,
        "openai",
        &json!({"fiveHourStatus":"rejected","credentialFingerprint":"old","lastTurnInputTokens":3}),
        super::WriteOptions::default()
    ));
    assert!(super::write_provider_usage(
        &ctx,
        "openai",
        &json!({"credentialFingerprint":"new","lastTurnInputTokens":9}),
        super::WriteOptions::default()
    ));
    let raw = super::read_snapshot(&ctx);
    assert!(raw["openai"]["fiveHourStatus"].is_null());
    assert_eq!(raw["openai"]["lastTurnInputTokens"], 9);
    let response = super::UsageService::new()
        .handle(
            &ctx,
            &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null),
        )
        .unwrap();
    assert!(!String::from_utf8_lossy(&response.body).contains("credentialFingerprint"));
}

/// A signed-in `claude-primary` slot over synthetic files only: an opaque
/// credential presence and a metadata subject, never a real login.
fn claude_default_slot() -> (tempfile::TempDir, Context, String) {
    use crate::configured::{fsx, identity};
    let parent = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../.fn2-tools/usage-default-source-tests");
    std::fs::create_dir_all(&parent).unwrap();
    let root = tempfile::tempdir_in(fsx::realpath(&parent).unwrap()).unwrap();
    let (profile, user, home) = (root.path().join("profile"), root.path().join("user"), root.path().join("named-claude"));
    for directory in [&profile, &user, &home] {
        std::fs::create_dir_all(directory).unwrap();
    }
    let env = BTreeMap::from([
        ("HOME".into(), user.to_string_lossy().into_owned()),
        ("USERPROFILE".into(), user.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned()),
        ("CLAUDE_CONFIG_DIR".into(), home.to_string_lossy().into_owned()),
    ]);
    let id = identity::ensure_slot(&identity::Env::new(profile.to_str()), "claude-primary").unwrap();
    std::fs::write(home.join(".credentials.json"), b"synthetic credential presence").unwrap();
    std::fs::write(home.join(".claude.json"), br#"{"oauthAccount":{"emailAddress":"synthetic-subject@example.invalid"}}"#).unwrap();
    let ctx = Context::new(fsx::realpath(&profile).unwrap(), env, 1_700_000_000_000, Arc::new(NoExternal), Arc::new(NoExternal)).unwrap();
    (root, ctx, id)
}
fn usage_answer(ctx: &Context) -> (String, Value) {
    let response = super::UsageService::new()
        .handle(ctx, &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null))
        .unwrap();
    assert_eq!(response.status, 200);
    let text = String::from_utf8_lossy(&response.body).into_owned();
    (text.clone(), serde_json::from_str(&text).unwrap())
}
#[test]
fn signed_in_claude_default_slot_binds_its_own_stored_usage_row() {
    let (_root, ctx, id) = claude_default_slot();
    let fingerprint = super::current_fingerprints(&ctx)["anthropic-cli"].clone().expect("synthetic presence has a usage fingerprint");
    assert!(super::write_provider_usage(&ctx, "anthropic-cli",
        &json!({"fiveHourStatus":"allowed","credentialFingerprint":fingerprint,"lastTurnInputTokens":7}), super::WriteOptions::default()));
    let (text, answer) = usage_answer(&ctx);
    let binding = &answer["defaultSourceBindings"]["anthropic-cli"];
    assert_eq!(binding["configuredConnectionId"], id);
    assert_eq!(binding["legacyConnectionId"], crate::accounts::profiles::connection_id("anthropic-cli", "synthetic-subject@example.invalid"));
    assert!(binding["authenticationGeneration"].as_str().is_some_and(|g| g.len() == 64 && g.bytes().all(|b| b.is_ascii_hexdigit())));
    assert_eq!(binding["storedUsageBound"], true);
    assert_eq!(answer["defaultSourceBindings"]["codex"], Value::Null);
    assert_eq!(answer["providers"]["anthropic-cli"]["lastTurnInputTokens"], 7);
    // The binding and the rows never carry a fingerprint, a path or the subject.
    for secret in [fingerprint.as_str(), "synthetic-subject", "credentialFingerprint", "named-claude"] {
        assert!(!text.contains(secret), "answer leaked {secret}");
    }
}
#[test]
fn a_stored_row_of_another_login_is_not_bound_to_the_default_slot() {
    let (_root, ctx, id) = claude_default_slot();
    assert!(super::write_provider_usage(&ctx, "anthropic-cli",
        &json!({"fiveHourStatus":"allowed","credentialFingerprint":"another-login","lastTurnInputTokens":7}), super::WriteOptions::default()));
    let (_, answer) = usage_answer(&ctx);
    let binding = &answer["defaultSourceBindings"]["anthropic-cli"];
    assert_eq!(binding["configuredConnectionId"], id);
    assert_eq!(binding["storedUsageBound"], false);
}
#[test]
fn no_default_slot_means_no_default_source_binding() {
    let (_root, ctx) = context();
    assert!(super::write_provider_usage(&ctx, "anthropic-cli",
        &json!({"fiveHourStatus":"allowed","lastTurnInputTokens":7}), super::WriteOptions::default()));
    let (_, answer) = usage_answer(&ctx);
    assert_eq!(answer["defaultSourceBindings"], json!({"codex":null,"anthropic-cli":null}));
}
#[test]
fn reset_rows_are_only_available_resets_with_a_clean_id_and_a_known_kind() {
    let parsed = super::read_reset_credits(&json!({"rateLimitResetCredits":{"availableCount":2,"credits":[
        {"id":"a","resetType":"codexRateLimits","status":"available","title":"  Weekly  ","grantedAt":1_890_000_000i64,"expiresAt":1_900_000_000_000i64},
        {"id":"b","resetType":"somethingNew","status":"available","title":"x\u{0007}"},
        {"id":"c","resetType":"codexRateLimits","status":"redeeming","expiresAt":1_900_000_100i64},
        {"resetType":"codexRateLimits","status":"available","expiresAt":1_900_000_200i64},
        {"id":"","status":"available"}
    ]}})).unwrap();
    assert_eq!(parsed["availableCount"], 2);
    assert_eq!(parsed["credits"], json!([
        {"id":"a","resetType":"codexRateLimits","status":"available","title":"Weekly","grantedAt":1_890_000_000i64,"expiresAt":1_900_000_000i64},
        {"id":"b","resetType":"unknown","status":"available","title":null,"grantedAt":null,"expiresAt":null}
    ]));
}
#[test]
fn a_reset_file_from_before_ids_still_reads_its_count_and_expiries() {
    let (_root, ctx) = context();
    let path = super::store_path(&ctx).parent().unwrap().join("codex-reset-credits.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, serde_json::to_vec(&json!({"version":1,"codex":{"availableCount":1,"expiresAt":[1_900_000_000i64],"observedAt":1,"credentialFingerprint":"fp"}})).unwrap()).unwrap();
    let credits = super::stored_credits(&ctx, Some("fp"));
    assert_eq!(credits, json!({"availableCount":1,"expiresAt":[1_900_000_000i64],"credits":[],"observedAt":1}));
    assert!(super::stored_credits(&ctx, Some("other")).is_null());
}
/// 9 Nov 2026 (owner, 1.1.44): the Claude card showed no limits. The two rows a
/// native Claude turn files, in the CLI's order (its `rate_limit_event`, then
/// its `result`), must leave the limits and their percent on the page.
#[test]
fn a_claude_turn_leaves_its_limits_on_the_usage_page() {
    let (_root, ctx, _id) = claude_default_slot();
    let fingerprint = super::current_fingerprints(&ctx)["anthropic-cli"].clone().unwrap();
    let options = || super::WriteOptions { merge_rate_limit_windows: true, ..Default::default() };
    let rate = json!({"fiveHourStatus":"allowed","fiveHourResetsAt":1794510000,"rateLimitType":"seven_day","rateLimitObservedAt":1_700_000_000_000i64,"planTier":null,"isUsingOverage":false,"overageStatus":"rejected","overageResetsAt":null,
        "rateLimitWindows":[{"windowName":"seven_day","windowMinutes":10080,"resetsAt":1794510000.0,"usedPercent":50.0,"observedAt":1_700_000_000_000i64}],
        "credentialFingerprint":fingerprint,"connectionId":null});
    let tokens = json!({"lastTurnInputTokens":2.0,"lastTurnOutputTokens":4.0,"lastTurnCacheReadInputTokens":33558.0,"lastTurnCacheCreationInputTokens":13348.0,"planTier":null,"credentialFingerprint":fingerprint,"connectionId":null});
    assert!(super::write_provider_usage(&ctx, "anthropic-cli", &rate, options()));
    assert!(super::write_provider_usage(&ctx, "anthropic-cli", &tokens, options()));
    let (_, answer) = usage_answer(&ctx);
    let row = &answer["providers"]["anthropic-cli"];
    eprintln!("ROW {row}");
    assert_eq!(row["fiveHourStatus"], "allowed");
    assert_eq!(row["rateLimitWindows"][0]["usedPercent"], 50.0);
    assert_eq!(answer["defaultSourceBindings"]["anthropic-cli"]["storedUsageBound"], true);
}
/// 9 Nov 2026 (owner, 1.1.44): Claude Code rewrites `.credentials.json` every
/// time it refreshes its login. The account's stored limits must stay on the
/// page across that, and a later turn must not wipe them.
#[test]
fn a_claude_login_refresh_keeps_the_limits_on_the_page() {
    let (root, ctx, _id) = claude_default_slot();
    let home = root.path().join("named-claude");
    let fingerprint = super::current_fingerprints(&ctx)["anthropic-cli"].clone().unwrap();
    assert!(super::write_provider_usage(&ctx, "anthropic-cli",
        &json!({"fiveHourStatus":"allowed","rateLimitObservedAt":1_700_000_000_000i64,"credentialFingerprint":fingerprint,
            "rateLimitWindows":[{"windowName":"five_hour","windowMinutes":300,"resetsAt":1794510000,"usedPercent":42.0}]}),
        super::WriteOptions { merge_rate_limit_windows: true, ..Default::default() }));
    // The refresh: new token bytes, new size and modification time, same account.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(home.join(".credentials.json"), b"synthetic credential presence, refreshed login").unwrap();
    assert_eq!(super::current_fingerprints(&ctx)["anthropic-cli"], Some(fingerprint.clone()));
    let (_, answer) = usage_answer(&ctx);
    assert_eq!(answer["defaultSourceBindings"]["anthropic-cli"]["storedUsageBound"], true);
    assert_eq!(answer["providers"]["anthropic-cli"]["rateLimitWindows"][0]["usedPercent"], 42.0);
    // The next turn's tokens keep the limits beside them.
    let again = super::current_fingerprints(&ctx)["anthropic-cli"].clone().unwrap();
    assert!(super::write_provider_usage(&ctx, "anthropic-cli",
        &json!({"lastTurnOutputTokens":3,"credentialFingerprint":again}), super::WriteOptions { merge_rate_limit_windows: true, ..Default::default() }));
    let (_, answer) = usage_answer(&ctx);
    assert_eq!(answer["providers"]["anthropic-cli"]["rateLimitWindows"][0]["usedPercent"], 42.0);
    assert_eq!(answer["providers"]["anthropic-cli"]["lastTurnOutputTokens"], 3);
}
/// Another account signed in at the same Claude home never sees these limits.
#[test]
fn another_claude_account_does_not_inherit_the_limits() {
    let (root, ctx, _id) = claude_default_slot();
    let first = super::current_fingerprints(&ctx)["anthropic-cli"].clone().unwrap();
    std::fs::write(root.path().join("named-claude/.claude.json"), br#"{"oauthAccount":{"emailAddress":"other-subject@example.invalid"}}"#).unwrap();
    let second = super::current_fingerprints(&ctx)["anthropic-cli"].clone().unwrap();
    assert_ne!(first, second);
}
/// 5 Dec 2026 (Google's revised terms): the app-wide usage read never asks
/// Antigravity by itself (no background polling), yet the limits the card
/// read through the person's own `agy` are served to the rest of the app.
#[test]
fn antigravity_limits_are_served_but_only_the_card_asks_for_them() {
    assert!(crate::antigravity_policy::antigravity_limits_readable());
    let (_root, ctx) = context();
    assert!(super::write_provider_usage(&ctx, "antigravity",
        &json!({"rateLimitWindows":[{"windowName":"five_hour_gemini","windowMinutes":300,"usedPercent":40.0,"observedAt":1}],"rateLimitObservedAt":1}),
        super::WriteOptions::default()));
    let request = Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null);
    let response = super::UsageService::new().handle(&ctx, &request).unwrap();
    assert_eq!(response.status, 200);
    let answer: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(answer["providers"]["antigravity"]["rateLimitWindows"][0]["windowName"], "five_hour_gemini", "{answer}");
    assert!(!super::store_path(&ctx).with_file_name("antigravity-probe.json").exists(), "no reading was attempted");
}
