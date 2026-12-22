//! The subscription usage row a Claude turn reports, ported from the incumbent
//! `claudeCliStreamCollector.ts` (`writeCodevalancheDesktopProviderUsage`) and
//! `parseClaudeRateLimitWindows` in `claudeCliStreamUsageProjection.ts`.
//!
//! This library still reads and writes no store: it only builds the patches.
//! The run owner decides whose account they describe and files them.

/// Format name of the run-telemetry artifact that carries these usage rows.
/// Readers compare against this one value.
pub const RUN_TELEMETRY_FORMAT: &str = "codevalanche.claude_cli.run_telemetry.v1";

use serde_json::{json, Map, Value};

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|v| v.is_finite())
}
fn resets_at_seconds(row: &Value) -> Option<f64> {
    let value = row
        .get("resets_at")
        .or_else(|| row.get("resetsAt"))
        .or_else(|| row.get("resetAt"))?;
    if let Some(text) = value.as_str().filter(|s| !s.is_empty()) {
        return chrono::DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|at| (at.timestamp_millis() as f64 / 1000.0).round());
    }
    let numeric = finite(value).filter(|v| *v > 0.0)?;
    Some(if numeric > 1e12 {
        (numeric / 1000.0).round()
    } else {
        numeric.round()
    })
}
fn minutes_of(name: &str) -> Value {
    match name {
        "five_hour" => json!(300),
        "seven_day" => json!(10080),
        _ => Value::Null,
    }
}

/// `parseClaudeRateLimitWindows`: every rolling window the frame names, with
/// absent values left absent (never shown as 0%).
pub fn rate_limit_windows(info: &Value, now_ms: u64) -> Vec<Value> {
    let unified = info.get("unifiedWindows").filter(|v| v.is_object());
    let raw = unified
        .or_else(|| info.get("rate_limits"))
        .or_else(|| info.get("rateLimits"));
    let mut slots: Vec<(Option<String>, &Map<String, Value>)> = vec![];
    match raw {
        Some(Value::Array(rows)) => {
            slots.extend(rows.iter().filter_map(|row| row.as_object().map(|r| (None, r))))
        }
        Some(Value::Object(rows)) => slots.extend(
            rows.iter()
                .filter_map(|(key, row)| row.as_object().map(|r| (Some(key.clone()), r))),
        ),
        _ => {}
    }
    if slots.is_empty() && raw.is_none() {
        // APP-17: one flat window with its fraction used beside its type.
        let name = info["rateLimitType"].as_str().map(str::trim).filter(|s| !s.is_empty());
        let used = finite(&info["utilization"]).filter(|u| (0.0..=1.0).contains(u));
        if let (Some(name), Some(used)) = (name, used) {
            return vec![json!({
                "windowName": name,
                "windowMinutes": minutes_of(name),
                "resetsAt": resets_at_seconds(info),
                "usedPercent": used * 100.0,
                "observedAt": now_ms,
            })];
        }
        return vec![];
    }
    let mut windows = vec![];
    for (key, row) in slots {
        let row = Value::Object(row.clone());
        let name = ["limitName", "limit_name", "windowName", "window_name", "name"]
            .iter()
            .find_map(|field| row[*field].as_str().map(str::trim).filter(|s| !s.is_empty()))
            .map(str::to_owned)
            .or(key);
        let used = if unified.is_some() {
            finite(&row["utilization"])
                .filter(|u| (0.0..=1.0).contains(u))
                .map(|u| u * 100.0)
        } else {
            ["usedPercent", "used_percent", "utilization"]
                .iter()
                .find(|field| !row[**field].is_null())
                .and_then(|field| finite(&row[*field]))
        };
        let resets = resets_at_seconds(&row);
        if used.is_none() && resets.is_none() {
            continue;
        }
        let minutes = if unified.is_some() {
            name.as_deref().map(minutes_of).unwrap_or(Value::Null)
        } else {
            ["windowMinutes", "window_minutes"]
                .iter()
                .find_map(|field| finite(&row[*field]))
                .map(|v| json!(v))
                .unwrap_or(Value::Null)
        };
        windows.push(json!({
            "windowName": name,
            "windowMinutes": minutes,
            "resetsAt": resets,
            "usedPercent": used,
            "observedAt": now_ms,
        }));
    }
    windows
}

/// The row a `rate_limit_event` describes, observed now.
pub fn rate_limit_patch(rate: &Value, info: &Value, plan_tier: &Value, now_ms: u64) -> Value {
    let mut patch = json!({
        "fiveHourStatus": rate["status"],
        "fiveHourResetsAt": rate["resetsAt"],
        "rateLimitType": rate["rateLimitType"],
        "rateLimitObservedAt": now_ms,
        "planTier": plan_tier,
    });
    for key in ["isUsingOverage", "overageStatus", "overageResetsAt"] {
        patch[key] = rate.get(key).cloned().unwrap_or(Value::Null);
    }
    let windows = rate_limit_windows(info, now_ms);
    // None reported: the store keeps the previous credential-bound reading.
    if !windows.is_empty() {
        patch["rateLimitWindows"] = json!(windows);
    }
    patch
}

