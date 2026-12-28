//! The kernel host pool: a full pool queues for a slot until the request's
//! own deadline, and a request whose page went away gives its place back.
use super::{
    acquire_slot, pools, Lease, PoolKey, Session, API_VERSION, BULK_PROTOCOL_VERSION, MAX_SESSIONS,
    PROTOCOL_VERSION,
};
use crate::proxy::http_ingress::client_gone::{serving_until, Watch};
use std::{
    process::{Command, Stdio},
    sync::{atomic::AtomicBool, mpsc, Arc},
    thread,
    time::{Duration, Instant},
};

fn key(name: &str) -> PoolKey {
    (
        format!("pool-test-{name}-{}", std::process::id()),
        "workspace_read",
    )
}

/// Gives a slot back the way the shell does: by dropping its lease.
fn release(key: &PoolKey) {
    drop(Lease {
        key: key.clone(),
        session: None,
        healthy: false,
        gone: Arc::new(AtomicBool::new(false)),
    });
}

/// Takes a slot as a request with `wait` left of its deadline would.
fn acquire_within(key: &PoolKey, wait: Duration) -> Result<bool, &'static str> {
    let flag = Arc::new(AtomicBool::new(false));
    serving_until(flag, Instant::now() + wait, || acquire_slot(key)).map(|idle| idle.is_none())
}

fn fill(key: &PoolKey) {
    for _ in 0..MAX_SESSIONS {
        assert_eq!(acquire_within(key, Duration::ZERO), Ok(true));
    }
}

fn empty(key: &PoolKey) {
    for _ in 0..MAX_SESSIONS {
        release(key);
    }
}

#[test]
fn a_full_pool_waits_for_a_released_slot_instead_of_refusing() {
    let key = key("wait");
    fill(&key);
    let caller = {
        let key = key.clone();
        thread::spawn(move || acquire_within(&key, Duration::from_secs(10)))
    };
    // Released only once the caller is queued (or has already given up).
    while pools()[&key].waiting == 0 && !caller.is_finished() {
        thread::yield_now();
    }
    let released = Instant::now();
    release(&key);
    assert_eq!(
        caller.join().unwrap(),
        Ok(true),
        "the queued caller got the freed slot"
    );
    assert!(
        released.elapsed() < Duration::from_secs(5),
        "the release woke the caller instead of its 10 s wait running out"
    );
    assert_eq!(pools()[&key].busy, MAX_SESSIONS);
    assert_eq!(pools()[&key].waiting, 0);
    empty(&key);
}

#[test]
fn a_request_waits_only_for_what_is_left_of_its_own_deadline() {
    // A request that already spent most of its time in the proxy's queue
    // has little left: the pool must not start a fresh wait of its own.
    let key = key("deadline");
    fill(&key);
    let started = Instant::now();
    assert_eq!(
        acquire_within(&key, Duration::from_millis(200)),
        Err("kernel_busy")
    );
    let waited = started.elapsed();
    assert!(waited >= Duration::from_millis(200), "{waited:?}");
    assert!(
        waited < Duration::from_secs(3),
        "waited {waited:?}, past the request's deadline"
    );
    assert_eq!(
        pools()[&key].busy,
        MAX_SESSIONS,
        "a refused caller took no slot"
    );
    assert_eq!(pools()[&key].waiting, 0);
    empty(&key);
}

#[test]
fn an_abandoned_request_leaves_the_queue_without_taking_a_slot() {
    let key = key("abandoned-queue");
    fill(&key);
    let watch = Watch::new();
    let caller = {
        let (key, flag) = (key.clone(), watch.flag());
        thread::spawn(move || {
            serving_until(flag, Instant::now() + Duration::from_secs(10), || {
                acquire_slot(&key)
            })
            .map(|idle| idle.is_none())
        })
    };
    while pools()[&key].waiting == 0 && !caller.is_finished() {
        thread::yield_now();
    }
    let dropped = Instant::now();
    drop(watch); // the page went away
    assert_eq!(caller.join().unwrap(), Err("client_gone"));
    assert!(
        dropped.elapsed() < Duration::from_secs(3),
        "the abandoned caller stayed queued"
    );
    assert_eq!(pools()[&key].waiting, 0);
    // The slot it would have taken goes to the next caller instead.
    release(&key);
    assert_eq!(acquire_within(&key, Duration::ZERO), Ok(true));
    assert_eq!(pools()[&key].busy, MAX_SESSIONS);
    empty(&key);
}

