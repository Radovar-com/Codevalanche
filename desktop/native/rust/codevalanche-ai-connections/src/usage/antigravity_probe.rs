//! f94 (21 Nov 2026): Antigravity's remaining quota, read only
//! through the person's own, unmodified `agy` CLI: `agy -p /quota
//! --output-format json` answers with Antigravity's quota screen as data.
//! No prompt runs and no quota is spent.
//!
//! 23 Nov 2026 (Google's terms for Gemini subscriptions): the earlier direct
//! reading (Antigravity's sign-in from Credential Manager or
//! `credentials.json`, a token refresh and Google's `v1internal` quota calls)
//! is deleted for good. Driving `agy -p` from this app is off as well while
//! [`ANTIGRAVITY_CONSUMER_TOS_STRICT`](crate::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT)
//! is on: then nothing runs and the card says the limits stay in Antigravity.
//! Without `agy` the note says `agy_not_found` and nothing is filed.
//!
//! Each bucket becomes a window in the usage store's shape, named by family
//! and length (`five_hour_gemini`, `seven_day_claude_gpt`), filed under the
//! `antigravity` row.
use super::*;
use crate::antigravity_policy::{antigravity_limits_readable, ANTIGRAVITY_REFUSED};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};

/// A reading younger than this is shown as it is.
pub const FRESH_MS: i64 = 120_000;

fn sanitized(name: &str) -> String {
    let lowered: String = name.trim().to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    lowered.split('_').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("_")
}

/// Argon and Carbon are metered apart from the default Gemini buckets; the
/// `3p-` buckets are the Claude and GPT models' shared quota.
fn family(bucket_id: &str, group: Option<&str>) -> String {
    let group = group.map(str::trim).filter(|g| !g.is_empty());
    if bucket_id.starts_with("gemini-argon-") {
        return group.map(sanitized).unwrap_or_else(|| "gemini_argon".into());
    }
    if bucket_id.starts_with("gemini-carbon-") {
        return group.map(sanitized).unwrap_or_else(|| "gemini_carbon".into());
    }
    if bucket_id.starts_with("gemini-") {
        return "gemini".into();
    }
    if bucket_id.starts_with("3p-") {
        return "claude_gpt".into();
    }
    sanitized(group.unwrap_or(bucket_id))
}

fn epoch_seconds(text: &str) -> Option<f64> {
    chrono::DateTime::parse_from_rfc3339(text).ok().map(|at| (at.timestamp_millis() as f64 / 1000.0).round())
}

fn window(name: String, minutes: Option<i64>, remaining: &Value, reset: Option<&str>, now_ms: i64) -> Option<Value> {
    let remaining = remaining.as_f64().filter(|f| f.is_finite())?;
    Some(json!({
        "windowName": name,
        "windowMinutes": minutes,
        "resetsAt": reset.and_then(epoch_seconds),
        "usedPercent": (1.0 - remaining.clamp(0.0, 1.0)) * 100.0,
        "observedAt": now_ms,
    }))
}

/// Windows from a `retrieveUserQuotaSummary` answer requested at `requested_ms`.
pub fn summary_windows(response: &Value, requested_ms: i64) -> Vec<Value> {
    let grouped: Vec<(Option<&str>, &Vec<Value>)> = response["groups"].as_array().into_iter().flatten()
        .filter_map(|g| g["buckets"].as_array().filter(|b| !b.is_empty()).map(|b| (g["displayName"].as_str(), b)))
        .collect();
    let groups = if grouped.is_empty() {
        response["buckets"].as_array().map(|b| vec![(None, b)]).unwrap_or_default()
    } else {
        grouped
    };
    let mut out: Vec<Value> = Vec::new();
    for (group, buckets) in groups {
        for bucket in buckets {
            let Some(id) = bucket["bucketId"].as_str().filter(|id| !id.is_empty()) else { continue };
            if bucket["disabled"] == true {
                continue;
            }
            let family = family(id, group);
            let (name, minutes) = match bucket["window"].as_str() {
                Some("5h") => (format!("five_hour_{family}"), Some(300)),
                Some("weekly") => (format!("seven_day_{family}"), Some(10_080)),
                _ => (family, None),
            };
            // An untouched bucket reports a reset one full window from now: no reset to show.
            let reset = bucket["resetTime"].as_str().filter(|reset| {
                let untouched = bucket["remainingFraction"].as_f64() == Some(1.0) && bucket["description"].is_null()
                    && minutes.zip(epoch_seconds(reset)).is_some_and(|(m, at)| ((at * 1000.0) as i64 - requested_ms - m * 60_000).abs() <= 60_000);
                !untouched
            });
            if out.iter().any(|w| w["windowName"] == name.as_str()) {
                continue;
            }
            if let Some(w) = window(name, minutes, &bucket["remainingFraction"], reset, requested_ms) {
                out.push(w);
            }
        }
    }
    out
}

