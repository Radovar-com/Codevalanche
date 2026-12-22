//! Claude's subscription limits asked of the official CLI itself, with no
//! prompt: Claude Code's stream-json `get_usage` control request (the one the
//! Agent SDK's `usage_EXPERIMENTAL...` call uses). It answers the
//! plan's five-hour and weekly utilization in well under a second and spends
//! no quota: no user message is ever written, so no model turn runs.
//!
//! Why it is needed (owner, 9 Nov 2026: "nu e sanatoasa verificarea"): a turn's `rate_limit_event` arrives once per CLI
//! process, and the native runtime keeps one process across a conversation,
//! so the page went stale after the first message. The Node runtime ended the
//! process after every message, which is why it used to work.
//!
//! Only the default account (the page's main Claude card) is read here.
//! Profiles keep their per-turn readings.
use super::*;
use crate::accounts::{process, profiles::Provider};
use codevalanche_platform::bounded_exchange::OwnedProcess;
use std::{
    io::{Read, Write},
    sync::{mpsc, Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};

/// A reading younger than this is shown as it is.
pub const FRESH_MS: i64 = 120_000;
/// After a failed or unavailable reading, wait this long before asking again.
const BACKOFF_MS: i64 = 300_000;
const TIMEOUT: Duration = Duration::from_secs(20);
/// How long the CLI may take to end by itself once its stdin closes.
const CLOSE_GRACE: Duration = Duration::from_secs(10);
const REQUEST: &str = r#"{"type":"control_request","request_id":"codevalanche-usage","request":{"subtype":"get_usage","skip_behaviors":true}}"#;

fn epoch_seconds(text: &str) -> Option<f64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|at| (at.timestamp_millis() as f64 / 1000.0).round())
}

/// The windows a `get_usage` answer names, in the store's shape. Percentages
/// are already 0-100. A window the plan does not have (`null`) is left out,
/// never shown as 0%.
pub fn usage_windows(response: &Value, now_ms: i64) -> Option<Vec<Value>> {
    if response["rate_limits_available"] != true {
        return None;
    }
    let limits = response["rate_limits"].as_object()?;
    let mut windows = vec![];
    for (name, minutes) in [("five_hour", 300), ("seven_day", 10080)] {
        let Some(window) = limits.get(name).filter(|w| w.is_object()) else {
            continue;
        };
        let Some(used) = window["utilization"].as_f64().filter(|u| u.is_finite() && *u >= 0.0) else {
            continue;
        };
        windows.push(json!({
            "windowName": name,
            "windowMinutes": minutes,
            "resetsAt": window["resets_at"].as_str().and_then(epoch_seconds),
            "usedPercent": used.min(100.0),
            "observedAt": now_ms,
        }));
    }
    // The plan's weekly cap on one model (`model_scoped`, e.g. Fable) runs out
    // on its own, before the all-models week does. It is a window of its own,
    // `seven_day_<model>`, as a turn's `rate_limit_event` names it.
    for scoped in limits.get("model_scoped").and_then(Value::as_array).into_iter().flatten() {
        let model: String = scoped["display_name"].as_str().unwrap_or("").trim().to_lowercase()
            .chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
        let Some(used) = scoped["utilization"].as_f64().filter(|u| u.is_finite() && *u >= 0.0) else {
            continue;
        };
        if model.trim_matches('_').is_empty() {
            continue;
        }
        windows.push(json!({
            "windowName": format!("seven_day_{model}"),
            "windowMinutes": 10080,
            "resetsAt": scoped["resets_at"].as_str().and_then(epoch_seconds),
            "usedPercent": used.min(100.0),
            "observedAt": now_ms,
        }));
    }
    Some(windows)
}