/// A child that reads its input and never answers, as a stuck kernel would.
fn silent_session() -> (Session, mpsc::Sender<Option<Vec<u8>>>) {
    let mut child = Command::new("sort")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("sort reads its input until it closes");
    let stdin = child.stdin.take().unwrap();
    let (replies, lines) = mpsc::channel();
    let session = Session {
        child,
        stdin,
        lines,
        next_id: 1,
        idle_since: Instant::now(),
    };
    (session, replies)
}

#[test]
fn an_abandoned_request_mid_call_frees_its_slot_and_closes_the_session() {
    let key = key("abandoned-call");
    assert_eq!(acquire_within(&key, Duration::ZERO), Ok(true));
    let (session, _replies) = silent_session();
    let gone = Arc::new(AtomicBool::new(false));
    let mut lease = Lease {
        key: key.clone(),
        session: Some(session),
        healthy: true,
        gone: gone.clone(),
    };
    // The page went away while the kernel works on the request.
    gone.store(true, std::sync::atomic::Ordering::Release);
    let started = Instant::now();
    assert_eq!(
        lease.request(
            "desktopReleaseHistoryRead",
            serde_json::json!({}),
            "desktopReleaseHistory"
        ),
        Err("client_gone")
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "the call waited for the kernel anyway"
    );
    drop(lease);
    let pools = pools();
    let pool = &pools[&key];
    assert_eq!(pool.busy, 0, "the slot is free");
    assert!(
        pool.idle.is_empty(),
        "a session left mid-request is closed, never reused"
    );
}

/// What the shell makes of a host that answers its hello with `ack`.
fn greeted_with(ack: Option<serde_json::Value>) -> Result<(), &'static str> {
    let (mut session, replies) = silent_session();
    replies
        .send(ack.map(|ack| serde_json::to_vec(&ack).unwrap()))
        .unwrap();
    let verdict = session.handshake("workspace_read");
    session.close();
    verdict
}

#[test]
fn only_a_host_of_this_very_version_is_accepted() {
    let ack = |protocol: u64, api: u64, capabilities: &[&str]| {
        Some(serde_json::json!({
            "type": "hello_ack", "protocolVersion": protocol, "apiVersion": api,
            "bulkProtocolVersion": BULK_PROTOCOL_VERSION, "host": "fake-host",
            "hostVersion": "0.0.0", "capabilities": capabilities, "pid": 7,
        }))
    };
    let (protocol, api) = (PROTOCOL_VERSION, API_VERSION);
    assert_eq!(greeted_with(ack(protocol, api, &["workspace_read"])), Ok(()));
    // A newer host is no more compatible than an older one.
    for other in [protocol + 1, protocol - 1] {
        assert_eq!(greeted_with(ack(other, api, &["workspace_read"])), Err("kernel_protocol"));
    }
    assert_eq!(greeted_with(ack(protocol, api + 1, &["workspace_read"])), Err("kernel_protocol"));
    assert_eq!(greeted_with(ack(protocol, api, &[])), Err("kernel_protocol"));
    assert_eq!(greeted_with(None), Err("kernel_unavailable"), "a host that died answers nothing");
}

#[test]
fn a_host_that_dies_mid_session_is_a_named_refusal_and_is_never_reused() {
    let key = key("died");
    assert_eq!(acquire_within(&key, Duration::ZERO), Ok(true));
    let (session, replies) = silent_session();
    let mut lease = Lease {
        key: key.clone(),
        session: Some(session),
        healthy: true,
        gone: Arc::new(AtomicBool::new(false)),
    };
    replies.send(None).unwrap();
    assert_eq!(
        lease.request("desktopReleaseHistoryRead", serde_json::json!({}), "desktopReleaseHistory"),
        Err("kernel_unavailable")
    );
    drop(lease);
    let pools = pools();
    assert_eq!(pools[&key].busy, 0);
    assert!(pools[&key].idle.is_empty(), "a dead host is not handed to the next call");
}
