//! The account recheck job of [`super::SupabaseCustody`] and the thread it runs on,
//! and telling a session that ended from a provider that did not answer.
use super::*;

#[cfg(test)]
thread_local! {
    /// Tests: the next recheck thread started from this thread is refused, as
    /// `std::thread::Builder::spawn` refuses one (the job is dropped unrun).
    pub static REFUSE_RECHECK_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn spawn_recheck_thread(job: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
    #[cfg(test)]
    if REFUSE_RECHECK_THREAD.with(|refuse| refuse.replace(false)) {
        drop(job);
        return Err(std::io::Error::other("recheck thread refused (test)"));
    }
    std::thread::Builder::new().name("fn7-account-recheck".into()).spawn(job).map(drop)
}

pub fn thread_spawner() -> Spawner {
    Arc::new(|job| {
        if spawn_recheck_thread(job).is_err() {
            crate::logging::warn("fn7_account_recheck_unscheduled", None);
        }
    })
}

/// The one recheck a [`Flight`] waits for. However it ends (run, or dropped
/// unrun because its thread was refused, or unwound by a panic), the flight
/// is settled: callers waiting on it wake, and the entry is free for the next
/// recheck.
pub(super) struct Recheck {
    pub(super) reason: traffic::Reason,
    pub(super) custody: Arc<SupabaseCustody>,
    pub(super) key: String,
    pub(super) subject: String,
    pub(super) token: String,
    pub(super) generation: u64,
    pub(super) flight: Arc<Flight>,
    pub(super) settled: bool,
}

impl Recheck {
    pub(super) fn run(mut self) {
        let mut retry = None;
        let outcome = traffic::during(self.reason, || self.custody.check_access(&self.token, &self.subject, &mut retry));
        self.settled = true;
        self.custody.settle_recheck(&self.key, self.generation, outcome, retry, &self.flight);
    }
}

impl Drop for Recheck {
    fn drop(&mut self) {
        if !self.settled {
            // As an unreachable account service: no strike, no sign-out.
            self.custody.settle_recheck(&self.key, self.generation, Err(codes::STATUS_UNAVAILABLE), None, &self.flight);
        }
    }
}

/// Test seam: how many hold the recheck in flight for `reference` (the entry,
/// the recheck job and each caller waiting on it); 0 without one.
#[cfg(test)]
impl super::SupabaseCustody {
    pub(crate) fn recheck_holders(&self, reference: &str) -> usize {
        self.lock().entries.get(reference).and_then(|entry| entry.checking.as_ref()).map_or(0, std::sync::Arc::strong_count)
    }
}

const PROVIDER_USER_PATH: &str = "/auth/v1/user";
/// The account function's 401 when its own question to the provider failed: it
/// says so both for a session that ended and for a provider that did not answer.
const UNSETTLED_REFUSAL: &str = "Invalid authentication";

fn unsettled_refusal(response: &ServiceResponse) -> bool {
    response.status == 401
        && serde_json::from_slice::<Value>(&response.body).is_ok_and(|body| body["error"] == UNSETTLED_REFUSAL)
}

impl SupabaseCustody {
    /// Whether the account function's answer ends this session.
    pub(super) fn session_ended(&self, response: &ServiceResponse, token: &str, target: &Target) -> bool {
        matches!(response.status, 401 | 403)
            && (!unsettled_refusal(response) || self.provider_ended_session(token, target))
    }

    /// Asks the provider itself about the session the account function could not
    /// settle. Only its own refusal ends the session: a short outage behind the
    /// function used to sign people out and clear their saved sign-in.
    fn provider_ended_session(&self, token: &str, target: &Target) -> bool {
        let Ok(url) = target.url.join(PROVIDER_USER_PATH) else { return false };
        let answer = self.traffic.send(traffic::Reason::Provider, self.service.as_ref(), &ServiceRequest {
            method: "GET",
            url: url.as_str(),
            bearer: token,
            apikey: &target.apikey,
            content_type: None,
            body: &[],
            timeout_ms: SERVICE_TIMEOUT_MS,
            max_response_bytes: MAX_SERVICE_RESPONSE_BYTES,
        });
        answer.is_ok_and(|answer| {
            matches!(answer.status, 401 | 403 | 404) && serde_json::from_slice::<Map<String, Value>>(&answer.body).is_ok()
        })
    }
}