fn extra_usage(response: &Value, now_ms: i64) -> Value {
    let extra = &response["rate_limits"]["extra_usage"];
    let enabled = extra["is_enabled"].as_bool();
    let reported = |key| {
        extra[key].as_f64().filter(|value| value.is_finite() && *value >= 0.0)
            .map(|_| extra[key].clone()).unwrap_or(Value::Null)
    };
    let monthly_limit = reported("monthly_limit");
    let used_credits = reported("used_credits");
    let utilization = reported("utilization");
    if enabled.is_none() && monthly_limit.is_null() && used_credits.is_null() && utilization.is_null() {
        return Value::Null;
    }
    json!({"enabled":enabled,"monthlyLimit":monthly_limit,"usedCredits":used_credits,
        "utilization":utilization,"observedAt":now_ms})
}

/// The `response` of the `get_usage` reply in a stream-json stdout, if the
/// CLI answered it. Hook notices and other frames before it are skipped.
pub fn answer_in(stdout: &[u8]) -> Option<Result<Value, ()>> {
    for line in stdout.split(|b| *b == b'\n') {
        let Ok(frame): Result<Value, _> = crate::json_compat::from_slice(line) else {
            continue;
        };
        if frame["type"] != "control_response"
            || frame["response"]["request_id"] != "codevalanche-usage"
        {
            continue;
        }
        return Some(if frame["response"]["subtype"] == "success" {
            Ok(frame["response"]["response"].clone())
        } else {
            Err(())
        });
    }
    None
}

