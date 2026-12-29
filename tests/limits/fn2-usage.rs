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

fn files(ctx: &Context, provider: &str, row: Value) {
    assert!(super::write_provider_usage(ctx, provider, &row, super::WriteOptions { merge_rate_limit_windows: true, ..Default::default() }));
}
/// A turn that says nothing about the limit keeps the last one, dated by the
/// turn that saw it: a new date would show a six-hour-old warning as current.
#[test]
fn a_turn_without_a_limit_keeps_the_last_one_with_its_own_date() {
    let (_root, mut ctx) = context();
    let seen = ctx.now_ms;
    files(&ctx, "anthropic-cli", json!({"fiveHourStatus":"allowed_warning","rateLimitType":"weekly","rateLimitObservedAt":seen,"lastTurnInputTokens":10,"lastTurnOutputTokens":146}));
    ctx.now_ms = seen + 6 * 60 * 60 * 1000;
    files(&ctx, "anthropic-cli", json!({"lastTurnInputTokens":3,"lastTurnOutputTokens":5}));
    let row = super::read_snapshot(&ctx)["anthropic-cli"].clone();
    assert_eq!((&row["lastTurnInputTokens"], &row["lastTurnOutputTokens"]), (&json!(3), &json!(5)));
    assert_eq!((&row["fiveHourStatus"], &row["rateLimitType"], &row["rateLimitObservedAt"]), (&json!("allowed_warning"), &json!("weekly"), &json!(seen)));
    assert!(row["fiveHourResetsAt"].is_null(), "no reset moment is made up");
    assert_ne!(row["updatedAt"], json!("1970-01-01T00:00:00.000Z"));
    files(&ctx, "codex", json!({"lastTurnInputTokens":1}));
    let both = super::read_snapshot(&ctx);
    assert_eq!(both["anthropic-cli"], row);
    assert!(both["codex"]["rateLimitType"].is_null() && both["codex"]["rateLimitObservedAt"].is_null());
}
/// What Codex did not measure stays unknown on disk, never 0; what it did
/// measure survives a later turn that reports tokens only.
#[test]
fn unmeasured_windows_stay_unknown_and_measured_ones_outlive_a_token_only_turn() {
    let (_root, ctx) = context();
    let bare = super::read_codex_windows(&json!({"rateLimits":{"primary":{"limitName":"five_hour"}}}), ctx.now_ms);
    assert_eq!(bare, json!([{"windowName":"five_hour","windowMinutes":null,"resetsAt":null,"usedPercent":null,"observedAt":ctx.now_ms}]));
    files(&ctx, "codex", json!({"rateLimitWindows":bare}));
    let row = super::read_snapshot(&ctx)["codex"].clone();
    assert_eq!(row["rateLimitWindows"], bare);
    assert!(row["lastTurnInputTokens"].is_null() && row["planTier"].is_null());
    for nothing in [json!({"turn":{"id":"t"}}), Value::Null] {
        assert_eq!(super::read_codex_windows(&nothing, 1), json!([]));
    }
    let measured = super::read_codex_windows(&json!({"rateLimits":{"primary":{"limitName":"five_hour","usedPercent":42.5,"resetsAt":1_784_067_600},"secondary":{"limitName":"weekly","usedPercent":7,"resetsInSeconds":3_600}}}), ctx.now_ms);
    assert_eq!(measured[1]["resetsAt"].as_i64(), Some(ctx.now_ms as i64 / 1000 + 3_600), "a relative reset is dated by the moment it was read");
    files(&ctx, "codex", json!({"rateLimitWindows":measured,"planTier":"pro"}));
    files(&ctx, "codex", json!({"lastTurnOutputTokens":33}));
    let row = super::read_snapshot(&ctx)["codex"].clone();
    assert_eq!((&row["rateLimitWindows"], &row["planTier"], &row["lastTurnOutputTokens"]), (&measured, &json!("pro"), &json!(33)));
}
/// The page shows the signed-in account's row and drops another account's; a
/// row from before rows named their account proves nothing and stays.
#[test]
fn the_page_drops_only_a_row_proven_to_be_another_accounts() {
    let (_root, ctx, _id) = claude_default_slot();
    files(&ctx, "anthropic-cli", json!({"fiveHourStatus":"rejected","credentialFingerprint":"the-previous-account"}));
    assert_eq!(super::read_snapshot(&ctx)["anthropic-cli"]["fiveHourStatus"], "rejected");
    assert!(super::read_bound_snapshot(&ctx).get("anthropic-cli").is_none());
    let current = super::current_fingerprints(&ctx)["anthropic-cli"].clone().unwrap();
    files(&ctx, "anthropic-cli", json!({"lastTurnInputTokens":2,"credentialFingerprint":current}));
    let row = super::read_bound_snapshot(&ctx)["anthropic-cli"].clone();
    assert_eq!(row["lastTurnInputTokens"], 2);
    assert!(row["fiveHourStatus"].is_null(), "the other account's limit is not carried over");
    std::fs::write(super::store_path(&ctx), br#"{"anthropic-cli":{"fiveHourStatus":"allowed"}}"#).unwrap();
    assert_eq!(super::read_bound_snapshot(&ctx)["anthropic-cli"]["fiveHourStatus"], "allowed");
}
/// The name of a credential in the store cannot be turned back into it.
#[test]
fn a_credentials_stored_name_shows_nothing_of_it() {
    let secret = concat!("sk-ant-", "oat01-THIS-IS-THE-WHOLE-SECRET-abcdef0123456789");
    let name = super::credential_fingerprint(secret).unwrap();
    assert!(name.len() == 32 && name.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{name}");
    for part in secret.as_bytes().windows(6) {
        assert!(!name.contains(std::str::from_utf8(part).unwrap()));
    }
    // SHA-256 of the secret alone, cut to the same length: the name is not that.
    assert_ne!(name, "1cc433f2e7f5ed6fefa57ff24b629158");
    assert_ne!(super::credential_fingerprint("a"), super::credential_fingerprint("b"));
    assert_eq!(super::credential_fingerprint("a"), super::credential_fingerprint("a"));
    assert_eq!(super::credential_fingerprint("   "), None);
}
/// A rejection and a reading of the windows are dated each by its own moment:
/// the composer's banner compares the two (the same rows as in
/// tests/limits/codevalanche-desktop-codex-quota-authority-regression.test.mts).
#[test]
fn a_rejection_and_the_windows_beside_it_keep_their_own_dates() {
    const RESET: i64 = 1_790_960_400;
    let now = 1_790_942_400_000i64;
    let rejected = |at: i64| json!({"fiveHourStatus":"rejected","fiveHourResetsAt":RESET,"rateLimitType":"five_hour","rateLimitObservedAt":at,
        "rateLimitWindows":[{"windowName":"primary","windowMinutes":300,"resetsAt":RESET,"usedPercent":100,"observedAt":at}]});
    let measured = |used: i64, at: i64| json!({"rateLimitObservedAt":at,
        "rateLimitWindows":[{"windowName":"primary","windowMinutes":300,"resetsAt":RESET,"usedPercent":used,"observedAt":at}]});
    let write = |ctx: &Context, row: &Value| assert!(super::write_provider_usage(ctx, "codex", row, super::WriteOptions::default()));
    let (_root, ctx) = context();
    write(&ctx, &rejected(now - 600_000));
    write(&ctx, &measured(20, now - 5_000));
    let row = super::read_snapshot(&ctx)["codex"].clone();
    assert_eq!((&row["fiveHourStatus"], row["limitStatusObservedAt"].as_f64()), (&json!("rejected"), Some((now - 600_000) as f64)), "the newer reading does not re-date the rejection");
    assert_eq!((&row["rateLimitObservedAt"], &row["fiveHourResetsAt"]), (&json!(now - 5_000), &json!(RESET)));
    assert_eq!(row["rateLimitWindows"], measured(20, now - 5_000)["rateLimitWindows"]);
    write(&ctx, &rejected(now));
    let row = super::read_snapshot(&ctx)["codex"].clone();
    assert_eq!(row["limitStatusObservedAt"].as_f64(), Some(now as f64));
    assert_eq!(row["rateLimitWindows"], rejected(now)["rateLimitWindows"]);
    // A reading taken before the last one changes nothing.
    write(&ctx, &measured(20, now - 1));
    assert_eq!(super::read_snapshot(&ctx)["codex"]["rateLimitWindows"], row["rateLimitWindows"]);
}
/// What a turn read from and wrote to the cache is kept apart, stays when a
/// later turn does not say it, and never passes to another account.
#[test]
fn a_turns_cache_counts_are_kept_apart_and_unknown_is_never_zero() {
    let cache = |ctx: &Context| {
        let row = super::read_snapshot(ctx)["anthropic-cli"].clone();
        (row["lastTurnCacheReadInputTokens"].clone(), row["lastTurnCacheCreationInputTokens"].clone(), row["lastTurnInputTokens"].clone())
    };
    let (_root, ctx) = context();
    files(&ctx, "anthropic-cli", json!({"lastTurnInputTokens":10}));
    assert_eq!(cache(&ctx), (Value::Null, Value::Null, json!(10)));
    files(&ctx, "anthropic-cli", json!({"credentialFingerprint":"account-a","lastTurnInputTokens":500,"lastTurnCacheReadInputTokens":200_000,"lastTurnCacheCreationInputTokens":4_096}));
    assert_eq!(cache(&ctx), (json!(200_000), json!(4_096), json!(500)));
    let disk: Value = serde_json::from_slice(&std::fs::read(super::store_path(&ctx)).unwrap()).unwrap();
    assert_eq!(disk["anthropic-cli"]["lastTurnCacheReadInputTokens"], 200_000);
    assert_eq!(disk["anthropic-cli"]["lastTurnCacheCreationInputTokens"], 4_096);
    for patch in [json!({"lastTurnInputTokens":5}), json!({"credentialFingerprint":"account-a","lastTurnInputTokens":5})] {
        files(&ctx, "anthropic-cli", patch);
        assert_eq!(cache(&ctx), (json!(200_000), json!(4_096), json!(5)));
    }
    files(&ctx, "anthropic-cli", json!({"credentialFingerprint":"account-b","lastTurnInputTokens":6}));
    assert_eq!(cache(&ctx), (Value::Null, Value::Null, json!(6)));
    files(&ctx, "anthropic-cli", json!({"lastTurnCacheReadInputTokens":"200000"}));
    assert_eq!(cache(&ctx).0, Value::Null, "a string is not a count");
}
/// Two writers at once keep both rows; each named account has its own beside.
#[test]
fn writers_at_the_same_moment_keep_each_others_rows() {
    let (_root, ctx) = context();
    files(&ctx, "baseline", json!({"lastTurnInputTokens":7}));
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        for (provider, tokens) in [("a", 11), ("b", 22)] {
            let (ctx, start) = (&ctx, &start);
            scope.spawn(move || {
                start.wait();
                files(ctx, provider, json!({"lastTurnInputTokens":tokens,"connectionId":format!("connection-{provider}"),"credentialFingerprint":format!("fingerprint-{provider}")}));
            });
        }
    });
    let rows = super::read_snapshot(&ctx);
    assert_eq!((&rows["a"]["lastTurnInputTokens"], &rows["b"]["lastTurnInputTokens"], &rows["baseline"]["lastTurnInputTokens"]), (&json!(11), &json!(22), &json!(7)));
    assert_eq!(rows["a@connection-a"]["credentialFingerprint"], "fingerprint-a");
    assert_eq!(rows["b@connection-b"]["credentialFingerprint"], "fingerprint-b");
}
/// A file it cannot read or does not know, and a lock of any owner, however
/// old, stop the write quickly and stay byte for byte.
#[test]
fn an_unknown_file_or_a_held_lock_is_left_exactly_as_it_was() {
    let (_root, ctx) = context();
    let path = super::store_path(&ctx);
    let refused = || {
        let began = std::time::Instant::now();
        assert!(!super::write_provider_usage(&ctx, "codex", &json!({"lastTurnInputTokens":10}), super::WriteOptions::default()));
        assert!(began.elapsed() < std::time::Duration::from_secs(1), "a turn never waits long for this");
    };
    for raw in ["{broken", "null", "[]", r#"{"format":"future-store/2","rows":[]}"#, r#"{"codex":{"futurePolicy":true}}"#, r#"{"codex":{"lastTurnInputTokens":"invalid"}}"#] {
        std::fs::write(&path, raw).unwrap();
        refused();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
    let kept = r#"{"baseline":{"providerId":"baseline","lastTurnInputTokens":7}}"#;
    std::fs::write(&path, kept).unwrap();
    let lock = std::path::PathBuf::from(format!("{}.lock", path.display()));
    // An owner that is gone, one that runs (this process) and one nobody knows.
    for owner in ["99999999:1:dead-owner".to_owned(), format!("{}:1:live-owner", std::process::id()), "unrecognized-owner".into()] {
        std::fs::write(&lock, &owner).unwrap();
        std::fs::File::options().write(true).open(&lock).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();
        refused();
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), owner);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), kept);
    }
    std::fs::remove_file(&lock).unwrap();
    files(&ctx, "recovered", json!({"lastTurnInputTokens":33}));
    let rows = super::read_snapshot(&ctx);
    assert_eq!((&rows["baseline"]["lastTurnInputTokens"], &rows["recovered"]["lastTurnInputTokens"]), (&json!(7), &json!(33)));
    // A file that cannot be read is not an empty one.
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    refused();
    assert!(path.is_dir());
}
/// The local provider's older name is read as the current one, the current
/// name wins, and a run on another account leaves the active account's row.
#[test]
fn an_older_provider_name_and_the_active_accounts_row_survive_another_accounts_write() {
    let (_root, ctx) = context();
    let path = super::store_path(&ctx);
    std::fs::write(&path, json!({
        "codevalanche-local": {"providerId":"codevalanche-local","fiveHourStatus":"allowed"},
        "codevalanche-local@connection_legacy": {"providerId":"codevalanche-local","connectionId":"connection_legacy","fiveHourStatus":"available"},
        "codex": {"providerId":"codex","connectionId":"active","credentialFingerprint":"active-fp","fiveHourStatus":"allowed"},
    }).to_string()).unwrap();
    assert!(super::write_provider_usage(&ctx, "codex", &json!({"connectionId":"other","credentialFingerprint":"other-fp","fiveHourStatus":"rejected"}),
        super::WriteOptions { connection_row_only: true, ..Default::default() }));
    let rows = super::read_snapshot(&ctx);
    assert!(rows.get("codevalanche-local").is_none());
    assert_eq!((&rows["creator-local"]["providerId"], &rows["creator-local"]["fiveHourStatus"]), (&json!("creator-local"), &json!("allowed")));
    assert_eq!((&rows["creator-local@connection_legacy"]["providerId"], &rows["creator-local@connection_legacy"]["connectionId"]), (&json!("creator-local"), &json!("connection_legacy")));
    assert_eq!((&rows["codex"]["credentialFingerprint"], &rows["codex"]["fiveHourStatus"]), (&json!("active-fp"), &json!("allowed")));
    assert_eq!((&rows["codex@other"]["credentialFingerprint"], &rows["codex@other"]["fiveHourStatus"]), (&json!("other-fp"), &json!("rejected")));
    for (first, second) in [("creator-local", "codevalanche-local"), ("codevalanche-local", "creator-local")] {
        std::fs::write(&path, format!(r#"{{"{first}":{{"fiveHourStatus":"{first}"}},"{second}":{{"fiveHourStatus":"{second}"}}}}"#)).unwrap();
        assert_eq!(super::read_snapshot(&ctx)["creator-local"]["fiveHourStatus"], "creator-local");
    }
}
