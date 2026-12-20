//! Ports of tests/adapters/companion-reconnect.test.mjs (policy + wake race)
//! and desktop/bridge/__tests__/outbound-relay-reconnect.test.mjs (runtime
//! backoff, wake, sleep detection, eviction race), opus/reconectare-17d @
//! 3473aee458. Node fakes time; here the policy is tested with injected
//! random/clock and the runtime with a 10 ms base and an injected wall clock.

use codevalanche_phone_bridge::relay::reconnect::*;
use codevalanche_phone_bridge::relay::runtime::*;
use codevalanche_phone_bridge::relay::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

async fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    // Deadline in wall time, generous for loaded machines.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        if predicate() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("did not reach: {what}");
}

fn fixed(r: f64) -> Random {
    Arc::new(move || r)
}

// ---------- policy (companion-reconnect.test.mjs) ----------

#[test]
fn jittered_backoff_starts_at_1_s_doubles_and_never_exceeds_5_min() {
    assert_eq!(MIN_DELAY_MS, 1000);
    assert_eq!(MAX_DELAY_MS, 300_000);
    for r in [0.0, 0.5, 1.0] {
        let d = reconnect_delay(0, MIN_DELAY_MS, MAX_DELAY_MS, r);
        assert!((1000..=1200).contains(&d), "{d}");
    }
    assert_eq!(reconnect_delay(3, MIN_DELAY_MS, MAX_DELAY_MS, 0.5), 8000);
    assert_eq!(reconnect_delay(40, MIN_DELAY_MS, MAX_DELAY_MS, 1.0), 300_000);
    assert_eq!(reconnect_delay(40, MIN_DELAY_MS, MAX_DELAY_MS, 0.0), 240_000);
    let spread: std::collections::HashSet<u64> = (0..20).map(|i| reconnect_delay(4, MIN_DELAY_MS, MAX_DELAY_MS, i as f64 / 19.0)).collect();
    assert!(spread.len() > 10, "delays are jittered");
}

#[test]
fn backoff_resets_only_after_30_s_of_stable_connection() {
    let now = Arc::new(AtomicU64::new(0));
    let clock = now.clone();
    let mut b = ReconnectBackoff::new(MIN_DELAY_MS, MAX_DELAY_MS, STABLE_RESET_MS, fixed(0.5), Arc::new(move || clock.load(Ordering::SeqCst)));
    assert_eq!([b.next_delay(), b.next_delay(), b.next_delay()], [1000, 2000, 4000]);
    b.connected();
    now.fetch_add(29_999, Ordering::SeqCst);
    assert_eq!(b.next_delay(), 8000, "a connection shorter than 30 s does not reset");
    b.connected();
    now.fetch_add(30_000, Ordering::SeqCst);
    assert_eq!(b.next_delay(), 1000, "30 s stable resets to 1 s");
}

/// The runtime's retry sequence, exactly as the Node runtime test expects it.
#[test]
fn retry_delays_are_jittered_1_s_to_5_min_and_reset_only_after_30_s_stable() {
    let now = Arc::new(AtomicU64::new(0));
    let clock = now.clone();
    let mut b = ReconnectBackoff::new(MIN_DELAY_MS, MAX_DELAY_MS, STABLE_RESET_MS, fixed(0.5), Arc::new(move || clock.load(Ordering::SeqCst)));
    let gaps: Vec<u64> = (0..10).map(|_| b.next_delay()).collect();
    assert_eq!(gaps, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000]);
    b.connected();
    now.fetch_add(29_000, Ordering::SeqCst);
    assert_eq!(b.next_delay(), 300_000, "still backing off after a flapping connection");
    b.connected();
    now.fetch_add(30_000, Ordering::SeqCst);
    assert_eq!(b.next_delay(), 1000, "30 s stable resets to 1 s");
}

// ---------- fake channels ----------

struct Chan {
    callbacks: Option<RelayCallbacks>,
    closed: AtomicBool,
    sent: Mutex<Vec<Value>>,
    last: AtomicU64,
    /// 0 = answers, 1 = never answers, 2 = answers false
    probe_mode: AtomicUsize,
    probes: AtomicUsize,
    answer: Mutex<Option<tokio::sync::oneshot::Sender<bool>>>,
    manual: AtomicBool,
}

