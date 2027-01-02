//! The retry policy every `createProvider` row of the text route runs under
//! (`retryPolicy.ts`): a failure is classified (by its own structured class,
//! else by what its message says), the class decides how many more attempts
//! and how long to wait, and a call that already published output, an
//! explicitly non-retryable error, an abort or a subscription quota is never
//! replayed. Waits stop at once when the caller cancels.
use super::{RouteError, TextError};
use crate::Cancellation;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FailureClass {
    Aborted,
    SubscriptionQuota,
    RateLimit,
    SchemaValidation,
    NetworkTimeout,
    Provider5xx,
    Auth,
    CostCap,
    Unknown,
}
impl FailureClass {
    fn named(name: &str) -> Option<Self> {
        Some(match name {
            "rate_limit" => Self::RateLimit,
            "subscription_quota" => Self::SubscriptionQuota,
            "schema_validation" => Self::SchemaValidation,
            "network_timeout" => Self::NetworkTimeout,
            "provider_5xx" => Self::Provider5xx,
            "auth" => Self::Auth,
            "cost_cap" => Self::CostCap,
            "aborted" => Self::Aborted,
            "unknown" => Self::Unknown,
            _ => return None,
        })
    }
    #[cfg(test)]
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Aborted => "aborted",
            Self::SubscriptionQuota => "subscription_quota",
            Self::RateLimit => "rate_limit",
            Self::SchemaValidation => "schema_validation",
            Self::NetworkTimeout => "network_timeout",
            Self::Provider5xx => "provider_5xx",
            Self::Auth => "auth",
            Self::CostCap => "cost_cap",
            Self::Unknown => "unknown",
        }
    }
}

/// How an error looks to the classifier: what `classifyProviderFailure` reads of it.
pub(super) struct Shape<'a> {
    pub aborted: bool,
    pub quota: bool,
    pub failure_class: Option<&'a str>,
    pub syntax: bool,
    pub message: &'a str,
}

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
/// `\b<digits>\b` for the exact text.
fn bounded(text: &str, needle: &str) -> bool {
    text.match_indices(needle).any(|(at, _)| {
        !text[..at].chars().next_back().is_some_and(word) && !text[at + needle.len()..].chars().next().is_some_and(word)
    })
}
/// `\b5\d\d\b`.
fn five_hundreds(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    (0..chars.len()).any(|at| {
        chars[at] == '5'
            && chars.get(at + 1).is_some_and(char::is_ascii_digit)
            && chars.get(at + 2).is_some_and(char::is_ascii_digit)
            && !(at > 0 && word(chars[at - 1]))
            && !chars.get(at + 3).copied().is_some_and(word)
    })
}
/// `(?:^|[^a-z0-9])WORD(?:[^a-z0-9]|$)` over lower-case text.
fn set_apart(text: &str, found: &str) -> bool {
    let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    text.match_indices(found).any(|(at, _)| !text[..at].chars().next_back().is_some_and(plain) && !text[at + found.len()..].chars().next().is_some_and(plain))
}

fn from_message(message: &str) -> FailureClass {
    let text = message.to_lowercase();
    let any = |words: &[&str]| words.iter().any(|word| text.contains(word));
    if bounded(&text, "401") || ["auth", "authentication", "unauthenticated", "authorization", "oauth", "oauth2"].iter().any(|word| set_apart(&text, word)) || any(&["api key", "unauthorized"]) {
        FailureClass::Auth
    } else if any(&["cost cap", "budget exceeded", "quota exceeded"]) {
        FailureClass::CostCap
    } else if bounded(&text, "429") || text.contains("rate limit") {
        FailureClass::RateLimit
    } else if any(&["schema", "invalid value at", "invalid json", "did not match", "unexpected token", "not valid json", "json parse", "json.parse", "failed to parse json", "parse json"]) {
        FailureClass::SchemaValidation
    } else if any(&["timeout", "timed out", "network"]) {
        FailureClass::NetworkTimeout
    } else if five_hundreds(&text) || text.contains("server error") {
        FailureClass::Provider5xx
    } else {
        FailureClass::Unknown
    }
}

/// `classifyProviderFailure`.
pub(super) fn classify(shape: &Shape<'_>) -> FailureClass {
    if shape.aborted {
        return FailureClass::Aborted;
    }
    if shape.quota {
        return FailureClass::SubscriptionQuota;
    }
    if let Some(class) = shape.failure_class.and_then(FailureClass::named) {
        return class;
    }
    if shape.syntax {
        return FailureClass::SchemaValidation;
    }
    from_message(shape.message)
}

/// `resolveRetryDecision`: whether to retry, how many times at most, the unit delay.
pub(super) fn decision(class: FailureClass) -> (bool, u32, u64) {
    match class {
        FailureClass::Aborted | FailureClass::SubscriptionQuota | FailureClass::Auth | FailureClass::CostCap | FailureClass::Unknown => (false, 0, 0),
        FailureClass::RateLimit => (true, 3, 250),
        FailureClass::SchemaValidation | FailureClass::NetworkTimeout | FailureClass::Provider5xx => (true, 1, 100),
    }
}

impl RouteError {
    pub(super) fn failure_class(&self) -> FailureClass {
        let message = self.message();
        classify(&Shape {
            aborted: matches!(self, Self::Text(TextError::Aborted)),
            quota: matches!(self, Self::Quota(_)),
            failure_class: match self {
                Self::Provider(failure) => Some(failure.failure_class),
                _ => None,
            },
            syntax: false,
            message: &message,
        })
    }
    /// `isProviderRetryExplicitlyDisabled`: the provider said `retryable: false`.
    fn retry_disabled(&self) -> bool {
        matches!(self, Self::Provider(failure) if !failure.retryable)
    }
}

/// Waits `delay`, stopping early when the caller cancels (then `true`).
pub(super) fn wait(delay: Duration, cancel: &Cancellation) -> bool {
    let end = std::time::Instant::now() + delay;
    loop {
        if cancel.is_cancelled() {
            return true;
        }
        let left = end.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return false;
        }
        std::thread::sleep(left.min(Duration::from_millis(10)));
    }
}

/// `invokeWithRetry`: `operation` runs once per attempt; `can_retry` says
/// whether the call may be replayed (no output has been published yet).
pub(super) fn with_retry<T>(
    cancel: &Cancellation,
    can_retry: &dyn Fn() -> bool,
    sleep: &dyn Fn(Duration, &Cancellation) -> bool,
    mut operation: impl FnMut() -> Result<T, RouteError>,
) -> Result<T, RouteError> {
    let aborted = || RouteError::Text(TextError::Aborted);
    let mut attempt = 0u32;
    loop {
        let outcome = if cancel.is_cancelled() {
            Err(aborted())
        } else {
            match operation() {
                Ok(value) if cancel.is_cancelled() => {
                    drop(value);
                    Err(aborted())
                }
                other => other,
            }
        };
        let error = match outcome {
            Ok(value) => return Ok(value),
            Err(error) => error,
        };
        let (retry, max, unit) = decision(error.failure_class());
        if error.retry_disabled() || !retry || attempt >= max || !can_retry() {
            return Err(error);
        }
        attempt += 1;
        if cancel.is_cancelled() || sleep(Duration::from_millis(unit * u64::from(attempt)), cancel) {
            return Err(aborted());
        }
    }
}

#[cfg(test)]
#[path = "../../../../../../tests/adapters/retry-policy.rs"]
mod replay;