#[derive(Default)]
struct Entry {
    running: bool,
    retry_after: i64,
    done: u64,
}
/// One reading at a time per usage store; a failure waits [`BACKOFF_MS`].
#[derive(Default)]
struct State {
    entries: Mutex<BTreeMap<PathBuf, Entry>>,
    finished: Condvar,
}
#[derive(Clone)]
pub struct ClaudeProbe {
    state: Arc<State>,
}
impl Default for ClaudeProbe {
    fn default() -> Self {
        static STATE: OnceLock<Arc<State>> = OnceLock::new();
        Self {
            state: STATE.get_or_init(Default::default).clone(),
        }
    }
}
impl ClaudeProbe {
    /// Starts a reading when the stored one is older than [`FRESH_MS`], and
    /// waits for it at most `wait`. A reading still running when the wait
    /// ends files itself for the page's next refresh.
    pub fn refresh_within(&self, ctx: &Context, stored: &Value, wait: Option<Duration>) {
        let fresh = |stamp: &Value| stamp.as_i64().is_some_and(|at| at <= ctx.now_ms && ctx.now_ms.saturating_sub(at) < FRESH_MS);
        let fresh_windows = fresh(&stored["rateLimitObservedAt"])
            && stored["rateLimitWindows"].as_array().is_some_and(|w| !w.is_empty());
        if fresh_windows || fresh(&stored["extraUsage"]["observedAt"]) {
            return;
        }
        let key = store_path(ctx);
        let mut entries = self.state.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = entries.entry(key.clone()).or_default();
        if !entry.running && ctx.now_ms < entry.retry_after {
            return;
        }
        let generation = entry.done;
        if !entry.running {
            entry.running = true;
            let state = self.state.clone();
            let ctx = ctx.clone();
            let key = key.clone();
            std::thread::spawn(move || {
                let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&ctx)))
                    .unwrap_or(false);
                let mut entries = state.entries.lock().unwrap_or_else(|e| e.into_inner());
                let entry = entries.entry(key).or_default();
                entry.retry_after = if ok { 0 } else { ctx.now_ms + BACKOFF_MS };
                entry.running = false;
                entry.done += 1;
                state.finished.notify_all();
            });
        }
        let Some(wait) = wait else { return };
        let deadline = Instant::now() + wait;
        while entries.get(&key).is_some_and(|entry| entry.done == generation) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            entries = self
                .state
                .finished
                .wait_timeout(entries, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

/// One `get_usage` exchange with the default account's CLI, filed into the
/// `anthropic-cli` row bound to that account. True when a reading was filed.
fn run(ctx: &Context) -> bool {
    // Tests never start a Claude found on the machine running them.
    #[cfg(test)]
    if ctx.env("FN2_CLAUDE_USAGE_PROBE").is_none() {
        return false;
    }
    let Some(credential) = claude_account_fingerprint(ctx) else {
        return false;
    };
    let Some(executable) = process::owned_executable(ctx, Provider::Claude) else {
        return false;
    };
    let mut command = process::command(
        ctx,
        &executable.path,
        Provider::Claude,
        None,
        &[
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--strict-mcp-config",
            "--mcp-config",
            r#"{"mcpServers":{}}"#,
            "--settings",
            r#"{"disableAllHooks":true}"#,
        ],
    );
    command.env("ENABLE_CLAUDEAI_MCP_SERVERS", "false");
    let Some(stdout) = exchange(&mut command) else {
        return false;
    };
    drop(executable);
    let Some(Ok(response)) = answer_in(&stdout) else {
        return false;
    };
    let Some(windows) = usage_windows(&response, ctx.now_ms) else {
        return false;
    };
    let extra = extra_usage(&response, ctx.now_ms);
    if (windows.is_empty() && extra.is_null()) || claude_account_fingerprint(ctx).as_deref() != Some(credential.as_str())
    {
        return false;
    }
    let mut patch = json!({
        "extraUsage": extra,
        "credentialFingerprint": credential,
    });
    if !windows.is_empty() {
        patch["rateLimitWindows"] = json!(windows);
        patch["rateLimitObservedAt"] = json!(ctx.now_ms);
    }
    if let Some(plan) = response["subscription_type"].as_str().filter(|p| !p.is_empty()) {
        patch["planTier"] = json!(plan);
    }
    super::store::write_guarded(
        ctx,
        "anthropic-cli",
        &patch,
        WriteOptions {
            clear_provider_connection_id: true,
            ..Default::default()
        },
        &|| claude_account_fingerprint(ctx).as_deref() == Some(credential.as_str()),
    )
}

/// Writes the request, keeps stdin open until the reply (closing it first can
/// end the CLI before it answers), then lets the child end. Returns stdout.
///
/// The CLI may be renewing the person's login meanwhile: ended by force between
/// the server's new token and its save, it leaves a login that no longer works.
/// So it closes on its own, behind the reading, and is ended only past
/// [`CLOSE_GRACE`].
fn exchange(command: &mut std::process::Command) -> Option<Vec<u8>> {
    let mut process = OwnedProcess::spawn(command).ok()?;
    let mut stdin = process.take_stdin()?;
    let mut stdout = process.take_stdout()?;
    let mut stderr = process.take_stderr()?;
    let (sender, receiver) = mpsc::sync_channel::<Option<Vec<u8>>>(16);
    let reader = std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) | Err(_) => {
                    let _ = sender.send(None);
                    break;
                }
                Ok(count) => {
                    if sender.send(Some(buffer[..count].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let drain = std::thread::spawn(move || {
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
    });
    let mut out = Vec::new();
    let written = stdin
        .write_all(REQUEST.as_bytes())
        .and_then(|_| stdin.write_all(b"\n"))
        .and_then(|_| stdin.flush())
        .is_ok();
    let deadline = Instant::now() + TIMEOUT;
    let mut answered = false;
    while written && !answered {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        match receiver.recv_timeout(left) {
            Ok(Some(bytes)) => {
                if out.len() + bytes.len() > 4 * 1024 * 1024 {
                    break;
                }
                out.extend(bytes);
                answered = answer_in(&out).is_some();
            }
            _ => break,
        }
    }
    drop(stdin);
    std::thread::spawn(move || {
        let deadline = Instant::now() + CLOSE_GRACE;
        // Its output is still read, so a last line never blocks or breaks it.
        while matches!(
            receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())),
            Ok(Some(_))
        ) {}
        while Instant::now() < deadline && matches!(process.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(20));
        }
        process.terminate();
        drop(receiver);
        let _ = reader.join();
        let _ = drain.join();
    });
    answered.then_some(out)
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-usage-claude-probe.rs"
    ));
}