/// Where the last reading stopped, beside the usage store: the step and a
/// short reason, never a token. 1.1.72.13 probe (21 Nov 2026): the card said
/// "has not reported its limits yet" on a signed-in PC and nothing said why.
pub fn note_path(ctx: &Context) -> PathBuf {
    store_path(ctx).with_file_name("antigravity-probe.json")
}
fn note(ctx: &Context, step: &str, reason: &str) {
    let path = note_path(ctx);
    let _ = path.parent().map(std::fs::create_dir_all);
    let _ = codevalanche_fs_atomic::atomic::replace_file(&path, json!({"at": ctx.now_ms, "step": step, "reason": reason}).to_string().as_bytes());
}

/// `agy -p /quota --output-format json` (Antigravity CLI, 22 Nov 2026 on
/// Maintainer's PC) answers with its quota screen as data under `command.data`:
/// `groups[].name`, `groups[].buckets[]` with `id`, `window` (`5h`/`weekly`),
/// `remaining_fraction`, `reset_time` and `description`. The same buckets as
/// `retrieveUserQuotaSummary`, in the CLI's own spelling: read into that shape.
pub fn cli_quota_summary(output: &Value) -> Option<Value> {
    let groups = output["command"]["data"]["groups"].as_array()?;
    let groups: Vec<Value> = groups.iter().map(|group| json!({
        "displayName": group["name"],
        "buckets": group["buckets"].as_array().into_iter().flatten().map(|bucket| json!({
            "bucketId": bucket["id"],
            "window": bucket["window"],
            "remainingFraction": bucket["remaining_fraction"],
            "resetTime": bucket["reset_time"],
            "description": bucket["description"],
            "disabled": bucket["disabled"],
        })).collect::<Vec<_>>(),
    })).collect();
    Some(json!({ "groups": groups }))
}

const AGY: &str = codevalanche_platform::executable!("agy");

/// The person's own `agy`: on `PATH`, else Google's per-user install folder.
fn agy_command(ctx: &Context) -> Option<PathBuf> {
    let usable = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file());
    let path_var = ["PATH", "Path", "path"].iter().find_map(|name| ctx.env(name)).map(str::to_owned);
    path_var.iter().flat_map(|value| std::env::split_paths(std::ffi::OsStr::new(value)).collect::<Vec<_>>())
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(AGY))
        .find(|candidate| usable(candidate))
        .or_else(|| {
            let standard = PathBuf::from(ctx.env("LOCALAPPDATA")?).join("agy").join("bin").join(AGY);
            usable(&standard).then_some(standard)
        })
}

