//! The plan limits the coordinator is told about.
//!
//! The coordinator started up to three helpers at once without knowing how
//! much of the owner's plan was left (9 Nov 2026: Codex's week at 84%). The
//! only protection came after: a run paused when its limit was reached.
//!
//! The app already holds what the usage page last read. When a limit of the
//! owner's default Claude or Codex sign-in is at or above
//! [`NOTICE_PERCENT`], a coordinator turn's message carries one short notice:
//! which limit, how much is used, when it resets, and to tell the owner
//! while starting agents on that plan; the notice alone never asks first. It informs; it never refuses or
//! blocks anything. It is sent again only when a limit crosses into another
//! ten-percent step, so an unchanged reading costs no tokens.

use serde_json::Value;

/// A limit at or above this much used is told to the coordinator.
pub const NOTICE_PERCENT: f64 = 80.0;
/// A reading older than this says nothing about now and is not passed on.
pub const FRESH_MS: i64 = 6 * 60 * 60_000;

fn plan_name(key: &str) -> Option<&'static str> {
    match key {
        "anthropic-cli" => Some("Claude"),
        "codex" => Some("Codex"),
        _ => None,
    }
}

fn limit_name(window: &Value) -> String {
    let name = window["windowName"].as_str().unwrap_or("");
    let minutes = window["windowMinutes"].as_i64();
    if let Some(model) = name.strip_prefix("seven_day_").filter(|m| !m.is_empty()) {
        return format!("weekly limit for {}", model.replace('_', " "));
    }
    match (name, minutes) {
        ("five_hour", _) | (_, Some(300)) => "5-hour limit".into(),
        ("seven_day", _) | (_, Some(10080)) => "weekly limit".into(),
        _ => "limit".into(),
    }
}

fn resets_in(ms: i64) -> String {
    let minutes = (ms + 59_999) / 60_000;
    let (days, hours) = (minutes / 1440, (minutes % 1440) / 60);
    match (days, hours) {
        (0, 0) => format!("resets in {} min", minutes.max(1)),
        (0, hours) => format!("resets in {hours} h"),
        (days, 0) => format!("resets in {days} d"),
        (days, hours) => format!("resets in {days} d {hours} h"),
    }
}

/// The notice for the stored usage `snapshot` (the usage store's rows by
/// provider) at `now_ms`: its signature (which limits, in ten-percent steps)
/// and its text. `None` when no fresh limit is at or above [`NOTICE_PERCENT`].
pub fn notice(snapshot: &Value, now_ms: i64) -> Option<(String, String)> {
    let mut lines = vec![];
    let mut signature = vec![];
    for (key, row) in snapshot.as_object()? {
        let Some(plan) = plan_name(key) else { continue };
        for window in row["rateLimitWindows"].as_array().into_iter().flatten() {
            let Some(used) = window["usedPercent"].as_f64().filter(|u| u.is_finite() && *u >= NOTICE_PERCENT) else { continue };
            let fresh = window["observedAt"].as_i64().is_some_and(|at| at <= now_ms && now_ms - at <= FRESH_MS);
            let resets_at_ms = window["resetsAt"].as_f64().map(|seconds| (seconds * 1000.0) as i64);
            if !fresh || resets_at_ms.is_some_and(|at| at <= now_ms) {
                continue;
            }
            let limit = limit_name(window);
            let used = used.min(100.0).floor() as i64;
            let reset = resets_at_ms.map(|at| format!(", {}", resets_in(at - now_ms))).unwrap_or_default();
            lines.push(format!("{plan}: {limit} {used}% used{reset}."));
            signature.push(format!("{key}:{}:{}", window["windowName"].as_str().unwrap_or(&limit), used / 10 * 10));
        }
    }
    if lines.is_empty() {
        return None;
    }
    let text = format!(
        "[Plan usage, from the app]\n{}\nWhen you start agents on a plan that is nearly used up, say so to the owner in one line in the same reply and name a model on another plan if missions_list_models lists one. Then go on as you would without this notice: it is information, never on its own a reason to ask, wait or refuse.\n[End of plan usage.]",
        lines.join("\n")
    );
    Some((signature.join("|"), text))
}

