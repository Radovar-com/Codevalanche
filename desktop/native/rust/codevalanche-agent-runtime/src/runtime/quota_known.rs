//! A Codex account already known to be out of quota is not started: the turn
//! waits on the same signed checkpoint as after Codex's own refusal. Ported
//! from the incumbent `readCodevalancheDesktopCodexQuotaPreflight`: only a
//! window that has not reset yet may hold a turn, and absent, malformed or
//! undated evidence always lets it start.
use super::quota_cli::{codex_quota_failure, codex_quota_window};
use super::*;
use crate::ports::{BoundUsage, ModelFacts};

/// The exhausted windows of `row` that are still running, in the stored shape.
fn standing_windows(row: &Value, now_ms: i64) -> Value {
    let running = |resets: &Value| resets.as_f64().is_some_and(|at| at * 1000.0 > now_ms as f64);
    let windows = row["rateLimitWindows"].as_array().map(Vec::as_slice).unwrap_or_default();
    let used = |window: &Value| window["usedPercent"].as_f64();
    let mut standing: Vec<Value> = windows
        .iter()
        .filter(|window| used(window).is_some_and(|used| used >= 100.0) && running(&window["resetsAt"]))
        .cloned()
        .collect();
    // A reading taken after the refusal, with room in every window, retires it.
    let refused_at = row["limitStatusObservedAt"].as_f64().or_else(|| row["rateLimitObservedAt"].as_f64());
    let newest = windows.iter().filter_map(|window| window["observedAt"].as_f64()).fold(f64::NEG_INFINITY, f64::max);
    let superseded = !windows.is_empty()
        && windows.iter().all(|window| used(window).is_some_and(|used| used < 100.0))
        && refused_at.is_some_and(|at| newest > at);
    if standing.is_empty() && row["fiveHourStatus"] == "rejected" && running(&row["fiveHourResetsAt"]) && !superseded {
        standing.push(json!({"usedPercent":100,"resetsAt":row["fiveHourResetsAt"],"windowName":row["rateLimitType"]}));
    }
    Value::Array(standing)
}

/// The pause for a turn whose account cannot answer it, or None to start it.
pub(super) fn codex_known_exhausted(id: &str, facts: &ModelFacts, input: &Value, now: &str) -> Option<Value> {
    let BoundUsage::Observed(row) = &facts.bound_usage else { return None };
    // Paid credits still serve an account whose windows are used up.
    let credits = &row["rateLimitCredits"];
    if facts.choice.driver_id != "codex" || row["isUsingOverage"] == true
        || credits["hasCredits"] == true || credits["unlimited"] == true
    {
        return None;
    }
    let now_ms = chrono::DateTime::parse_from_rfc3339(now).ok()?.timestamp_millis();
    let windows = standing_windows(row, now_ms);
    let window = codex_quota_window(&windows)?;
    let mut pause = codex_quota_failure(facts, input, Some(window), false, false, Value::Null, now)?;
    super::quota_flow::bind_quota_account(id, facts, &mut pause.provider_request);
    Some(json!({"quota":pause.details,"providerRequest":pause.provider_request}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::ModelChoice;

    const NOW: &str = "2026-10-29T13:00:00.000Z";
    const AHEAD: i64 = 1_793_280_000;
    const PASSED: i64 = 1_793_270_000;

    fn pause(driver: &str, row: Value) -> Option<Value> {
        let facts = ModelFacts {
            choice: ModelChoice {
                connection_id: "cvconn_default".into(), driver_id: driver.into(),
                model_id: "gpt-fixture".into(), harness_id: "codex".into(),
            },
            account: Value::Null, bound_usage: BoundUsage::Observed(row), model: Value::Null,
            connection: Value::Null, credential_generation: "g".into(),
        };
        codex_known_exhausted("run", &facts, &json!({"prompt":"Fix"}), NOW)
    }
    fn window(used: i64, resets: Value, observed: i64) -> Value {
        json!({"windowName":"primary","windowMinutes":300,"resetsAt":resets,"usedPercent":used,"observedAt":observed})
    }

    #[test]
    fn a_window_that_is_used_up_and_still_running_holds_the_turn_until_the_last_reset() {
        let row = json!({"rateLimitWindows":[
            window(100, json!(AHEAD), 1),
            {"windowName":"secondary","windowMinutes":10_080,"resetsAt":AHEAD + 600,"usedPercent":100,"observedAt":1},
        ]});
        let quota = pause("codex", row).expect("nothing passes before both windows reset")["quota"].clone();
        assert_eq!(quota["resetAt"], "2026-10-29T13:30:00.000Z");
        assert_eq!(quota["rateLimitType"], "weekly");
        assert_eq!((&quota["promptAccepted"], &quota["continuity"]), (&json!(false), &Value::Null));
        let refused = json!({"fiveHourStatus":"rejected","fiveHourResetsAt":AHEAD,"rateLimitWindows":[]});
        assert!(pause("codex", refused).is_some());
    }

    #[test]
    fn a_reading_that_no_longer_says_so_lets_the_turn_start() {
        for (why, row) in [
            ("nothing known", json!({})),
            ("malformed", json!({"rateLimitWindows":"full"})),
            ("room left", json!({"rateLimitWindows":[window(99, json!(AHEAD), 1)]})),
            ("already reset", json!({"rateLimitWindows":[window(100, json!(PASSED), 1)]})),
            ("no reset time", json!({"rateLimitWindows":[window(100, Value::Null, 1)]})),
            ("old refusal", json!({"fiveHourStatus":"rejected","fiveHourResetsAt":PASSED})),
            ("newer reading", json!({"fiveHourStatus":"rejected","fiveHourResetsAt":AHEAD,"limitStatusObservedAt":1,
                "rateLimitWindows":[window(3, json!(AHEAD), 2)]})),
            ("credits", json!({"rateLimitWindows":[window(100, json!(AHEAD), 1)],"rateLimitCredits":{"hasCredits":true,"unlimited":false}})),
        ] {
            assert!(pause("codex", row).is_none(), "{why}");
        }
        assert!(pause("openai", json!({"rateLimitWindows":[window(100, json!(AHEAD), 1)]})).is_none(), "an API key has no such window");
    }
}