/// Antigravity's own `/quota`, through the person's CLI with its own sign-in:
/// this app never reads, holds or sends a credential, and no prompt runs.
fn cli_windows(ctx: &Context) -> Result<Vec<Value>, String> {
    let command_path = agy_command(ctx).ok_or_else(|| "agy_not_found".to_owned())?;
    let mut command = std::process::Command::new(&command_path);
    command.args(["-p", "/quota", "--output-format", "json"]).env_clear().envs(crate::accounts::environment::harness_environment(ctx)).current_dir(&ctx.user_data);
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let requested = chrono::Utc::now().timestamp_millis();
    let output = codevalanche_platform::bounded_exchange::run_with_input(&mut command, &[], Duration::from_secs(30), 1024 * 1024, &cancel)
        .map_err(|error| format!("cli_{error:?}").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(60).collect::<String>())?;
    if !output.success {
        return Err(format!("cli_exit_{}", output.status_code.unwrap_or(-1)));
    }
    let answer: Value = crate::json_compat::from_slice(&output.stdout).map_err(|_| "cli_json".to_owned())?;
    let summary = cli_quota_summary(&answer).ok_or_else(|| "cli_no_groups".to_owned())?;
    Ok(summary_windows(&summary, requested))
}

/// One reading, filed under `antigravity`. True when a reading was filed.
/// Only Antigravity's own CLI is asked (Maintainer, 22–23 Nov 2026), and only when
/// the consumer-terms switch allows it.
pub fn run(ctx: &Context) -> bool {
    if !antigravity_limits_readable() {
        note(ctx, "policy", ANTIGRAVITY_REFUSED);
        return false;
    }
    let windows = match cli_windows(ctx) {
        Ok(windows) if !windows.is_empty() => windows,
        Ok(_) => { note(ctx, "quota", "cli_no_buckets"); return false }
        Err(reason) => { note(ctx, "cli", &reason); return false }
    };
    let Some(fingerprint) = credential_fingerprint("antigravity-cli-quota") else { return false };
    let filed = store::write_guarded(ctx, "antigravity",
        &json!({"rateLimitWindows": windows, "rateLimitObservedAt": ctx.now_ms, "credentialFingerprint": fingerprint}),
        WriteOptions { clear_provider_connection_id: true, ..Default::default() },
        &|| true);
    note(ctx, if filed { "filed" } else { "store" }, "cli");
    filed
}

use super::refresh::State;

#[derive(Clone)]
pub struct AntigravityProbe {
    state: Arc<State>,
}
impl Default for AntigravityProbe {
    fn default() -> Self {
        static STATE: OnceLock<Arc<State>> = OnceLock::new();
        Self { state: STATE.get_or_init(Default::default).clone() }
    }
}
impl AntigravityProbe {
    /// Starts a reading when the stored one is older than [`FRESH_MS`], and
    /// waits for it at most `wait`; a reading still running files itself for
    /// the page's next refresh.
    pub fn refresh_within(&self, ctx: &Context, stored: &Value, wait: Option<Duration>) {
        let fresh = stored["rateLimitObservedAt"].as_i64().is_some_and(|at| ctx.now_ms >= at && ctx.now_ms - at < FRESH_MS)
            && stored["rateLimitWindows"].as_array().is_some_and(|w| !w.is_empty());
        if fresh {
            return;
        }
        self.state.refresh(store_path(ctx), ctx.now_ms, wait, ctx, run);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};