impl Chan {
    fn new(callbacks: Option<RelayCallbacks>, last: u64) -> Arc<Self> {
        Arc::new(Chan {
            callbacks,
            closed: AtomicBool::new(false),
            sent: Mutex::new(vec![]),
            last: AtomicU64::new(last),
            probe_mode: AtomicUsize::new(0),
            probes: AtomicUsize::new(0),
            answer: Mutex::new(None),
            manual: AtomicBool::new(false),
        })
    }
    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
    /// The socket dies (as the relay evicting it would): runs onClose.
    fn drop_socket(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            if let Some(c) = &self.callbacks {
                (c.on_close)();
            }
        }
    }
}

struct Wrap(Arc<Chan>);

impl RelayChannel for Wrap {
    fn send(&self, response: Value) -> BoxFuture<Result<(), String>> {
        self.0.sent.lock().unwrap().push(response);
        Box::pin(async { Ok(()) })
    }
    fn close(&self) {
        self.0.drop_socket();
    }
    fn revoke_device(&self, _: &str) -> BoxFuture<Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn refresh_devices(&self) -> BoxFuture<Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn probe(&self, _timeout: Duration) -> Option<BoxFuture<bool>> {
        let c = self.0.clone();
        c.probes.fetch_add(1, Ordering::SeqCst);
        Some(Box::pin(async move {
            if c.manual.load(Ordering::SeqCst) {
                let (tx, rx) = tokio::sync::oneshot::channel();
                *c.answer.lock().unwrap() = Some(tx);
                return rx.await.unwrap_or(false);
            }
            match c.probe_mode.load(Ordering::SeqCst) {
                0 => !c.closed(),
                1 => std::future::pending().await,
                _ => false,
            }
        }))
    }
    fn last_activity_at(&self) -> Option<u64> {
        Some(self.0.last.load(Ordering::SeqCst))
    }
}

struct Relay {
    online: AtomicBool,
    attempts: Mutex<Vec<(Instant, AbortSignal)>>,
    channels: Mutex<Vec<Arc<Chan>>>,
    adopted: Mutex<Vec<Option<usize>>>,
    now: Arc<AtomicU64>,
    /// Hold the next connect until released (ignores abort).
    hold: Mutex<Option<tokio::sync::oneshot::Sender<tokio::sync::oneshot::Sender<()>>>>,
    /// Evict the first socket while the replacement authenticates.
    evict_first: AtomicBool,
}

impl Relay {
    fn new() -> Arc<Self> {
        Arc::new(Relay {
            online: AtomicBool::new(true),
            attempts: Mutex::new(vec![]),
            channels: Mutex::new(vec![]),
            adopted: Mutex::new(vec![]),
            now: Arc::new(AtomicU64::new(1_000_000)),
            hold: Mutex::new(None),
            evict_first: AtomicBool::new(false),
        })
    }
    fn attempts(&self) -> usize {
        self.attempts.lock().unwrap().len()
    }
    fn chan(&self, i: usize) -> Arc<Chan> {
        self.channels.lock().unwrap()[i].clone()
    }
    fn last_chan(&self) -> Arc<Chan> {
        self.channels.lock().unwrap().last().unwrap().clone()
    }
}

struct Port(Arc<Relay>, Arc<Mutex<Vec<usize>>>);

impl RelayConnector for Port {
    fn connect(&self, callbacks: RelayCallbacks, signal: AbortSignal) -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
        let relay = self.0.clone();
        let wraps = self.1.clone();
        relay.attempts.lock().unwrap().push((Instant::now(), signal));
        Box::pin(async move {
            if !relay.online.load(Ordering::SeqCst) {
                return Err("offline".into());
            }
            let hold = relay.hold.lock().unwrap().take();
            if let Some(hold) = hold {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = hold.send(tx);
                let _ = rx.await;
            }
            let chan = Chan::new(Some(callbacks), relay.now.load(Ordering::SeqCst));
            relay.channels.lock().unwrap().push(chan.clone());
            let wrap: Arc<dyn RelayChannel> = Arc::new(Wrap(chan));
            wraps.lock().unwrap().push(Arc::as_ptr(&wrap) as *const () as usize);
            if relay.evict_first.swap(false, Ordering::SeqCst) {
                relay.chan(0).drop_socket();
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Ok(wrap)
        })
    }
    fn adopt(&self, channel: Option<Arc<dyn RelayChannel>>) {
        let index = channel.map(|c| {
            let p = Arc::as_ptr(&c) as *const () as usize;
            self.1.lock().unwrap().iter().position(|w| *w == p).expect("adopted an unknown channel")
        });
        self.0.adopted.lock().unwrap().push(index);
    }
}

