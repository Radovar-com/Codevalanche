//! Closed, bounded telemetry input. The caller still logs the original object in wire order.
use serde_json::Value;

const MAX_DECISIONS: usize = 8;
const MAX_RETRY_MS: u64 = 86_400_000;
const SKIPPED: &str = "skipped";
const ATTEMPTED: &str = "attempted";
const OUTCOMES: &[&str] = &["ran", "disabled", "settings_unavailable", "inventory_unavailable"];
const RESULTS: &[&str] = &["updated", "staged", "busy", "failed"];
const REASONS: &[&str] = &[
    "manual_only", "route_unavailable", "not_qualified", "up_to_date", "already_applied",
    "backoff", "busy_wait", "in_use", "active_state_unknown", "disabled",
];

// Distinguish missing from explicit null without cloning arbitrary JSON into a DTO.
macro_rules! record {
    ($name:ident<$lt:lifetime> { $($member:ident : $ty:ty => $key:literal, $read:ident;)+ }) => {
        struct $name<$lt> { $($member: $ty,)+ }

        impl<$lt> $name<$lt> {
            fn read(value: &$lt Value) -> Option<Self> {
                if !super::only(value, &[$($key),+]) {
                    return None;
                }
                Some(Self { $($member: $read(value.get($key))?,)+ })
            }
        }
    };
}

record! { Report<'a> {
    outcome: &'a str => "outcome", text;
    decisions: Vec<Decision<'a>> => "decisions", rows;
} }

record! { Decision<'a> {
    cli_id: &'a str => "cliId", text;
    decision: &'a str => "decision", text;
    target: Option<&'a str> => "target", nullable;
    reason: Option<&'a str> => "reason", optional;
    detail: Option<&'a str> => "detail", optional;
    result: Option<&'a str> => "result", optional;
    code: Option<&'a str> => "code", optional;
    retry_in_ms: Option<u64> => "retryInMs", milliseconds;
} }

fn text(value: Option<&Value>) -> Option<&str> {
    value?.as_str()
}

fn nullable(value: Option<&Value>) -> Option<Option<&str>> {
    if value?.is_null() { Some(None) } else { text(value).map(Some) }
}

fn optional(value: Option<&Value>) -> Option<Option<&str>> {
    match value {
        None => Some(None),
        Some(value) => value.as_str().map(Some),
    }
}

fn milliseconds(value: Option<&Value>) -> Option<Option<u64>> {
    match value {
        None => Some(None),
        Some(value) => value.as_u64().map(Some),
    }
}

fn rows(value: Option<&Value>) -> Option<Vec<Decision<'_>>> {
    let list = value?.as_array()?;
    if list.len() > MAX_DECISIONS {
        return None;
    }
    list.iter().map(Decision::read).collect()
}

fn token(value: &str, max: usize, extra: &[u8]) -> bool {
    !value.is_empty() && value.len() <= max
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
}

fn code(value: &str) -> bool {
    value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value.len() <= 80
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

impl Decision<'_> {
    fn valid(&self) -> bool {
        let variant = match (self.decision, self.reason, self.result) {
            (SKIPPED, Some(reason), None) => REASONS.contains(&reason),
            (ATTEMPTED, None, Some(result)) => RESULTS.contains(&result),
            _ => false,
        };
        variant
            && self.cli_id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && token(self.cli_id, 32, b"-")
            && self.target.is_none_or(|s| {
                s.as_bytes().first().is_some_and(u8::is_ascii_digit) && token(s, 128, b".+_-")
            })
            && self.code.is_none_or(code)
            && self.detail.is_none_or(code)
            && self.retry_in_ms.is_none_or(|n| n <= MAX_RETRY_MS)
    }
}

pub(super) fn lines(value: &Value) -> Option<usize> {
    let report = Report::read(value)?;
    if !OUTCOMES.contains(&report.outcome) || !report.decisions.iter().all(Decision::valid) {
        return None;
    }
    Some(report.decisions.len().max(1))
}