    const NOW: i64 = 1_800_000_000_000;
    fn iso(ms: i64) -> String {
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms).unwrap().to_rfc3339()
    }

    /// Captured on Maintainer's PC, 22 Nov 2026: `agy -p "/quota" --output-format json`.
    const CLI_QUOTA: &str = r#"{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t78%\t2026-11-28T09:19:23Z\nGemini Models\tFive Hour Limit Remaining\t26%\t2026-11-22T13:15:32Z\nClaude and GPT models\tWeekly Limit Remaining\t96%\t2026-11-28T13:34:06Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-22T16:53:55Z\nGemini 4 Argon\tGemini 4 Argon Weekly Limit\t100%\t2026-11-29T11:53:55Z\n","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 5 days, 21 hours.","window":"weekly","remaining_fraction":0.7821580171585083,"reset_time":"2026-11-28T09:19:23Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","description":"You have used some of your 5-hour limit, it will fully refresh in 1 hour, 21 minutes.","window":"5h","remaining_fraction":0.263317734003067,"reset_time":"2026-11-22T13:15:32Z"}]},{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","description":"You have used some of your weekly limit, it will fully refresh in 6 days, 1 hour.","window":"weekly","remaining_fraction":0.9644032120704651,"reset_time":"2026-11-28T13:34:06Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"2026-11-22T16:53:55Z"}]},{"name":"Gemini 4 Argon","description":"For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.","buckets":[{"id":"gemini-argon-wtu-weekly","name":"Gemini 4 Argon Weekly Limit","window":"weekly","remaining_fraction":1,"reset_time":"2026-11-29T11:53:55Z"}]}]}}}"#;

    #[test]
    fn the_cli_quota_screen_becomes_the_same_windows() {
        let answer: Value = serde_json::from_str(CLI_QUOTA).unwrap();
        let requested = chrono::DateTime::parse_from_rfc3339("2026-11-22T11:53:55Z").unwrap().timestamp_millis();
        let windows = summary_windows(&cli_quota_summary(&answer).unwrap(), requested);
        let names: Vec<&str> = windows.iter().map(|w| w["windowName"].as_str().unwrap()).collect();
        assert_eq!(names, ["seven_day_gemini", "five_hour_gemini", "seven_day_claude_gpt", "five_hour_claude_gpt", "seven_day_gemini_4_argon"]);
        let used = |name: &str| windows.iter().find(|w| w["windowName"] == name).unwrap()["usedPercent"].as_f64().unwrap().round();
        assert_eq!((used("five_hour_gemini"), used("seven_day_gemini"), used("five_hour_claude_gpt")), (74.0, 22.0, 0.0));
        let resets = |name: &str| windows.iter().find(|w| w["windowName"] == name).unwrap()["resetsAt"].clone();
        assert_eq!(resets("five_hour_gemini"), json!(chrono::DateTime::parse_from_rfc3339("2026-11-22T13:15:32Z").unwrap().timestamp() as f64));
        assert_eq!(cli_quota_summary(&json!({"status":"SUCCESS"})), None, "no quota screen, no reading");
    }

    #[test]
    fn summary_buckets_become_windows_by_family_and_length() {
        let answer = json!({"groups":[
            {"displayName":"Gemini","buckets":[
                {"bucketId":"gemini-pro-5h","window":"5h","remainingFraction":0.25,"resetTime":iso(NOW + 3_600_000),"description":"used"},
                {"bucketId":"gemini-pro-weekly","window":"weekly","remainingFraction":1.0,"resetTime":iso(NOW + 10_080 * 60_000)},
                {"bucketId":"gemini-flash-off","window":"5h","remainingFraction":0.5,"disabled":true}]},
            {"displayName":"Partner models","buckets":[
                {"bucketId":"3p-shared-weekly","window":"weekly","remainingFraction":0.6,"resetTime":iso(NOW + 86_400_000),"description":"x"}]}]});
        let windows = summary_windows(&answer, NOW);
        let names: Vec<&str> = windows.iter().map(|w| w["windowName"].as_str().unwrap()).collect();
        assert_eq!(names, ["five_hour_gemini", "seven_day_gemini", "seven_day_claude_gpt"]);
        assert_eq!(windows[0]["usedPercent"], json!(75.0));
        assert_eq!(windows[0]["windowMinutes"], json!(300));
        assert_eq!(windows[0]["resetsAt"], json!(((NOW + 3_600_000) / 1000) as f64));
        assert_eq!(windows[1]["usedPercent"], json!(0.0));
        assert!(windows[1]["resetsAt"].is_null(), "an untouched bucket's rolling reset is not shown");
        assert_eq!(windows[2]["usedPercent"].as_f64().map(f64::round), Some(40.0));
        let flat = summary_windows(&json!({"buckets":[{"bucketId":"gemini-a","window":"5h","remainingFraction":2.0}]}), NOW);
        assert_eq!(flat[0]["usedPercent"], json!(0.0), "a fraction above 1 is clamped");
    }

    /// Any network call fails the test: the probe never talks to Google itself.
    struct NoNetwork;
    impl HttpTransport for NoNetwork {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("the Antigravity probe must not call {}", request.url)
        }
    }
    struct NoSecrets;
    impl SecretCustody for NoSecrets {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("none".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("none".into()) }
    }

    /// 23 Nov 2026: a signed-in Antigravity (its sign-in file present) is
    /// never read directly: with the switch on nothing runs at all, and with
    /// it off and no `agy` the note says `agy_not_found`. No request leaves
    /// and nothing is filed either way.
    #[test]
    fn the_sign_in_is_never_read_and_the_switch_stops_the_cli_reading() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("user");
        let dir = home.join(".gemini").join("antigravity-cli");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("credentials.json"), json!({"client_id":"c","client_secret":"s","refresh_token":"r"}).to_string()).unwrap();
        let env = BTreeMap::from([
            ("USERPROFILE".to_owned(), home.to_string_lossy().into_owned()),
            ("PATH".to_owned(), temp.path().join("empty-bin").to_string_lossy().into_owned()),
            ("LOCALAPPDATA".to_owned(), temp.path().join("no-local").to_string_lossy().into_owned()),
        ]);
        let ctx = Context::new(temp.path().join("app"), env, NOW, Arc::new(NoNetwork), Arc::new(NoSecrets)).unwrap();
        assert!(!run(&ctx));
        assert!(read_snapshot(&ctx)["antigravity"]["rateLimitWindows"].is_null(), "nothing filed");
        let note: Value = serde_json::from_str(&std::fs::read_to_string(note_path(&ctx)).unwrap()).unwrap();
        let expected = if antigravity_limits_readable() { ("cli", "agy_not_found") } else { ("policy", ANTIGRAVITY_REFUSED) };
        assert_eq!((note["step"].as_str(), note["reason"].as_str()), (Some(expected.0), Some(expected.1)));
    }

    /// V16: `agy` was started with the app's whole environment, its session
    /// secret and saved keys included. It gets the person's own.
    #[cfg(unix)]
    #[test]
    fn the_quota_reading_hands_agy_nothing_the_app_holds_for_itself() {
        use crate::native_custody::secrets_store::PROVIDER_ENV_VARS;
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        std::fs::create_dir_all(&app).unwrap();
        let agy = temp.path().join(AGY);
        // Names only, never a value.
        std::fs::write(&agy, format!("#!/bin/sh\n/usr/bin/env | /usr/bin/sed 's/=.*//' > names\n/bin/cat <<'QUOTA'\n{CLI_QUOTA}\nQUOTA\n")).unwrap();
        std::fs::set_permissions(&agy, std::fs::Permissions::from_mode(0o755)).unwrap();
        let keys: Vec<&str> = PROVIDER_ENV_VARS.iter().map(|(_, name)| *name).collect();
        let own = ["CODEVALANCHE_SESSION_SECRET", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "AI_USAGE_DIGEST_SECRET"];
        let mut env: BTreeMap<String, String> = keys.iter().chain(&own).map(|name| ((*name).to_owned(), "synthetic".to_owned())).collect();
        env.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), json!({"v":1,"added":keys,"original":{}}).to_string());
        env.insert("PATH".into(), temp.path().to_string_lossy().into_owned());
        env.insert("MY_OWN_VARIABLE".into(), "mine".into());
        let ctx = Context::new(app.clone(), env, NOW, Arc::new(NoNetwork), Arc::new(NoSecrets)).unwrap();
        assert!(!cli_windows(&ctx).unwrap().is_empty(), "the reading still works");
        let names = std::fs::read_to_string(app.join("names")).unwrap();
        assert!(names.lines().any(|name| name == "MY_OWN_VARIABLE"), "the person's own stays");
        let leaked: Vec<&str> = names.lines().filter(|name| keys.contains(name) || own.contains(name) || name.starts_with("CODEVALANCHE_")).collect();
        assert!(leaked.is_empty(), "agy was handed {leaked:?}");
    }
}