struct Echo;
impl RelayDispatcher for Echo {
    fn dispatch(&self, packet: Value, _signal: AbortSignal) -> BoxFuture<Result<Value, String>> {
        Box::pin(async move { Ok(json!({"requestId": packet["requestId"], "status": 200, "contentType": "application/json", "responseHeaders": {}, "bodyBase64": ""})) })
    }
}

fn runtime(relay: &Arc<Relay>, base_ms: u64, sleep_check_ms: u64) -> Arc<CompanionOutboundRelayRuntime> {
    let now = relay.now.clone();
    let port = Port(relay.clone(), Arc::new(Mutex::new(vec![])));
    CompanionOutboundRelayRuntime::new(
        Arc::new(port),
        Arc::new(|| Arc::new(Echo) as Arc<dyn RelayDispatcher>),
        RuntimeOptions { reconnect_delay_ms: base_ms, sleep_check_ms, random: fixed(0.5), now: Arc::new(move || now.load(Ordering::SeqCst)), ..Default::default() },
    )
    .unwrap()
}

fn last_adopted(relay: &Relay) -> Option<usize> {
    relay.adopted.lock().unwrap().last().copied().flatten()
}

// ---------- runtime (outbound-relay-reconnect.test.mjs) ----------

#[tokio::test]
async fn runtime_retries_follow_the_jittered_backoff_and_a_short_lived_connection_does_not_reset_it() {
    // Asserts on the delays the runtime scheduled (policy + injected clock);
    // wall time is only checked as a floor, since load can delay a timer but
    // never make it fire early.
    let relay = Relay::new();
    relay.online.store(false, Ordering::SeqCst);
    let r = runtime(&relay, 10, 0);
    r.start().await;
    until("5 attempts", || relay.attempts() >= 5).await;
    let scheduled = r.scheduled_retry_delays();
    assert_eq!(scheduled[..4], [10, 20, 40, 80], "random 0.5 = no jitter, doubling from the base");
    let at: Vec<Instant> = relay.attempts.lock().unwrap().iter().map(|a| a.0).collect();
    for (gap, want) in at.windows(2).map(|w| w[1] - w[0]).zip([10u64, 20, 40, 80]) {
        assert!(gap >= Duration::from_millis(want), "a retry never fires before its delay");
    }
    // Connected only briefly (fake clock +29 s): the next retry keeps backing off.
    relay.online.store(true, Ordering::SeqCst);
    until("connected", || r.state().status == "connected").await;
    let before = r.scheduled_retry_delays();
    let growing = *before.last().unwrap();
    relay.online.store(false, Ordering::SeqCst);
    relay.now.fetch_add(29_000, Ordering::SeqCst);
    relay.last_chan().drop_socket();
    let after = r.scheduled_retry_delays();
    assert_eq!(after.len(), before.len() + 1);
    assert_eq!(*after.last().unwrap(), (growing * 2).min(MAX_DELAY_MS), "still backing off after a flapping connection");
    // Stable 30 s (fake clock) resets to the base delay.
    relay.online.store(true, Ordering::SeqCst);
    r.wake().await;
    until("connected again", || r.state().status == "connected").await;
    relay.online.store(false, Ordering::SeqCst);
    relay.now.fetch_add(30_000, Ordering::SeqCst);
    let n = relay.attempts();
    relay.last_chan().drop_socket();
    assert_eq!(*r.scheduled_retry_delays().last().unwrap(), 10, "30 s stable resets to the base delay");
    until("retry after reset", || relay.attempts() > n).await;
    r.stop();
}

#[tokio::test]
async fn wake_skips_a_pending_long_retry_and_connects_at_once() {
    let relay = Relay::new();
    relay.online.store(false, Ordering::SeqCst);
    let r = runtime(&relay, 15_000, 0);
    r.start().await;
    assert_eq!(r.state().status, "reconnecting");
    relay.online.store(true, Ordering::SeqCst);
    let woke = Instant::now();
    let state = r.wake().await;
    assert_eq!(state.status, "connected");
    assert!(woke.elapsed() < Duration::from_secs(1));
    assert_eq!(relay.attempts(), 2);
    r.stop();
}

#[tokio::test]
async fn wake_on_a_recently_active_connection_only_probes_it() {
    let relay = Relay::new();
    let r = runtime(&relay, 10, 0);
    r.start().await;
    let first = relay.chan(0);
    r.wake().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(relay.attempts(), 1);
    assert_eq!(first.probes.load(Ordering::SeqCst), 1);
    assert!(!first.closed());
    assert_eq!(r.state().status, "connected");
    r.stop();
}

