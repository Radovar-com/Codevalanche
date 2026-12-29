use serde_json::{json, Value};
fn container(value: &Value) -> Option<&Value> {
    let object = value.as_object()?;
    if let Some(direct) = object
        .get("rateLimits")
        .or_else(|| object.get("rate_limits"))
        .filter(|value| value.is_object())
    {
        return Some(direct);
    }
    object.values().find_map(container)
}
fn number(value: &Value, keys: &[&str]) -> Value {
    keys.iter()
        .find_map(|key| value.get(*key).filter(|value| value.is_number()))
        .cloned()
        .unwrap_or(Value::Null)
}

pub(super) fn read_codex_credits(update: &Value, now_ms: i64) -> Value {
    let Some(credits) = container(update).and_then(|limits| limits.get("credits")) else {
        return Value::Null;
    };
    let has_credits = credits.get("hasCredits").or_else(|| credits.get("has_credits"));
    let (Some(has_credits), Some(unlimited)) = (has_credits.and_then(Value::as_bool), credits["unlimited"].as_bool()) else {
        return Value::Null;
    };
    let balance = credits["balance"].as_str().filter(|balance| {
        !balance.is_empty() && balance.len() <= 32
            && balance.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')
            && balance.parse::<f64>().is_ok_and(|value| value.is_finite())
    });
    json!({"hasCredits":has_credits,"unlimited":unlimited,"balance":balance,"observedAt":now_ms})
}
fn json_number(value: f64) -> Value {
    if value.fract() == 0.0 && value >= i64::MIN as f64 && value < i64::MAX as f64 {
        json!(value as i64)
    } else {
        json!(value)
    }
}
pub fn read_codex_windows(update: &Value, now_ms: i64) -> Value {
    let Some(container) = container(update) else {
        return json!([]);
    };
    let mut windows = vec![];
    for slot in ["primary", "secondary"] {
        let entry = &container[slot];
        if !entry.is_object() {
            continue;
        }
        let name = [
            "limitName",
            "limit_name",
            "windowName",
            "window_name",
            "name",
        ]
        .iter()
        .find_map(|key| {
            entry[*key]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or(slot);
        let absolute = number(entry, &["resetsAt", "resets_at", "resetAt", "reset_at"]);
        let reset = if let Some(value) = absolute.as_f64() {
            if value > 10_000_000_000.0 {
                json!((value / 1000.0).floor() as i64)
            } else {
                absolute
            }
        } else if let Some(relative) = number(
            entry,
            &["resetsInSeconds", "resets_in_seconds", "resetInSeconds"],
        )
        .as_f64()
        {
            json_number((now_ms.div_euclid(1000) as f64) + relative)
        } else {
            Value::Null
        };
        windows.push(json!({"windowName":name,"windowMinutes":number(entry,&["windowMinutes","window_minutes","windowDurationMins","window_duration_mins"]),"resetsAt":reset,"usedPercent":number(entry,&["usedPercent","used_percent"]),"observedAt":now_ms}));
    }
    json!(windows)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A whole `account/rateLimits/updated` of the pinned Codex: every field of
    /// its schema (tests/_fixtures/codex-wire-0.179.0) is present.
    #[test]
    fn credits_and_spend_figures_never_become_quota_windows() {
        let update = json!({"rateLimits": {
            "credits": {"balance": "1", "hasCredits": true, "unlimited": false},
            "individualLimit": {"limit": "1", "remainingPercent": 1, "resetsAt": 1, "unit": "credits", "used": "1"},
            "limitId": "codex", "limitName": "fixture", "normalModelSlug": "fixture", "planType": "plus",
            "primary": {"resetsAt": 1, "usedPercent": 42, "windowDurationMins": 300},
            "rateLimitReachedType": "rate_limit_reached",
            "secondary": {"resetsAt": 1, "usedPercent": 12, "windowDurationMins": 10080},
            "spendControlReached": true
        }});
        let window = |name: &str, minutes: u64, used: u64| json!({"windowName": name, "windowMinutes": minutes, "resetsAt": 1, "usedPercent": used, "observedAt": 7});
        assert_eq!(read_codex_windows(&update, 7), json!([window("primary", 300, 42), window("secondary", 10080, 12)]));
    }
}
