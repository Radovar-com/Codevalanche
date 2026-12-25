use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError};
use std::{collections::BTreeMap, sync::Arc};
struct NoExternal;
impl HttpTransport for NoExternal {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("Claude's limits come from its own CLI, never from HTTP here")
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
/// The answer Claude Code 2.1.319 gave on the reference system on 9 Nov 2026 (a Max
/// plan with no five-hour window), trimmed to the fields read here.
const REAL_ANSWER: &str = r#"{"session":{"total_cost_usd":0,"total_api_duration_ms":0,"model_usage":{}},"subscription_type":"max","rate_limits_available":true,"rate_limits":{"five_hour":null,"seven_day":{"utilization":52,"resets_at":"2026-11-12T19:00:00.942395+00:00","limit_dollars":null},"seven_day_opus":null,"extra_usage":{"is_enabled":false,"monthly_limit":12000,"used_credits":0,"utilization":0},"model_scoped":[{"display_name":"Fable","utilization":2,"resets_at":"2026-11-12T18:59:59.942573+00:00"}]},"behaviors":null}"#;

#[test]
fn the_cli_answer_gives_the_weekly_limit_and_invents_no_five_hour_window() {
    let answer: Value = crate::json_compat::from_str(REAL_ANSWER).unwrap();
    let windows = usage_windows(&answer, 5).unwrap();
    assert_eq!(windows.len(), 2, "a null five-hour window is not shown as 0%");
    assert_eq!(windows[0]["windowName"], "seven_day");
    assert_eq!(windows[0]["windowMinutes"], 10080);
    assert_eq!(windows[0]["usedPercent"], 52.0);
    assert_eq!(windows[0]["resetsAt"], 1794510001.0);
    assert_eq!(windows[0]["observedAt"], 5);
    // The plan's weekly cap on one model is a window of its own: it runs out
    // before the all-models week does, and the page showed nothing of it.
    assert_eq!(windows[1]["windowName"], "seven_day_fable");
    assert_eq!(windows[1]["windowMinutes"], 10080);
    assert_eq!(windows[1]["usedPercent"], 2.0);
    assert_eq!(windows[1]["resetsAt"], 1794510000.0);
    let odd: Value = crate::json_compat::from_str(r#"{"rate_limits_available":true,"rate_limits":{"seven_day":{"utilization":1,"resets_at":null},"model_scoped":[{"display_name":"Opus 5.5","utilization":140,"resets_at":null},{"display_name":" ","utilization":3},{"display_name":"Haiku","utilization":null}]}}"#).unwrap();
    let windows = usage_windows(&odd, 1).unwrap();
    assert_eq!(windows.len(), 2, "a model without a name or a reading is left out");
    assert_eq!(windows[1]["windowName"], "seven_day_opus_5_5");
    assert_eq!(windows[1]["usedPercent"], 100.0);
    let both: Value = crate::json_compat::from_str(r#"{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":7.5,"resets_at":"2026-11-09T22:00:00Z"},"seven_day":{"utilization":52,"resets_at":null}}}"#).unwrap();
    let windows = usage_windows(&both, 1).unwrap();
    assert_eq!(windows[0]["windowName"], "five_hour");
    assert_eq!(windows[0]["usedPercent"], 7.5);
    assert_eq!(windows[1]["resetsAt"], Value::Null);
}
/// The credits Claude Code 2.1.357 reported on 23 Dec 2026 for credits left on with
/// none remaining: Anthropic's page showed the switch on and a 120-credit month.
#[test]
fn credits_left_on_with_none_remaining_are_not_shown_as_off() {
    let answer = |extra: &str| -> Value {
        crate::json_compat::from_str(&format!(r#"{{"rate_limits":{{"extra_usage":{extra},"spend":{{"cap":{{"money":null,"credits":{{"amount_minor":12000,"exponent":2}}}},"spent":{{"money":null,"credits":{{"amount_minor":50,"exponent":2}}}},"balance":null}}}}}}"#)).unwrap()
    };
    let empty = extra_usage(&answer(r#"{"is_enabled":false,"monthly_limit":12000,"used_credits":50,"utilization":0,"disabled_reason":"out_of_credits","user_disabled":false,"spend_limit_reached":false}"#), 7);
    assert_eq!(empty, json!({"enabled":true,"monthlyLimit":12000,"usedCredits":50,"utilization":0,"outOfCredits":true,
        "limitCredits":120.0,"spentCredits":0.5,"balanceCredits":null,"observedAt":7}));
    let off = extra_usage(&answer(r#"{"is_enabled":false,"disabled_reason":"out_of_credits","user_disabled":true}"#), 7);
    assert_eq!(off["enabled"], false, "the person turned them off");
    let organization = extra_usage(&answer(r#"{"is_enabled":false,"disabled_reason":"org_level_disabled","user_disabled":false}"#), 7);
    assert_eq!(organization["enabled"], false);
}
#[test]
fn an_api_key_sign_in_has_no_plan_limits() {
    let answer: Value = crate::json_compat::from_str(r#"{"subscription_type":null,"rate_limits_available":false,"rate_limits":null}"#).unwrap();
    assert!(usage_windows(&answer, 1).is_none());
}
#[test]
fn the_reply_is_found_past_hook_notices_and_a_refusal_is_not_a_reading() {
    let stdout = format!(
        "{}\n{}\n{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"codevalanche-usage\",\"response\":{REAL_ANSWER}}}}}\n",
        r#"{"type":"system","subtype":"hook_started"}"#,
        r#"{"type":"control_response","response":{"subtype":"success","request_id":"someone-else","response":{}}}"#
    );
    let answer = answer_in(stdout.as_bytes()).unwrap().unwrap();
    assert_eq!(answer["subscription_type"], "max");
    assert!(answer_in(br#"{"type":"system","subtype":"hook_started"}"#).is_none());
    let refused = br#"{"type":"control_response","response":{"subtype":"error","request_id":"codevalanche-usage","error":"Unknown subtype"}}"#;
    assert_eq!(answer_in(refused), Some(Err(())));
}

/// Builds the stand-in CLI once per test folder, with the toolchain the
/// other native fixtures use (falling back to the `rustc` on PATH).
fn stand_in_cli(root: &std::path::Path) -> std::path::PathBuf {
    let cli = root.join(if cfg!(windows) { "claude.exe" } else { "claude" });
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/limits/fn2-claude-usage-fixture.rs");
    let build = |program: &str, prefix: &[&str]| {
        std::process::Command::new(program)
            .args(prefix)
            .args(["--edition=2021", "-O"])
            .arg(&source)
            .arg("-o")
            .arg(&cli)
            .status()
            .is_ok_and(|status| status.success())
    };
    assert!(
        build("rustup", &["run", "1.100.1", "rustc"]) || build("rustc", &[]),
        "the stand-in Claude CLI must build"
    );
    std::fs::write(root.join("answer.json"), REAL_ANSWER).unwrap();
    cli
}
fn signed_in(root: &std::path::Path) -> (Context, std::path::PathBuf) {
    let (user, home) = (root.join("user"), root.join("named-claude"));
    for directory in [&user, &home] {
        std::fs::create_dir_all(directory).unwrap();
    }
    std::fs::write(home.join(".credentials.json"), b"synthetic credential presence").unwrap();
    std::fs::write(
        home.join(".claude.json"),
        br#"{"oauthAccount":{"emailAddress":"synthetic-subject@example.invalid"}}"#,
    )
    .unwrap();
    let cli = stand_in_cli(root);
    let env = BTreeMap::from([
        ("HOME".into(), user.to_string_lossy().into_owned()),
        ("USERPROFILE".into(), user.to_string_lossy().into_owned()),
        ("CLAUDE_CONFIG_DIR".into(), home.to_string_lossy().into_owned()),
        ("CODEVALANCHE_CLAUDE_CLI_PATH".into(), cli.to_string_lossy().into_owned()),
        ("FN2_CLAUDE_USAGE_PROBE".into(), "1".into()),
    ]);
    let ctx = Context::new(root.to_owned(), env, 1_700_000_000_000, Arc::new(NoExternal), Arc::new(NoExternal)).unwrap();
    (ctx, root.join("stdin.log"))
}

/// Owner, 9 Nov 2026: the limits must show without a new message and without
/// spending quota. Opening the usage page asks the CLI, files the reading
/// under this account, and never writes a prompt.
#[test]
fn opening_the_usage_page_reads_claude_limits_without_a_message() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, log) = signed_in(root.path());
    let response = UsageService::new()
        .handle(&ctx, &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null))
        .unwrap();
    assert_eq!(response.status, 200);
    let answer: Value = crate::json_compat::from_slice(&response.body).unwrap();
    let row = &answer["providers"]["anthropic-cli"];
    assert_eq!(row["rateLimitWindows"][0]["windowName"], "seven_day");
    assert_eq!(row["rateLimitWindows"][0]["usedPercent"], 52.0);
    assert_eq!(row["planTier"], "max");
    assert_eq!(row["extraUsage"], json!({"enabled":false,"monthlyLimit":12000,"usedCredits":0,"utilization":0,"outOfCredits":false,"limitCredits":null,"spentCredits":null,"balanceCredits":null,"observedAt":ctx.now_ms}));
    assert_eq!(
        read_bound_snapshot(&ctx)["anthropic-cli"]["rateLimitWindows"][0]["usedPercent"],
        52.0,
        "the reading is bound to the signed-in account"
    );
    let sent = std::fs::read_to_string(&log).unwrap();
    assert_eq!(sent.lines().count(), 1, "only the usage request was written: {sent}");
    assert!(sent.contains(r#""subtype":"get_usage""#));
    assert!(!sent.contains(r#""type":"user""#));
    // A fresh reading is shown as it is: no second CLI start.
    let _ = UsageService::new()
        .handle(&ctx, &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null))
        .unwrap();
    assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1);
}

/// A stale reading is asked again; a reading of another account is never
/// shown as this one's.
#[test]
fn a_stale_reading_is_asked_again() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, log) = signed_in(root.path());
    let probe = ClaudeProbe::default();
    probe.refresh_within(&ctx, &Value::Null, Some(Duration::from_secs(10)));
    assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1);
    ctx.now_ms += FRESH_MS + 1;
    let stored = read_bound_snapshot(&ctx)["anthropic-cli"].clone();
    probe.refresh_within(&ctx, &stored, Some(Duration::from_secs(10)));
    assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 2);
    assert_eq!(
        read_bound_snapshot(&ctx)["anthropic-cli"]["rateLimitObservedAt"],
        ctx.now_ms
    );
}

#[test]
fn a_claude_extra_usage_reading_is_reused_without_quota_windows() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, log) = signed_in(root.path());
    std::fs::write(root.path().join("answer.json"), br#"{"rate_limits_available":true,"rate_limits":{"extra_usage":{"is_enabled":true,"utilization":18}}}"#).unwrap();
    for _ in 0..2 {
        let response = UsageService::new()
            .handle(&ctx, &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null))
            .unwrap();
        let answer: Value = crate::json_compat::from_slice(&response.body).unwrap();
        let row = &answer["providers"]["anthropic-cli"];
        assert_eq!(row["extraUsage"]["utilization"], 18);
        assert_eq!(row["rateLimitWindows"], json!([]));
    }
    assert_eq!(std::fs::read_to_string(log).unwrap().lines().count(), 1);
}

/// 22 Dec 2026: the CLI was ended by force the moment it answered. One renewing
/// the person's login then never saves it, and the person is signed out.
#[test]
fn the_cli_ends_by_itself_after_its_answer() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _) = signed_in(root.path());
    let closing = std::fs::File::create(root.path().join("closing.lock")).unwrap();
    closing.lock().unwrap();
    ClaudeProbe::default().refresh_within(&ctx, &Value::Null, Some(Duration::from_secs(10)));
    assert_eq!(read_bound_snapshot(&ctx)["anthropic-cli"]["rateLimitWindows"][0]["usedPercent"], 52.0);
    // The reading is filed while the CLI is still closing.
    let running = std::fs::File::open(root.path().join("running.lock")).unwrap();
    assert!(running.try_lock().is_err(), "the CLI still runs after its answer");
    drop(closing);
    // Its lock is released when it ends, by itself or by force (past `CLOSE_GRACE`).
    running.lock().unwrap();
    assert!(root.path().join("closed.log").exists(), "the CLI finished its own work");
}