/// `normalizeClaudeRateLimit`: the typed fields of a `rate_limit_info`.
pub fn rate_of(info: &Value) -> Value {
    let mut rate = json!({});
    for key in ["status", "rateLimitType", "resetsAt", "isUsingOverage", "overageStatus", "overageResetsAt"] {
        if let Some(v) = info.get(key) {
            if (matches!(key, "status" | "rateLimitType" | "overageStatus") && v.is_string())
                || (key == "isUsingOverage" && v.is_boolean())
                || (matches!(key, "resetsAt" | "overageResetsAt") && v.is_number())
            {
                rate[key] = v.clone()
            }
        }
    }
    rate
}

/// The row of a `rate_limit_event` frame wherever it appears in the CLI's
/// stdout: before a run binds, between turns, while a process is parked.
///
/// Claude Code reports the limits ONCE per process (its first request) and
/// again only when their status changes, so in a process kept open across
/// turns most turns carry none: the one report must never be lost.
pub fn frame_row(frame: &Value, now_ms: u64) -> Option<Value> {
    if frame["type"] != "rate_limit_event" || !frame["rate_limit_info"].is_object() {
        return None;
    }
    let info = &frame["rate_limit_info"];
    Some(rate_limit_patch(&rate_of(info), info, &Value::Null, now_ms))
}

/// The tokens the turn's own `result` reported (never a local engine's).
pub fn turn_tokens_patch(reported: &Value, plan_tier: &Value) -> Value {
    json!({
        "lastTurnInputTokens": reported["inputTokens"],
        "lastTurnOutputTokens": reported["outputTokens"],
        "lastTurnCacheReadInputTokens": reported["cacheReadInputTokens"],
        "lastTurnCacheCreationInputTokens": reported["cacheCreationInputTokens"],
        "planTier": plan_tier,
    })
}

/// The row a turn's `result` files: its tokens, and again the limits its
/// latest `rate_limit_event` reported (stamped when they were observed), so a
/// turn never leaves the account with tokens and no limits.
pub fn turn_row(reported: &Value, plan_tier: &Value, last_rate: &Value) -> Value {
    let mut row = turn_tokens_patch(reported, plan_tier);
    if let (Some(row), Some(rate)) = (row.as_object_mut(), last_rate.as_object()) {
        for (key, value) in rate {
            row.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unified_windows_keep_their_percent() {
        let info = json!({"status":"allowed_warning","rateLimitType":"seven_day","unifiedWindows":{
            "five_hour":{"utilization":0.42,"resets_at":1794100000},
            "seven_day":{"utilization":0.86,"resetsAt":1794500000000u64}}});
        let windows = rate_limit_windows(&info, 1);
        assert_eq!(windows.len(), 2);
        let five = windows.iter().find(|w| w["windowName"] == "five_hour").unwrap();
        assert!((five["usedPercent"].as_f64().unwrap() - 42.0).abs() < 1e-9);
        assert_eq!(five["windowMinutes"], 300);
        let week = windows.iter().find(|w| w["windowName"] == "seven_day").unwrap();
        assert_eq!(week["resetsAt"], 1794500000.0);
    }
    #[test]
    fn a_flat_frame_names_one_window() {
        let info = json!({"status":"allowed","rateLimitType":"five_hour","utilization":0.1,"resetsAt":1794100000});
        let windows = rate_limit_windows(&info, 7);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["windowMinutes"], 300);
        assert_eq!(windows[0]["observedAt"], 7);
    }
    /// A real Claude Code 2.1.319 turn (`claude -p --output-format
    /// stream-json --verbose`, 9 Nov 2026): its rows must carry the limits.
    #[test]
    fn a_real_claude_turn_files_its_limits_with_its_tokens() {
        let mut collector = crate::Collector::new(json!({}));
        collector.ingest_stdout(include_str!("usage_rows_turn.jsonl"));
        let rows = collector.take_usage_rows();
        assert_eq!(rows.len(), 1, "{rows:?}");
        for row in &rows {
            assert_eq!(row["fiveHourStatus"], "allowed", "{row}");
            assert_eq!(row["rateLimitWindows"][0]["windowName"], "seven_day", "{row}");
            assert_eq!(row["rateLimitWindows"][0]["usedPercent"], 50.0, "{row}");
        }
        assert!(rows[0]["lastTurnOutputTokens"].as_f64().is_some_and(|tokens| tokens > 0.0));
    }
    /// The raw frame alone gives the row, so the actor files it even when no
    /// turn's collector sees it (the process reports its limits only once).
    #[test]
    fn a_raw_rate_limit_frame_gives_its_row() {
        let frame = include_str!("usage_rows_turn.jsonl")
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|frame| frame["type"] == "rate_limit_event")
            .unwrap();
        let row = frame_row(&frame, 9).unwrap();
        assert_eq!(row["fiveHourStatus"], "allowed");
        assert_eq!(row["rateLimitObservedAt"], 9);
        assert_eq!(row["rateLimitWindows"][0]["usedPercent"], 50.0);
        assert!(frame_row(&json!({"type":"result"}), 9).is_none());
    }
    #[test]
    fn no_percent_is_invented() {
        let info = json!({"status":"allowed","rateLimitType":"five_hour","resetsAt":1794100000});
        assert!(rate_limit_windows(&info, 1).is_empty());
        let patch = rate_limit_patch(&json!({"status":"allowed"}), &info, &Value::Null, 5);
        assert!(patch.get("rateLimitWindows").is_none());
        assert_eq!(patch["rateLimitObservedAt"], 5);
        assert_eq!(patch["fiveHourStatus"], "allowed");
    }
}
