//! Reconnection policy, port of `cloudflare/companion/reconnect.mjs`
//! (opus/reconectare-17d @ 3473aee458).
//!
//! Retry: jittered exponential backoff from 1 s up to 5 min; the attempt count
//! resets only after a connection stayed up 30 s. Wake (resume from sleep,
//! network change): probe the existing connection; after >= 10 s of silence
//! also start a replacement 150 ms later and keep whichever answers first.

use super::{AbortSignal, BoxFuture, RelayChannel};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

pub const MIN_DELAY_MS: u64 = 1_000;
pub const MAX_DELAY_MS: u64 = 300_000;
pub const STABLE_RESET_MS: u64 = 30_000;
pub const LONG_SLEEP_MS: u64 = 10_000;
pub const REPLACEMENT_DELAY_MS: u64 = 150;
pub const PROBE_TIMEOUT_MS: u64 = 2_000;
pub const HEARTBEAT_IDLE_MS: u64 = 20_000;
pub const HEARTBEAT_TIMEOUT_MS: u64 = 10_000;

pub type Random = Arc<dyn Fn() -> f64 + Send + Sync>;
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

pub fn system_random() -> Random {
    Arc::new(|| {
        use rand::Rng;
        rand::thread_rng().gen::<f64>()
    })
}

pub fn system_clock() -> Clock {
    Arc::new(crate::audit::now_ms)
}

/// Delay before retry `attempt` (0-based): ceiling * (0.8..1.2), within [base, max].
pub fn reconnect_delay(attempt: u32, base_ms: u64, max_ms: u64, random: f64) -> u64 {
    let ceiling = max_ms.min(base_ms.saturating_mul(1u64 << attempt.min(30)));
    let jittered = (ceiling as f64 * (0.8 + 0.4 * random)).round() as u64;
    max_ms.min(base_ms.max(jittered))
}

pub struct ReconnectBackoff {
    attempt: u32,
    since: Option<u64>,
    base: u64,
    max: u64,
    stable: u64,
    random: Random,
    now: Clock,
}

impl ReconnectBackoff {
    pub fn new(base_ms: u64, max_ms: u64, stable_reset_ms: u64, random: Random, now: Clock) -> Self {
        Self { attempt: 0, since: None, base: base_ms, max: max_ms, stable: stable_reset_ms, random, now }
    }
    pub fn attempt(&self) -> u32 {
        self.attempt
    }
    /// A connection is up; its age decides, when it drops, whether retries start over.
    pub fn connected(&mut self) {
        self.since = Some((self.now)());
    }
    /// The connection dropped or an attempt failed: the delay before the next try.
    pub fn next_delay(&mut self) -> u64 {
        if let Some(since) = self.since {
            if (self.now)().saturating_sub(since) >= self.stable {
                self.attempt = 0;
            }
        }
        self.since = None;
        let delay = reconnect_delay(self.attempt, self.base, self.max, (self.random)());
        self.attempt += 1;
        delay
    }
}

pub enum RaceWinner {
    Existing,
    Replacement(Arc<dyn RelayChannel>),
}

/// Wake check: `probe` says whether the existing connection answered;
/// `replace(signal)` opens a new one. A replacement that loses (or arrives
/// after the existing one answered) is closed. Errors only when both fail.
pub async fn race_reconnect<F>(probe: BoxFuture<bool>, replace: F, idle_ms: u64, long_sleep_ms: u64, replacement_delay: Duration) -> Result<RaceWinner, String>
where
    F: FnOnce(AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>>,
{
    let mut replace = Some(replace);
    let signal = AbortSignal::new();
    let mut rx: Option<oneshot::Receiver<Result<Arc<dyn RelayChannel>, String>>> = None;
    let mut start = |rx: &mut Option<_>| {
        if let Some(replace) = replace.take() {
            let opening = replace(signal.clone());
            let (tx, receiver) = oneshot::channel();
            *rx = Some(receiver);
            tokio::spawn(async move {
                let result = opening.await;
                if let Err(Ok(late)) = tx.send(result) {
                    late.close();
                }
            });
        }
    };
    let mut probe = Some(probe);
    let mut probe_failed = false;
    let mut replace_failed: Option<String> = None;
    let delay = tokio::time::sleep(replacement_delay);
    tokio::pin!(delay);
    let mut delay_pending = idle_ms >= long_sleep_ms;
    loop {
        tokio::select! {
            ok = async { probe.as_mut().unwrap().await }, if probe.is_some() => {
                probe = None;
                if ok {
                    signal.abort();
                    return Ok(RaceWinner::Existing);
                }
                probe_failed = true;
                if rx.is_none() && replace_failed.is_none() {
                    delay_pending = false;
                    start(&mut rx);
                } else if let Some(e) = replace_failed.take() {
                    return Err(e);
                }
            }
            _ = &mut delay, if delay_pending && rx.is_none() => {
                delay_pending = false;
                start(&mut rx);
            }
            result = async { rx.as_mut().unwrap().await }, if rx.is_some() => {
                rx = None;
                match result {
                    Ok(Ok(channel)) => return Ok(RaceWinner::Replacement(channel)),
                    Ok(Err(e)) => {
                        if probe_failed {
                            return Err(e);
                        }
                        replace_failed = Some(e);
                    }
                    Err(_) => {
                        if probe_failed {
                            return Err("relay_reconnect_failed".into());
                        }
                        replace_failed = Some("relay_reconnect_failed".into());
                    }
                }
            }
            else => return Err("relay_reconnect_failed".into()),
        }
    }
}