#[tokio::test]
async fn wake_after_long_silence_replaces_a_dead_socket_150_ms_later_and_serves_requests_on_the_winner() {
    let relay = Relay::new();
    let r = runtime(&relay, 10, 0);
    r.start().await;
    let old = relay.chan(0);
    old.last.store(relay.now.load(Ordering::SeqCst) - 60_000, Ordering::SeqCst);
    old.probe_mode.store(1, Ordering::SeqCst); // half-open: never answers
    let started = Instant::now();
    let waking = tokio::spawn({
        let r = r.clone();
        async move { r.wake().await }
    });
    waking.await.unwrap();
    assert_eq!(relay.attempts(), 2);
    let replacement_at = relay.attempts.lock().unwrap()[1].0;
    assert!(replacement_at - started >= Duration::from_millis(150), "no replacement before 150 ms");
    let fresh = relay.chan(1);
    assert_eq!(r.state().status, "connected");
    assert!(old.closed(), "the loser is closed");
    assert_eq!(last_adopted(&relay), Some(1));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(r.state().status, "connected", "the old socket closing does not tear down the winner");
    (fresh.callbacks.as_ref().unwrap().on_request)(json!({"requestId": "req_after_wake", "method": "GET", "path": "/mirror/runs", "deviceHeaders": {}}));
    until("reply on winner", || !fresh.sent.lock().unwrap().is_empty()).await;
    assert_eq!(fresh.sent.lock().unwrap().last().unwrap()["requestId"], "req_after_wake");
    assert!(old.sent.lock().unwrap().is_empty());
    r.stop();
}

#[tokio::test]
async fn wake_keeps_the_existing_socket_when_it_answers_before_the_replacement() {
    let relay = Relay::new();
    let r = runtime(&relay, 10, 0);
    r.start().await;
    let old = relay.chan(0);
    old.last.store(relay.now.load(Ordering::SeqCst) - 60_000, Ordering::SeqCst);
    old.manual.store(true, Ordering::SeqCst);
    let (held_tx, held_rx) = tokio::sync::oneshot::channel();
    *relay.hold.lock().unwrap() = Some(held_tx);
    let waking = tokio::spawn({
        let r = r.clone();
        async move { r.wake().await }
    });
    let release = held_rx.await.unwrap(); // the replacement started (after 150 ms)
    assert_eq!(relay.attempts(), 2);
    old.answer.lock().unwrap().take().unwrap().send(true).unwrap();
    waking.await.unwrap();
    assert!(relay.attempts.lock().unwrap()[1].1.is_aborted(), "replacement aborted");
    release.send(()).unwrap();
    until("late replacement closed", || {
        let n = relay.channels.lock().unwrap().len();
        n == 2 && relay.chan(1).closed()
    })
    .await;
    assert!(!old.closed());
    assert_eq!(last_adopted(&relay), Some(0));
    assert_eq!(r.state().status, "connected");
    r.stop();
}