/// The notice for this turn of one coordinator conversation: only when it
/// differs from the one that conversation was last given. A reading back
/// under the line forgets it, so the next crossing is told again.
pub fn notice_for_turn(snapshot: &Value, now_ms: i64, sent: &mut Option<String>) -> Option<String> {
    match notice(snapshot, now_ms) {
        Some((signature, text)) if sent.as_deref() != Some(signature.as_str()) => {
            *sent = Some(signature);
            Some(text)
        }
        Some(_) => None,
        None => {
            *sent = None;
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_794_250_000_000;
    const HOUR: i64 = 60 * 60_000;

    /// The owner's own readings of 9 Nov 2026: Codex's week at 84%, Claude's at 52%.
    fn snapshot(codex: f64, claude: f64) -> Value {
        let reset = ((NOW + 46 * HOUR) / 1000) as f64;
        json!({
            "codex": {"rateLimitWindows": [{"windowName": "primary", "windowMinutes": 10080, "usedPercent": codex, "resetsAt": reset, "observedAt": NOW - 60_000}]},
            "anthropic-cli": {"rateLimitWindows": [
                {"windowName": "seven_day", "windowMinutes": 10080, "usedPercent": claude, "resetsAt": reset, "observedAt": NOW - 60_000},
                {"windowName": "seven_day_fable", "windowMinutes": 10080, "usedPercent": 2.0, "resetsAt": reset, "observedAt": NOW - 60_000}]},
            "codex@63f2": {"rateLimitWindows": [{"windowName": "primary", "windowMinutes": 10080, "usedPercent": 99.0, "observedAt": NOW}]},
        })
    }

    #[test]
    fn only_a_limit_nearly_used_up_is_told_with_its_reset() {
        let (signature, text) = notice(&snapshot(84.0, 52.0), NOW).expect("Codex's week is at 84%");
        assert_eq!(signature, "codex:primary:80");
        assert!(text.contains("Codex: weekly limit 84% used, resets in 1 d 22 h."), "{text}");
        assert!(!text.contains("Claude"), "52% is not told: {text}");
        assert!(!text.contains("99%"), "another account's row is not the default plan: {text}");
        assert!(text.contains("a reason to ask, wait or refuse") && text.contains("missions_list_models"));
        assert!(text.contains("never on its own a reason to ask") && !text.contains("still wants"), "a notice alone never makes the coordinator wait for a yes: {text}");
        assert_eq!(notice(&snapshot(79.9, 52.0), NOW), None);

        let fable = json!({"anthropic-cli": {"rateLimitWindows": [
            {"windowName": "seven_day_fable", "windowMinutes": 10080, "usedPercent": 95.5, "resetsAt": null, "observedAt": NOW},
            {"windowName": "five_hour", "windowMinutes": 300, "usedPercent": 100.0, "resetsAt": ((NOW + 40 * 60_000) / 1000) as f64, "observedAt": NOW}]}});
        let (signature, text) = notice(&fable, NOW).unwrap();
        assert!(text.contains("Claude: weekly limit for fable 95% used.") && text.contains("Claude: 5-hour limit 100% used, resets in 40 min."), "{text}");
        assert_eq!(signature, "anthropic-cli:seven_day_fable:90|anthropic-cli:five_hour:100");
    }

    #[test]
    fn a_stale_reading_or_a_limit_already_reset_says_nothing() {
        let mut old = snapshot(84.0, 52.0);
        old["codex"]["rateLimitWindows"][0]["observedAt"] = json!(NOW - FRESH_MS - 1);
        assert_eq!(notice(&old, NOW), None, "read more than six hours ago");
        let mut reset = snapshot(84.0, 52.0);
        reset["codex"]["rateLimitWindows"][0]["resetsAt"] = json!(((NOW - 1000) / 1000) as f64);
        assert_eq!(notice(&reset, NOW), None, "the window has reset since");
        assert_eq!(notice(&json!({}), NOW), None);
        assert_eq!(notice(&json!(null), NOW), None);
    }

    #[test]
    fn a_conversation_is_told_once_per_ten_percent_step() {
        let mut sent = None;
        assert!(notice_for_turn(&snapshot(84.0, 52.0), NOW, &mut sent).is_some());
        assert_eq!(notice_for_turn(&snapshot(84.0, 52.0), NOW, &mut sent), None, "unchanged: no tokens spent on it again");
        assert_eq!(notice_for_turn(&snapshot(88.0, 52.0), NOW, &mut sent), None, "the same step");
        let next = notice_for_turn(&snapshot(91.0, 52.0), NOW, &mut sent).expect("a new step");
        assert!(next.contains("91% used"));
        let both = notice_for_turn(&snapshot(91.0, 80.0), NOW, &mut sent).expect("another limit crossed the line");
        assert!(both.contains("Claude: weekly limit 80% used"));
        // The week reset: nothing to say, and the next crossing is told again.
        assert_eq!(notice_for_turn(&snapshot(3.0, 10.0), NOW, &mut sent), None);
        assert!(notice_for_turn(&snapshot(84.0, 10.0), NOW, &mut sent).is_some());
    }
}
