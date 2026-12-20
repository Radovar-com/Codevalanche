//! The process's one `upload-heavy` rate-limit bucket per tenant and user
//! (`lib/security/rateLimit.ts`): every native route of that class consumes
//! from the same bucket, as Node's in-process map does for its routes.
//! Token bucket of `capacity` per minute, refilled continuously; idle
//! buckets are pruned after ten windows.
use std::{collections::HashMap, sync::Mutex};

pub const WINDOW_MS: f64 = 60_000.0;
const BUCKET_TTL_MS: f64 = WINDOW_MS * 10.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Outcome {
    pub allowed: bool,
    pub capacity: f64,
    pub remaining: f64,
    pub reset_at_ms: f64,
    pub retry_after_seconds: u64,
}

struct Bucket {
    tokens: f64,
    updated_at: f64,
    last_seen_at: f64,
}
struct Buckets {
    rows: HashMap<(String, Option<String>), Bucket>,
    last_pruned_at: f64,
}
static BUCKETS: Mutex<Option<Buckets>> = Mutex::new(None);

/// `Number.parseInt(value, 10)` when positive, else Node's default of 20.
pub fn capacity(configured: Option<&str>) -> f64 {
    configured
        .and_then(super::projects_owners::js_parse_int)
        .filter(|value| *value > 0)
        .unwrap_or(20) as f64
}

/// `consumeRateLimit` for the `upload-heavy` class.
pub fn consume(tenant_id: &str, user_id: &str, capacity: f64, now: f64) -> Outcome {
    let mut guard = BUCKETS.lock().unwrap_or_else(|p| p.into_inner());
    let buckets = guard.get_or_insert_with(|| Buckets { rows: HashMap::new(), last_pruned_at: 0.0 });
    if now - buckets.last_pruned_at >= WINDOW_MS {
        buckets.rows.retain(|_, bucket| now - bucket.last_seen_at <= BUCKET_TTL_MS);
        buckets.last_pruned_at = now;
    }
    let rate = capacity / WINDOW_MS;
    let key = (tenant_id.to_owned(), (!user_id.is_empty()).then(|| user_id.to_owned()));
    let bucket = buckets
        .rows
        .entry(key)
        .and_modify(|bucket| {
            let elapsed = (now - bucket.updated_at).max(0.0);
            bucket.tokens = capacity.min(bucket.tokens + elapsed * rate);
            bucket.updated_at = now.max(bucket.updated_at);
        })
        .or_insert(Bucket { tokens: capacity, updated_at: now, last_seen_at: now });
    bucket.last_seen_at = now;
    if bucket.tokens >= 1.0 {
        bucket.tokens -= 1.0;
        let reset_at_ms = if bucket.tokens >= capacity {
            now
        } else {
            now.max(bucket.updated_at) + ((capacity - bucket.tokens) / rate).ceil()
        };
        return Outcome { allowed: true, capacity, remaining: bucket.tokens.floor(), reset_at_ms, retry_after_seconds: 0 };
    }
    let wait = (bucket.updated_at - now).max(0.0) + ((1.0 - bucket.tokens) / rate).ceil();
    let retry_after_seconds = (wait / 1000.0).ceil().max(1.0) as u64;
    Outcome {
        allowed: false,
        capacity,
        remaining: 0.0,
        reset_at_ms: now + retry_after_seconds as f64 * 1000.0,
        retry_after_seconds,
    }
}

/// FN-4's `UploadAdmissionOwner` (chat attachments' `withRateLimit("upload-heavy")`):
/// `None` admits; a denial is `buildRateLimitExceededResponse`. Node also
/// records a `rate_limit.hit` audit event; the shell logs the refusal.
pub struct UploadHeavyAdmission {
    pub capacity: f64,
}
impl codevalanche_conversations::services::UploadAdmissionOwner for UploadHeavyAdmission {
    fn admit(
        &self,
        ctx: &codevalanche_conversations::Context,
    ) -> codevalanche_conversations::Result<Option<codevalanche_conversations::http::Response>> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        let outcome = consume(&ctx.projects.tenant_id, &ctx.projects.owner_id, self.capacity, now);
        if outcome.allowed {
            return Ok(None);
        }
        crate::logging::warn(
            "rate_limit_exceeded",
            Some(serde_json::json!({"rateLimitClass":"upload-heavy","retryAfterSeconds":outcome.retry_after_seconds})),
        );
        let mut response = codevalanche_conversations::http::Response::json(
            429,
            &serde_json::json!({
                "ok": false,
                "error": "rate_limit_exceeded",
                "errorInfo": {"code":"rate_limit_exceeded","area":"limits","messageKey":"errors.limits.exceeded","retryable":true},
                "rateLimit": {"class":"upload-heavy","limit":outcome.capacity as u64,"retryAfterSeconds":outcome.retry_after_seconds},
            }),
        )?;
        for (name, value) in [
            ("retry-after", outcome.retry_after_seconds.to_string()),
            ("x-ratelimit-limit", (outcome.capacity as u64).to_string()),
            ("x-ratelimit-remaining", (outcome.remaining as u64).to_string()),
            ("x-ratelimit-reset", ((outcome.reset_at_ms / 1000.0).ceil() as u64).to_string()),
        ] {
            response.headers.insert(name.into(), value);
        }
        Ok(Some(response))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bucket_drains_refills_and_names_its_wait() {
        let tenant = format!("t-{}", uuid::Uuid::new_v4());
        let now = 1_000_000.0;
        for left in (0..3).rev() {
            let outcome = consume(&tenant, "u", 3.0, now);
            assert!(outcome.allowed);
            assert_eq!(outcome.remaining, left as f64);
        }
        let denied = consume(&tenant, "u", 3.0, now);
        assert!(!denied.allowed);
        assert_eq!(denied.retry_after_seconds, 20);
        assert_eq!(denied.reset_at_ms, now + 20_000.0);
        assert!(consume(&tenant, "other", 3.0, now).allowed);
        assert!(consume(&tenant, "u", 3.0, now + 20_000.0).allowed);
        assert_eq!(capacity(Some(" 7x")), 7.0);
        assert_eq!(capacity(Some("0")), 20.0);
        assert_eq!(capacity(None), 20.0);
    }
}