#[tokio::test]
async fn a_timer_that_fires_10_s_late_machine_slept_triggers_wake() {
    let relay = Relay::new();
    let r = runtime(&relay, 10, 40);
    r.start().await;
    let first = relay.chan(0);
    // On time (fake clock advanced by exactly the period): no wake.
    for _ in 0..3 {
        relay.now.fetch_add(40, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert_eq!(first.probes.load(Ordering::SeqCst), 0);
    // The clock jumps 15 s between two ticks: the machine slept.
    relay.now.fetch_add(15_000, Ordering::SeqCst);
    until("wake probe", || first.probes.load(Ordering::SeqCst) >= 1).await;
    r.stop();
}

#[tokio::test]
async fn the_relay_evicting_the_old_desktop_socket_while_the_replacement_authenticates_keeps_the_replacement() {
    let relay = Relay::new();
    let r = runtime(&relay, 10, 0);
    r.start().await;
    let old = relay.chan(0);
    old.last.store(relay.now.load(Ordering::SeqCst) - 60_000, Ordering::SeqCst);
    old.probe_mode.store(1, Ordering::SeqCst);
    relay.evict_first.store(true, Ordering::SeqCst);
    r.wake().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(r.state().status, "connected");
    assert_eq!(last_adopted(&relay), Some(1));
    assert!(!relay.chan(1).closed());
    assert_eq!(relay.attempts(), 2, "no extra reconnect scheduled");
    r.stop();
}

// ---------- race (companion-reconnect.test.mjs) ----------

fn plain() -> Arc<dyn RelayChannel> {
    Arc::new(Wrap(Chan::new(None, 0)))
}

#[tokio::test]
async fn wake_after_a_short_idle_only_probes_the_existing_connection() {
    let replaced = Arc::new(AtomicUsize::new(0));
    let counter = replaced.clone();
    let result = race_reconnect(
        Box::pin(async { true }),
        move |_s| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(plain()) })
        },
        9_999,
        LONG_SLEEP_MS,
        Duration::from_millis(150),
    )
    .await
    .unwrap();
    assert!(matches!(result, RaceWinner::Existing));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(replaced.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn wake_after_10_s_idle_starts_a_replacement_at_150_ms_and_keeps_whichever_answers_first() {
    // Replacement first: the silent old socket is abandoned.
    let started = Instant::now();
    let starts = Arc::new(Mutex::new(vec![]));
    let s2 = starts.clone();
    let replacement = Chan::new(None, 0);
    let rep = replacement.clone();
    let result = race_reconnect(
        Box::pin(std::future::pending()),
        move |_s| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
            s2.lock().unwrap().push(started.elapsed());
            Box::pin(async move { Ok(Arc::new(Wrap(rep)) as Arc<dyn RelayChannel>) })
        },
        10_000,
        LONG_SLEEP_MS,
        Duration::from_millis(150),
    )
    .await
    .unwrap();
    assert!(matches!(result, RaceWinner::Replacement(_)));
    assert!(starts.lock().unwrap()[0] >= Duration::from_millis(150));
    assert!(!replacement.closed());

    // Existing answers after the replacement started: replacement aborted, late channel closed.
    let (answer, probe) = tokio::sync::oneshot::channel::<bool>();
    let (open_tx, open_rx) = tokio::sync::oneshot::channel::<()>();
    let signal_slot: Arc<Mutex<Option<AbortSignal>>> = Arc::new(Mutex::new(None));
    let slot = signal_slot.clone();
    let late = Chan::new(None, 0);
    let late2 = late.clone();
    let racing = tokio::spawn(race_reconnect(
        Box::pin(async move { probe.await.unwrap_or(false) }),
        move |s| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
            *slot.lock().unwrap() = Some(s);
            Box::pin(async move {
                let _ = open_rx.await;
                Ok(Arc::new(Wrap(late2)) as Arc<dyn RelayChannel>)
            })
        },
        60_000,
        LONG_SLEEP_MS,
        Duration::from_millis(150),
    ));
    until("replacement started", || signal_slot.lock().unwrap().is_some()).await;
    answer.send(true).unwrap();
    assert!(matches!(racing.await.unwrap().unwrap(), RaceWinner::Existing));
    assert!(signal_slot.lock().unwrap().as_ref().unwrap().is_aborted());
    open_tx.send(()).unwrap();
    until("losing replacement closed", || late.closed()).await;

    // Existing answers before 150 ms: no replacement is opened at all.
    let replaced = Arc::new(AtomicUsize::new(0));
    let counter = replaced.clone();
    let result = race_reconnect(
        Box::pin(async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            true
        }),
        move |_s| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(plain()) })
        },
        60_000,
        LONG_SLEEP_MS,
        // Far apart so scheduler delay cannot reorder the two timers.
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    assert!(matches!(result, RaceWinner::Existing));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(replaced.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_failed_probe_replaces_at_once_both_failing_rejects() {
    let started = Instant::now();
    let result = race_reconnect(
        Box::pin(async { false }),
        move |_s| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> { Box::pin(async { Ok(plain()) }) },
        60_000,
        LONG_SLEEP_MS,
        Duration::from_secs(30),
    )
    .await
    .unwrap();
    assert!(matches!(result, RaceWinner::Replacement(_)));
    assert!(started.elapsed() < Duration::from_secs(10), "replaced at once, not after the replacement delay");
    let failed = race_reconnect(
        Box::pin(async { false }),
        move |_s| -> BoxFuture<Result<Arc<dyn RelayChannel>, String>> { Box::pin(async { Err("offline".to_string()) }) },
        60_000,
        LONG_SLEEP_MS,
        Duration::from_millis(150),
    )
    .await;
    assert_eq!(failed.err().as_deref(), Some("offline"));
}
