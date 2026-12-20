//! Short, read-only metadata operations. A caller creates one instance per
//! logical read, including its parallel children. Never wrap a mutation or a
//! live response in this adapter.
use crate::{Cancellation, HttpRequest, HttpResponse, HttpTransport, TransportError};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

pub struct FiniteReads {
    inner: Arc<dyn HttpTransport>,
    deadline: Instant,
    cancel: Cancellation,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    retried: bool,
    paused_until: Option<Instant>,
}

const BACKOFF: Duration = Duration::from_millis(200);

fn retry_delay(value: &str, now: SystemTime) -> Option<Duration> {
    let value = value.trim();
    if value.bytes().all(|b| b.is_ascii_digit()) {
        // An overflowing decimal is a very long delay, never an immediate retry.
        return value.parse().ok().map(Duration::from_secs);
    }
    let at = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    Some(SystemTime::from(at).duration_since(now).unwrap_or_default())
}

impl FiniteReads {
    pub fn new(inner: Arc<dyn HttpTransport>, duration: Duration, cancel: Cancellation) -> Self {
        Self {
            inner,
            deadline: Instant::now() + duration,
            cancel,
            state: Mutex::default(),
        }
    }

    pub(crate) fn skip_retry(&self) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).retried = true;
    }

    fn remaining(&self, deadline: Instant) -> Result<u64, TransportError> {
        if self.cancel.is_cancelled() {
            return Err(TransportError::Cancelled);
        }
        let millis = deadline
            .saturating_duration_since(Instant::now())
            .as_millis();
        if millis == 0 {
            return Err(TransportError::Timeout);
        }
        Ok(millis.min(u64::MAX as u128) as u64)
    }

    fn attempt(
        &self,
        request: &HttpRequest,
        deadline: Instant,
    ) -> Result<HttpResponse, TransportError> {
        let timeout_ms = self.remaining(deadline)?;
        if self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .paused_until
            .is_some_and(|until| until > Instant::now())
        {
            return Err(TransportError::Busy);
        }
        let response = self.inner.stream_cancellable(
            HttpRequest {
                method: "GET".into(),
                url: request.url.clone(),
                headers: request.headers.clone(),
                body: Vec::new(),
                timeout_ms,
                max_bytes: request.max_bytes,
                purpose: request.purpose,
            },
            self.cancel.clone(),
        )?;
        // These metadata readers use only the status on failure. In particular
        // a slow error body must not hide a Retry-After or occupy the budget.
        if !(200..300).contains(&response.status) {
            return Ok(HttpResponse {
                status: response.status,
                headers: response.headers,
                body: vec![],
            });
        }
        super::collect_response(response, request.max_bytes)
    }

    fn reserve_retry(
        &self,
        result: &Result<HttpResponse, TransportError>,
        deadline: Instant,
        first: bool,
    ) -> Option<Instant> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let mut until = now + BACKOFF;
        match result {
            Err(TransportError::Upstream) => {}
            Ok(response) if response.status >= 400 => {
                if let Some((_, value)) = response
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
                {
                    let pause = retry_delay(value, SystemTime::now())
                        .and_then(|delay| now.checked_add(delay))
                        .unwrap_or(self.deadline);
                    until = until.max(pause);
                    state.paused_until = Some(until.max(state.paused_until.unwrap_or(now)));
                } else if response.status == 429 {
                    state.paused_until = Some(self.deadline);
                    return None;
                }
                // A service may throttle on 403 or return a Retry-After with
                // another failure. Pause alternate reads without retrying it.
                if !matches!(response.status, 408 | 429 | 500 | 502 | 503 | 504) {
                    return None;
                }
            }
            _ => return None,
        }
        if !first || state.retried || until >= deadline {
            return None;
        }
        state.retried = true;
        Some(until)
    }
}

impl HttpTransport for FiniteReads {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        if request.method != "GET" || !request.body.is_empty() {
            return Err(TransportError::Upstream);
        }
        let now = Instant::now();
        let deadline = self.deadline.min(
            now.checked_add(Duration::from_millis(request.timeout_ms))
                .unwrap_or(self.deadline),
        );
        let result = self.attempt(&request, deadline);
        self.remaining(deadline)?;
        let Some(until) = self.reserve_retry(&result, deadline, true) else {
            return result;
        };
        while let Some(left) = until.checked_duration_since(Instant::now()) {
            self.remaining(deadline)?;
            std::thread::sleep(left.min(Duration::from_millis(25)));
        }
        let result = self.attempt(&request, deadline);
        self.remaining(deadline)?;
        self.reserve_retry(&result, deadline, false);
        result
    }
}
