use crate::{AdmittedContext, AutomationDomain, DomainError, Result};
use std::{
    sync::{Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// The host enters the scheduler's established agent.run gate on every beat.
/// A remembered HTTP identity is not used as a replacement for fresh admission.
pub trait SchedulerContextProvider: Send + Sync {
    fn admitted_context(&self) -> Result<AdmittedContext>;
}
impl<F> SchedulerContextProvider for F
where
    F: Fn() -> Result<AdmittedContext> + Send + Sync,
{
    fn admitted_context(&self) -> Result<AdmittedContext> {
        self()
    }
}
// A suspend can pause the monotonic timer. Check UTC on each normal poll
// as well, then re-arm both deadlines from completion instead of replaying
// elapsed beats. Monotonic time still drives polling if UTC steps back.
struct BeatDeadline {
    monotonic: Instant,
    utc_ms: i64,
}

impl BeatDeadline {
    fn after(now: Instant, utc_ms: i64, interval: Duration) -> Self {
        Self {
            monotonic: now + interval,
            utc_ms: utc_ms.saturating_add(
                i64::try_from(interval.as_nanos().div_ceil(1_000_000)).unwrap_or(i64::MAX),
            ),
        }
    }

    fn reached(&self, now: Instant, utc_ms: i64) -> bool {
        now >= self.monotonic || utc_ms >= self.utc_ms
    }
}

pub struct AutomationBeatService {
    stop: Arc<(Mutex<bool>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}
impl AutomationBeatService {
    pub fn start(
        domain: Arc<AutomationDomain>,
        context: Arc<dyn SchedulerContextProvider>,
        interval: Duration,
    ) -> Result<Self> {
        Self::start_with_poll_interval(domain, context, interval, Duration::from_secs(20))
    }
    pub fn start_with_poll_interval(
        domain: Arc<AutomationDomain>,
        context: Arc<dyn SchedulerContextProvider>,
        interval: Duration,
        poll_interval: Duration,
    ) -> Result<Self> {
        if interval.is_zero() || poll_interval.is_zero() || poll_interval > Duration::from_secs(20)
        {
            return Err(DomainError::new(400, "automation_beat_interval_invalid"));
        }
        let stop = Arc::new((Mutex::new(false), Condvar::new()));
        let signal = stop.clone();
        let worker = thread::Builder::new()
            .name("automation-beat".into())
            .spawn(move || {
                let mut next_beat = BeatDeadline::after(Instant::now(), 0, Duration::ZERO);
                loop {
                    let now = chrono::Utc::now().timestamp_millis();
                    let beat_due = next_beat.reached(Instant::now(), now);
                    let result = context.admitted_context().and_then(|identity| {
                        if beat_due {
                            domain.run_beat(&identity, now).map(|_| ())
                        } else {
                            domain.poll(&identity, now).map(|_| ())
                        }
                    });
                    if beat_due {
                        next_beat = BeatDeadline::after(
                            Instant::now(),
                            chrono::Utc::now().timestamp_millis(),
                            interval,
                        );
                    }
                    if let Err(error) = result {
                        domain.record_tick_error(&error, now);
                    }
                    let (lock, wake) = &*signal;
                    let stopped = match lock.lock() {
                        Ok(value) => value,
                        Err(_) => break,
                    };
                    if *stopped {
                        break;
                    }
                    let wait = next_beat
                        .monotonic
                        .saturating_duration_since(Instant::now())
                        .min(poll_interval);
                    match wake.wait_timeout_while(stopped, wait, |stopped| !*stopped) {
                        Ok((stopped, _)) if *stopped => break,
                        Err(_) => break,
                        _ => {}
                    }
                }
            })
            .map_err(|_| DomainError::new(503, "automation_beat_start_failed"))?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }
    pub fn stop(mut self) -> Result<()> {
        self.shutdown()
    }
    fn shutdown(&mut self) -> Result<()> {
        let (lock, wake) = &*self.stop;
        *lock
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))? = true;
        wake.notify_all();
        if let Some(worker) = self.worker.take() {
            worker
                .join()
                .map_err(|_| DomainError::new(500, "automation_beat_thread_failed"))?;
        }
        Ok(())
    }
}
impl Drop for AutomationBeatService {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wake_after_suspended_monotonic_clock_runs_one_beat_on_first_poll() {
        let start = Instant::now();
        let minute = Duration::from_secs(60);
        let mut deadline = BeatDeadline::after(start, 0, minute);
        let mut observed = vec![];
        // The machine slept through several slots. Only 20 seconds
        // of the monotonic timer have elapsed at the first wake-up.
        for (elapsed, utc_ms) in [(20, 600_000), (40, 620_000), (60, 640_000), (80, 660_000)] {
            let at = start + Duration::from_secs(elapsed);
            if deadline.reached(at, utc_ms) {
                observed.push(elapsed);
                deadline = BeatDeadline::after(at, utc_ms, minute);
            }
        }
        assert_eq!(observed, [20, 80]);
    }

    #[test]
    fn backward_wall_time_does_not_disable_monotonic_beats() {
        let start = Instant::now();
        let deadline = BeatDeadline::after(start, 5_000_000, Duration::from_secs(60));
        assert!(!deadline.reached(start + Duration::from_secs(59), 1_000_000));
        assert!(deadline.reached(start + Duration::from_secs(60), 1_001_000));
    }
}
