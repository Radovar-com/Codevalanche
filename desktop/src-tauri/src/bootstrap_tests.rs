use super::*;
use std::sync::{Arc, Barrier, Mutex};

#[test]
fn cancelled_node_gate_refuses_before_spawning_even_a_missing_executable() {
    let scope = BootPreparationScope::new(Duration::from_secs(1));
    scope.cancel();
    assert_eq!(
        validate_node_version(
            Path::new("missing-node-fixture.exe"),
            NodeProvenance::Packaged,
            &scope
        ),
        Err("boot_preparation_cancelled:node_version".into()),
    );
}

#[test]
fn readiness_cannot_renew_a_budget_spent_in_preparations() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let plan = ReadinessPlan::new(
        listener.local_addr().unwrap().port(),
        READINESS_TIMEOUT,
        READINESS_INTERVAL,
    )
    .unwrap();
    let scope = BootPreparationScope::new(Duration::from_millis(160));
    let first_phase_started = Instant::now();
    // Represents an earlier mandatory phase; the server is synchronized
    // by accept, and deliberately keeps a partial status line pending.
    thread::sleep(Duration::from_millis(60));
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        for byte in b"HTTP/1.1 200 OK\r\n" {
            if socket.write_all(&[*byte]).is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(30));
        }
    });
    let result = probe_health_scoped(&plan, &scope);
    let elapsed = first_phase_started.elapsed();
    server.join().unwrap();
    assert!(
        result.is_err(),
        "partial response renewed the attempt: {result:?}"
    );
    assert!(
        elapsed < Duration::from_millis(450),
        "common deadline overrun: {elapsed:?}"
    );
}

#[test]
fn expired_attempt_cannot_attach_after_prewarm_handoff() {
    let scope = BootPreparationScope::new(Duration::ZERO);
    let root = tempfile::tempdir().unwrap();
    let starter = crate::prewarm::PrewarmStarter::spawn(
        root.path().to_owned(),
        scope.cancel.clone(),
        scope.deadline(),
    );
    let attached = std::sync::atomic::AtomicBool::new(false);
    let result = complete_prepared_runtime_resources(Some(()), starter, Ok(()), &scope, || {
        attached.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    });
    assert!(
        matches!(result, Err(ref reason) if reason == "boot_preparation_timed_out:proxy_attach")
    );
    assert!(!attached.load(std::sync::atomic::Ordering::Acquire));
    assert!(!scope.cancel.load(std::sync::atomic::Ordering::Acquire));
}

// ---------------------------------------------------------------------
// What one readiness probe actually COSTS.
//
// The 2026-09-03 field measurement of build 0.2.0-dev.20260903-022014
// showed a cold `sidecar.readiness-wait` of 2,040-2,281 ms spread over only
// 2-3 probes: roughly 700 ms per probe, against a `READINESS_INTERVAL` of
// 50 ms. The interval therefore explains ~5% of the wait and something
// inside `probe_health` explains the rest, so the constant that matters is
// NOT the one the loop sleeps on.
//
// A direct measurement on this machine ruled out the connect: a loopback
// connect to an unbound port is REFUSED in 0.2-0.3 ms and a successful one
// takes 0.4-1 ms. That leaves the case these two tests pin down — a socket
// that accepts and does not answer, which is what a Node server does
// between `listen()` and the moment its routes can serve — where the probe
// blocks for the whole read timeout.
//
// These tests exist so the cost is a checked fact rather than a
// reconstruction, and so that any future change to the probe's timeouts has
// to state what it is trading.

/// A listener that accepts connections and never answers them.
fn accepting_but_silent_listener() -> (u16, std::sync::mpsc::Sender<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind probe listener");
    let port = listener.local_addr().expect("probe listener addr").port();
    let (stop, stopped) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        // Accepted sockets are HELD, not dropped: dropping them would send a
        // FIN and let the probe's read return early, which is the opposite
        // of the situation being measured.
        let mut held = Vec::new();
        for incoming in listener.incoming() {
            match incoming {
                Ok(socket) => held.push(socket),
                Err(_) => break,
            }
            if stopped.try_recv().is_ok() {
                break;
            }
        }
    });
    (port, stop)
}

#[test]
fn a_probe_against_a_bound_but_silent_socket_costs_the_whole_read_timeout() {
    let (port, _stop) = accepting_but_silent_listener();
    let plan =
        ReadinessPlan::new(port, READINESS_TIMEOUT, READINESS_INTERVAL).expect("readiness plan");

    let started = Instant::now();
    let outcome = probe_health(&plan);
    let elapsed = started.elapsed();

    assert!(
        outcome.is_err(),
        "a socket that never answers must not be reported as ready",
    );
    // The probe connects immediately and then blocks on the read. The lower
    // bound is generous against a loaded CI box but still far above the
    // 50 ms interval, which is the point: the interval is not the cost.
    assert!(
        elapsed >= Duration::from_millis(500),
        "probe returned in {elapsed:?}; a silent socket should cost the read timeout, \
             so the readiness wait is quantised by that timeout and not by READINESS_INTERVAL",
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "probe blocked for {elapsed:?}; the read timeout must stay bounded",
    );
}

fn unbound_loopback_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    drop(listener);
    port
}

#[test]
fn a_probe_against_nothing_at_all_costs_only_the_connect_quantum() {
    // The other half of the cold boot: before the sidecar calls listen(),
    // every probe pays READINESS_CONNECT_TIMEOUT in full, because a refused
    // loopback connect does not wake the select inside connect_timeout.
    // That constant — not READINESS_INTERVAL — is the sampling rate, and
    // this test is what keeps it honest.
    let plan = ReadinessPlan::new(
        unbound_loopback_port(),
        READINESS_TIMEOUT,
        READINESS_INTERVAL,
    )
    .expect("readiness plan");

    let started = Instant::now();
    let outcome = probe_health(&plan);
    let elapsed = started.elapsed();

    assert!(
        outcome.is_err(),
        "nothing is listening, so the probe must fail"
    );
    assert!(
        elapsed < READINESS_CONNECT_TIMEOUT * 3,
        "a probe against an unbound port took {elapsed:?}, far over the \
             {READINESS_CONNECT_TIMEOUT:?} connect quantum; the readiness wait is being \
             sampled more coarsely than the constant claims",
    );
}

#[test]
fn a_connect_that_succeeds_never_approaches_the_connect_quantum() {
    // The whole safety argument for cutting READINESS_CONNECT_TIMEOUT. The
    // timeout only ever truncates a connect that was NOT going to succeed:
    // a loopback connect to a listening socket completes in microseconds,
    // so the quantum can be lowered without any risk of abandoning a
    // sidecar that was about to answer. If this ratio ever collapses, the
    // constant above must be revisited before it starves a real boot.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let address: SocketAddr = listener.local_addr().expect("addr");

    let started = Instant::now();
    let stream = TcpStream::connect_timeout(&address, READINESS_CONNECT_TIMEOUT);
    let elapsed = started.elapsed();

    assert!(
        stream.is_ok(),
        "a listening loopback socket must accept the probe"
    );
    assert!(
        elapsed * 10 < READINESS_CONNECT_TIMEOUT,
        "a successful loopback connect took {elapsed:?}, within 10x of the \
             {READINESS_CONNECT_TIMEOUT:?} quantum; the margin that makes the cut safe is gone",
    );
}

#[test]
fn the_readiness_plan_samples_far_more_often_than_one_probe_costs() {
    // Guards the relationship the two tests above measure: the loop is
    // ALLOWED enough attempts that the deadline, not the attempt budget,
    // is what ends a failed wait. With a 50 ms interval and a per-probe
    // cost near the read timeout, an attempt budget derived from the
    // interval is generous by design.
    let plan =
        ReadinessPlan::new(3000, READINESS_TIMEOUT, READINESS_INTERVAL).expect("readiness plan");
    assert_eq!(plan.max_attempts, 1_200);
    assert!(
        plan.max_attempts as u128 * READINESS_INTERVAL.as_millis() >= READINESS_TIMEOUT.as_millis(),
        "the attempt budget must cover the deadline, or a slow sidecar is abandoned early",
    );
}

static BOOTSTRAP_ENV_LOCK: Mutex<()> = Mutex::new(());

struct OrderedDropMarker {
    name: &'static str,
    events: Arc<Mutex<Vec<&'static str>>>,
    block: Option<Arc<(Mutex<bool>, std::sync::Condvar)>>,
}

impl Drop for OrderedDropMarker {
    fn drop(&mut self) {
        self.events.lock().expect("events").push(self.name);
        if let Some(block) = &self.block {
            let (lock, wake) = &**block;
            let released = lock.lock().expect("release lock");
            let _released = wake
                .wait_while(released, |released| !*released)
                .expect("release wait");
        }
    }
}

struct BlockedWorkerCleanup {
    events: Arc<Mutex<Vec<&'static str>>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl BlockedWorkerCleanup {
    fn new(
        events: Arc<Mutex<Vec<&'static str>>>,
        release: Arc<(Mutex<bool>, std::sync::Condvar)>,
    ) -> Self {
        let entered = Arc::new(Barrier::new(2));
        let worker_entered = entered.clone();
        let worker_events = events.clone();
        let worker = std::thread::spawn(move || {
            worker_entered.wait();
            let (lock, wake) = &*release;
            let released = lock.lock().expect("release lock");
            let _released = wake
                .wait_while(released, |released| !*released)
                .expect("release wait");
            worker_events.lock().expect("events").push("worker");
        });
        entered.wait();
        Self {
            events,
            worker: Some(worker),
        }
    }
}

impl Drop for BlockedWorkerCleanup {
    fn drop(&mut self) {
        self.events.lock().expect("events").push("prewarm");
        if let Some(worker) = self.worker.take() {
            worker.join().expect("blocked worker");
        }
    }
}

fn wait_for_drop_events(events: &Arc<Mutex<Vec<&'static str>>>, count: usize) {
    let deadline = Instant::now() + Duration::from_secs(1);
    while events.lock().expect("events").len() < count && Instant::now() < deadline {
        std::thread::yield_now();
    }
}

fn release_blocked_drop(block: &Arc<(Mutex<bool>, std::sync::Condvar)>) {
    let (lock, wake) = &**block;
    *lock.lock().expect("release lock") = true;
    wake.notify_all();
}

#[test]
fn readiness_failure_contains_sidecar_before_joining_prewarm_cleanup() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let block = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let proxy_started = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let dropping = std::thread::spawn({
        let events = events.clone();
        let block = block.clone();
        let proxy_started = proxy_started.clone();
        move || {
            let outcome: Result<
                OrderedRuntimeResources<OrderedDropMarker, OrderedDropMarker, BlockedWorkerCleanup>,
                String,
            > = complete_ordered_runtime_resources(
                OrderedDropMarker {
                    name: "sidecar",
                    events: events.clone(),
                    block: None,
                },
                BlockedWorkerCleanup::new(events.clone(), block),
                Err("readiness_failed".to_owned()),
                || {
                    proxy_started.store(true, std::sync::atomic::Ordering::Release);
                    Ok(OrderedDropMarker {
                        name: "proxy",
                        events,
                        block: None,
                    })
                },
            );
            match outcome {
                Err(error) => assert_eq!(error, "readiness_failed"),
                Ok(_) => panic!("readiness failure admitted the runtime"),
            }
        }
    });

    wait_for_drop_events(&events, 2);
    assert_eq!(
        events.lock().expect("events").as_slice(),
        ["sidecar", "prewarm"],
        "readiness failure joined prewarm before containing the sidecar"
    );
    assert!(
        !proxy_started.load(std::sync::atomic::Ordering::Acquire),
        "readiness failure still attempted to start the proxy"
    );
    assert!(
        !dropping.is_finished(),
        "blocked prewarm cleanup returned before worker release"
    );

    release_blocked_drop(&block);
    dropping.join().expect("drop thread");
    assert_eq!(
        events.lock().expect("events").as_slice(),
        ["sidecar", "prewarm", "worker"]
    );
}

#[test]
fn proxy_start_failure_contains_sidecar_before_joining_prewarm_cleanup() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let block = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let dropping = std::thread::spawn({
        let events = events.clone();
        let block = block.clone();
        move || {
            let outcome: Result<
                OrderedRuntimeResources<OrderedDropMarker, OrderedDropMarker, BlockedWorkerCleanup>,
                String,
            > = complete_ordered_runtime_resources(
                OrderedDropMarker {
                    name: "sidecar",
                    events: events.clone(),
                    block: None,
                },
                BlockedWorkerCleanup::new(events.clone(), block),
                Ok(()),
                || {
                    drop(OrderedDropMarker {
                        name: "proxy",
                        events,
                        block: None,
                    });
                    Err("proxy_start_failed".to_owned())
                },
            );
            match outcome {
                Err(error) => assert_eq!(error, "proxy_start_failed"),
                Ok(_) => panic!("proxy failure admitted the runtime"),
            }
        }
    });

    wait_for_drop_events(&events, 3);
    assert_eq!(
        events.lock().expect("events").as_slice(),
        ["proxy", "sidecar", "prewarm"],
        "proxy failure joined prewarm before containing the sidecar"
    );
    assert!(
        !dropping.is_finished(),
        "blocked prewarm cleanup returned before worker release"
    );

    release_blocked_drop(&block);
    dropping.join().expect("drop thread");
    assert_eq!(
        events.lock().expect("events").as_slice(),
        ["proxy", "sidecar", "prewarm", "worker"]
    );
}

#[test]
fn runtime_drop_contains_proxy_and_sidecar_before_waiting_for_prewarm_cleanup() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let block = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let resources = OrderedRuntimeResources::new(
        OrderedDropMarker {
            name: "proxy",
            events: events.clone(),
            block: None,
        },
        OrderedDropMarker {
            name: "sidecar",
            events: events.clone(),
            block: None,
        },
        OrderedDropMarker {
            name: "prewarm",
            events: events.clone(),
            block: Some(block.clone()),
        },
    );
    let dropping = std::thread::spawn(move || drop(resources));
    wait_for_drop_events(&events, 3);
    assert_eq!(
        events.lock().expect("events").as_slice(),
        ["proxy", "sidecar", "prewarm"],
        "prewarm cleanup blocked before product processes were contained"
    );
    release_blocked_drop(&block);
    dropping.join().expect("drop thread");

    assert_eq!(
        events.lock().expect("events").as_slice(),
        ["proxy", "sidecar", "prewarm"],
        "prewarm cleanup waited before product processes were contained"
    );
}

struct EnvironmentRestore {
    values: Vec<(&'static str, Option<std::ffi::OsString>)>,
}

#[test]
fn native_bootstrap_validates_static_studio_without_a_node_demand_flag() {
    let _environment = BOOTSTRAP_ENV_LOCK.lock().expect("env lock");
    let root = tempfile::tempdir().unwrap();
    let export = root.path().join(payload::NATIVE_STATIC_STUDIO_DIR);
    fs::create_dir_all(&export).unwrap();
    fs::write(export.join(payload::STATIC_STUDIO_MANIFEST), "{}").unwrap();
    let _restore = EnvironmentRestore::new(&[
        APP_ROOT_ENV,
        crate::proxy::http_ingress::FLAG,
        payload::STATIC_STUDIO_DIR_ENV,
    ]);
    std::env::set_var(APP_ROOT_ENV, root.path());
    std::env::remove_var(crate::proxy::http_ingress::FLAG);
    std::env::remove_var(payload::STATIC_STUDIO_DIR_ENV);
    let error = match start(&|_| {}, &BootPreparationScope::new(READINESS_TIMEOUT)) {
        Ok(_) => panic!("invalid fixture export must be refused before opening a profile"),
        Err(error) => error,
    };
    assert_eq!(error, "studio_static_unavailable:studio_static_manifest_invalid");
}

#[test]
fn a_retired_node_backend_payload_is_refused_before_resolving_node() {
    let _environment = BOOTSTRAP_ENV_LOCK.lock().expect("env lock");
    let root = tempfile::tempdir().unwrap();
    let server = payload::standalone_server(root.path());
    fs::create_dir_all(server.parent().unwrap()).unwrap();
    fs::write(server, "legacy fixture").unwrap();
    let _restore = EnvironmentRestore::new(&[APP_ROOT_ENV, NODE_ENV]);
    std::env::set_var(APP_ROOT_ENV, root.path());
    std::env::set_var(NODE_ENV, root.path().join("must-never-be-resolved.exe"));
    let error = match start(&|_| {}, &BootPreparationScope::new(READINESS_TIMEOUT)) {
        Ok(_) => panic!("retired backend must not start"),
        Err(error) => error,
    };
    assert_eq!(error, "node_backend_retired");
}

impl EnvironmentRestore {
    fn new(names: &[&'static str]) -> Self {
        Self {
            values: names
                .iter()
                .map(|name| (*name, std::env::var_os(name)))
                .collect(),
        }
    }
}

impl Drop for EnvironmentRestore {
    fn drop(&mut self) {
        for (name, value) in self.values.drain(..) {
            match value {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
}

#[test]
fn an_early_bootstrap_error_leaves_no_prewarm_reader_alive() {
    let _environment = BOOTSTRAP_ENV_LOCK.lock().expect("env lock");
    let root = tempfile::tempdir().expect("tempdir");
    let standalone = root.path().join(".next").join("standalone");
    std::fs::create_dir_all(&standalone).expect("standalone");
    std::fs::write(standalone.join("server.js"), vec![b'x'; 4096]).expect("server");
    let profile = root.path().join("profile");
    let missing_node = root.path().join("missing-node.exe");
    let _restore = EnvironmentRestore::new(&[
        APP_ROOT_ENV,
        NODE_ENV,
        USER_DATA_ENV,
        crate::prewarm::DISABLE_ENV,
    ]);
    std::env::set_var(APP_ROOT_ENV, root.path());
    std::env::set_var(NODE_ENV, &missing_node);
    std::env::set_var(USER_DATA_ENV, &profile);
    std::env::remove_var(crate::prewarm::DISABLE_ENV);
    let (active_before, _) = crate::prewarm::worker_activity_for_test(root.path());

    let error = match start(&|_| {}, &BootPreparationScope::new(READINESS_TIMEOUT)) {
        Ok(_) => panic!("missing Node must fail bootstrap"),
        Err(error) => error,
    };
    assert_eq!(error, "node_backend_retired");

    let (active_after, _) = crate::prewarm::worker_activity_for_test(root.path());
    // Discovery is asynchronous and may be cancelled before spawning a
    // reader; a freshly written payload may also be entirely resident.
    // Neither case is a leak. Starter ownership/cancellation itself is
    // covered deterministically in prewarm::starter::tests.
    assert_eq!(
        active_after, active_before,
        "bootstrap returned while prewarm workers were still alive"
    );
}

#[test]
fn prewarm_timeline_details_keep_collection_elapsed_and_reading_time_distinct() {
    let report = crate::prewarm::PrewarmReport {
        files: 7,
        bytes: 11,
        elapsed_ms: 101,
        collection_ms: 13,
        reading_ms: 79,
        discovered_files: 17,
        candidate_bytes: 19,
        collection_entries: 23,
        collection_path_bytes: 29,
        collection_peak_memory_bytes: 31,
        collection_truncated: true,
        rejected_links: 2,
        rejected_handles: 3,
        rejected_directories: 6,
        deferred_workers: 0,
        cancel_io_requests: 5,
        cancel_io_confirmed: 4,
        cancelled: true,
        reason: "readiness",
    };

    assert_eq!(
        report.event_details(),
        serde_json::json!({
            "files": 7,
            "bytes": 11,
            "elapsedMs": 101,
            "collectionMs": 13,
            "readingMs": 79,
            "discoveredFiles": 17,
            "candidateBytes": 19,
            "collectionEntries": 23,
            "collectionPathBytes": 29,
            "collectionPeakMemoryBytes": 31,
            "collectionTruncated": true,
            "rejectedLinks": 2,
            "rejectedHandles": 3,
            "rejectedDirectories": 6,
            "deferredWorkers": 0,
            "cancelIoRequests": 5,
            "cancelIoConfirmed": 4,
            "cancelled": true,
            "reason": "readiness",
        })
    );
}

/// BOTH HALVES OF THE NODE GATE, which are deliberately different halves.
///
/// The pin was byte-exact for every provenance, so a developer machine on
/// 24.18.0 could not launch a locally built shell at all: the gate refused
/// `node_version_mismatch` before anything started, over a patch digit the
/// sidecar cannot observe. Packaged builds ship their own Node and were
/// never affected — which is exactly why the packaged half must stay exact
/// here: that Node is an installer input, and a payload carrying the wrong
/// one is a broken build, not a machine to accommodate.
#[test]
fn the_node_gate_forgives_a_patch_digit_on_a_developer_machine_and_nowhere_else() {
    // The pinned build passes everywhere, which is the only case the two
    // halves are allowed to agree on.
    assert_eq!(
        node_version_verdict(REQUIRED_NODE_VERSION, NodeProvenance::Packaged),
        NodeVersionVerdict::Exact,
    );
    assert_eq!(
        node_version_verdict(REQUIRED_NODE_VERSION, NodeProvenance::Host),
        NodeVersionVerdict::Exact,
    );

    // The case that blocked developers: same major.minor, older patch.
    assert_eq!(
        node_version_verdict("v24.18.0", NodeProvenance::Host),
        NodeVersionVerdict::HostPatchDrift,
    );
    // ...and a newer patch, which is the same distance from the pin.
    assert_eq!(
        node_version_verdict("v24.18.9", NodeProvenance::Host),
        NodeVersionVerdict::HostPatchDrift,
    );

    // The packaged runtime is held to the byte.
    assert_eq!(
        node_version_verdict("v24.18.0", NodeProvenance::Packaged),
        NodeVersionVerdict::Mismatch,
    );

    // The tolerance is one digit wide and no wider: a different minor or a
    // different major still refuses on a developer machine.
    for reported in ["v24.17.1", "v24.19.0", "v25.18.1", "v23.18.1"] {
        assert_eq!(
            node_version_verdict(reported, NodeProvenance::Host),
            NodeVersionVerdict::Mismatch,
            "{reported} must not pass the host gate",
        );
    }

    // An answer that is not a Node version string can only ever fail. A
    // parser that returned Some() for these would WIDEN the gate, which is
    // the failure mode worth pinning.
    for reported in ["", "24.18.0", "v24.18", "vNEXT", "v24.x.1", "node v24.18.1"] {
        assert_eq!(
            node_version_verdict(reported, NodeProvenance::Host),
            NodeVersionVerdict::Mismatch,
            "{reported:?} must not pass the host gate",
        );
    }
    assert_eq!(node_version_line("v24.18.1"), Some((24, 18)));
    assert_eq!(node_version_line("v24.18"), None);
}

/// The exact directory shape the installer writes, as the launch rehearsal
/// measured it: payload at `resources/app`, runtime at
/// `resources/runtime/node`. The rehearsal booted only through the env
/// seams because neither resolver probed this layout.
/// Resolves `..` the way a filesystem would, without touching one.
fn lexically_resolve(path: &Path) -> PathBuf {
    let mut resolved = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::ParentDir => {
                resolved.pop();
            }
            std::path::Component::CurDir => {}
            other => resolved.push(other.as_os_str()),
        }
    }
    resolved
}

/// The `exe_dir` shape every filesystem layout fixture must use, in one
/// place, so the containment guard below asserts the expression the
/// fixtures actually evaluate rather than a hand-written copy of it.
///
/// These fixtures build their payload THROUGH `packaged_payload_root`,
/// whose macOS answer climbs a `..`. Handing it the tempdir itself
/// cancels the tempdir's own unique component: `<tmp>/.tmpXXXX/../`
/// `Resources/resources` is the SAME absolute path for every tempdir, so
/// two fixtures running on cargo's parallel threads would write one
/// shared directory - one as a file, one as a directory - and whichever
/// lost would panic. `TempDir::drop` removes only the tempdir, so the
/// escaped directory would then poison every later run. A real bundle
/// puts its executable in `Contents/MacOS`; so does this.
///
/// The assertion runs on every host, because it is path arithmetic: a
/// fixture that stops being contained fails here rather than only on a
/// Mac.
fn packaged_bundle_exe_dir(root: &Path) -> PathBuf {
    let exe_dir = root.join("Contents").join("MacOS");
    fs::create_dir_all(&exe_dir).expect("mkdir Contents/MacOS");
    let macos_payload = lexically_resolve(&packaged_payload_root_for(&exe_dir, true));
    assert!(
        macos_payload.starts_with(root),
        "{macos_payload:?} escaped the fixture root {root:?}",
    );
    exe_dir
}

#[test]
fn the_packaged_layout_is_found_beside_the_executable() {
    let root = tempfile::tempdir().expect("tempdir");
    // The fixture has to have the shape of a real bundle, not just of a
    // directory, because it builds its payload THROUGH the resolver and
    // the macOS answer climbs a `..`. `packaged_bundle_exe_dir` is that
    // shape and asserts the containment it depends on, on every host.
    let bundle_exe_dir = packaged_bundle_exe_dir(root.path());
    let exe_dir = bundle_exe_dir.as_path();
    assert_eq!(packaged_app_root(exe_dir), None);
    assert_eq!(packaged_node_executable(exe_dir), None);

    let app = packaged_payload_root(exe_dir).join("app");
    let standalone = app.join(".next").join("standalone");
    fs::create_dir_all(&standalone).expect("mkdir app");
    fs::write(standalone.join("server.js"), b"// server").expect("server.js");
    assert_eq!(packaged_app_root(exe_dir), Some(app));

    let runtime = packaged_payload_root(exe_dir).join("runtime").join("node");
    fs::create_dir_all(&runtime).expect("mkdir runtime");
    let node = runtime.join(if cfg!(windows) { "node.exe" } else { "node" });
    fs::write(&node, b"MZ").expect("node");
    assert_eq!(packaged_node_executable(exe_dir), Some(node));
}

/// The macOS bundle layout, asserted on whatever host runs the suite.
///
/// This is the whole macOS packaging blocker in one assertion: a .app puts
/// its executable in `Contents/MacOS` and its resources in
/// `Contents/Resources`, so joining `resources` to the executable's own
/// directory names `Contents/MacOS/resources` — a path the bundler never
/// writes. Every packaged probe hung off that join, so the app booted with
/// no payload and no Node.
#[test]
fn the_macos_payload_root_climbs_out_of_contents_macos() {
    let exe_dir = Path::new("/Applications/Codevalanche.app/Contents/MacOS");
    assert_eq!(
        packaged_payload_root_for(exe_dir, true),
        exe_dir.join("..").join("Resources").join("resources"),
    );
    // Same shape Tauri's own resource_dir resolves, once the payload map's
    // `resources/` prefix is applied on top of it.
    assert_ne!(
        packaged_payload_root_for(exe_dir, true),
        exe_dir.join("resources"),
    );
    // And the non-macOS answer is byte-for-byte what shipped.
    assert_eq!(
        packaged_payload_root_for(exe_dir, false),
        exe_dir.join("resources"),
    );
}

/// The two filesystem fixtures above build their payload THROUGH the
/// resolver, so on a Mac the resolver's `..` is applied to their tempdir.
/// This pins the containment property they depend on, from any host, by
/// calling `packaged_bundle_exe_dir` - the same function the fixtures
/// call - on two real tempdirs and resolving the macOS answer lexically.
///
/// The shape they used at first — the tempdir itself as `exe_dir` — is the
/// counter-example asserted below: `<tempdir>/../Resources/resources`
/// leaves the tempdir entirely AND collapses to the SAME absolute path for
/// every tempdir, so the two tests (which cargo runs on parallel threads)
/// would write one shared directory — one as a file, one as a directory —
/// and whichever lost would panic. Worse, `TempDir::drop` removes only the
/// tempdir, so the leaked `$TMPDIR/Resources` would poison every later run.
///
/// What this does NOT guard: a future fixture that bypasses
/// `packaged_bundle_exe_dir` and hands the resolver its tempdir directly.
/// Nothing evaluated on Windows can catch that, which is why the shape
/// lives in one function with its own assertion rather than in each test.
#[test]
fn the_layout_fixtures_stay_inside_their_own_tempdir_on_macos() {
    let first_root = tempfile::tempdir().expect("tempdir");
    let second_root = tempfile::tempdir().expect("tempdir");

    // The shape the fixtures use now, built by the function they use:
    // contained, and unique per tempdir.
    let mut contained_roots = Vec::new();
    for root in [first_root.path(), second_root.path()] {
        let contained = lexically_resolve(&packaged_payload_root_for(
            &packaged_bundle_exe_dir(root),
            true,
        ));
        assert!(
            contained.starts_with(root),
            "{contained:?} escaped {root:?}"
        );
        contained_roots.push(contained);
    }
    assert_ne!(contained_roots[0], contained_roots[1]);

    // The shape that must never come back, on the same two tempdirs:
    // outside both, and identical for both.
    let escaped_first = lexically_resolve(&packaged_payload_root_for(first_root.path(), true));
    let escaped_second = lexically_resolve(&packaged_payload_root_for(second_root.path(), true));
    assert!(!escaped_first.starts_with(first_root.path()));
    assert_eq!(
        escaped_first, escaped_second,
        "every tempdir collapsing to one path is the collision this guards",
    );
}
/// The empty paths of boot injection: no store, and a store with no key
/// material to open it. Both must inject NOTHING and refuse to invent —
/// the crypto paths themselves are proven in `secrets_custody`.
#[test]
fn boot_secret_injection_resolves_to_nothing_on_a_profile_without_secrets() {
    let profile = tempfile::tempdir().expect("tempdir");
    // No store at all: a fresh install.
    assert!(resolve_boot_secret_environment(profile.path()).is_empty());

    // A store present but no Local State: custody refuses, nothing boards,
    // and the boot must not have minted key material as a side effect.
    let auth = profile.path().join("auth");
    fs::create_dir_all(&auth).expect("auth dir");
    fs::write(
        auth.join("creator-desktop-secrets.json"),
        br#"{"version":1,"secrets":{"anthropic":{"encryptedBase64":"djEw","createdAt":null}}}"#,
    )
    .expect("store");
    assert!(resolve_boot_secret_environment(profile.path()).is_empty());
    assert!(
        !profile.path().join("Local State").exists(),
        "boot injection minted key material; reads must never mint"
    );
}

/// The session HMAC protects the local-owner identity cookie. A second OS
/// user who can read it can mint that identity, so the file and its parent
/// must satisfy the same owner-only boundary as provider credentials.
#[test]
fn the_persisted_session_secret_is_owner_only() {
    let profile = tempfile::tempdir().expect("tempdir");
    let secret = read_or_create_session_secret(profile.path()).expect("session secret");
    assert!(secret.len() >= 32);

    let auth = profile.path().join("auth");
    let secret_path = auth.join("codevalanche-session-secret");

    #[cfg(windows)]
    {
        let sid = crate::commands::authorities::private_acl::CurrentUserSid::open()
            .expect("current user sid");
        let directory = crate::commands::authorities::private_acl::inspect_path(&auth)
            .expect("inspect auth directory");
        let file = crate::commands::authorities::private_acl::inspect_path(&secret_path)
            .expect("inspect session secret");
        assert!(
            crate::commands::authorities::private_acl::is_owner_only(&directory, &sid.text, true,),
            "auth directory retained access for another principal: {directory:?}",
        );
        assert!(
            crate::commands::authorities::private_acl::is_owner_only(&file, &sid.text, false,),
            "session secret retained access for another principal: {file:?}",
        );
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            fs::metadata(&auth)
                .expect("auth metadata")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&secret_path)
                .expect("session secret metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600,
        );
    }
}

#[test]
fn a_pre_rename_session_secret_remains_the_install_authority() {
    let profile = tempfile::tempdir().expect("tempdir");
    let auth = profile.path().join("auth");
    fs::create_dir_all(&auth).expect("auth dir");
    crate::commands::authorities::private_acl::secure_private_path(&auth, true)
        .expect("secure auth");
    let legacy_path = auth.join("creator-session-secret");
    let legacy_secret = "0123456789abcdef0123456789abcdef";
    fs::write(&legacy_path, format!("{legacy_secret}\n")).expect("legacy secret");
    crate::commands::authorities::private_acl::secure_private_path(&legacy_path, false)
        .expect("secure legacy secret");

    assert_eq!(
        read_or_create_session_secret(profile.path()).expect("session secret"),
        legacy_secret,
    );
    assert!(
        !auth.join("codevalanche-session-secret").exists(),
        "reading the old authority must not silently mint a second authority",
    );
}

/// Writes `contents` as a session-secret file left behind by an earlier start
/// that died (power cut, crash) between the exclusive create and the write.
fn leave_abandoned_secret(path: &Path, contents: &str) {
    fs::write(path, contents).expect("leftover secret");
    crate::commands::authorities::private_acl::secure_private_path(path, false)
        .expect("secure leftover");
    let an_hour_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
    fs::File::options()
        .write(true)
        .open(path)
        .and_then(|file| file.set_modified(an_hour_ago))
        .expect("age leftover");
}

/// The exclusive create and the write of the session secret are two steps. A
/// power cut between them leaves an empty (or short) file, which was read as
/// "another launch is still writing it" forever: every later start failed with
/// `session_secret_read_failed:pending` and the app never opened again (and,
/// after an update, two such failures rolled the update back for nothing).
#[test]
fn an_empty_session_secret_left_by_a_crash_does_not_block_every_later_start() {
    for leftover in ["", "\n", "   ", "0123abc"] {
        let profile = tempfile::tempdir().expect("tempdir");
        let auth = profile.path().join("auth");
        fs::create_dir_all(&auth).expect("auth dir");
        crate::commands::authorities::private_acl::secure_private_path(&auth, true)
            .expect("secure auth");
        leave_abandoned_secret(&auth.join("codevalanche-session-secret"), leftover);

        let started = Instant::now();
        let secret = read_or_create_session_secret(profile.path())
            .unwrap_or_else(|error| panic!("{leftover:?}: the next start failed: {error}"));
        assert!(secret.len() >= 32, "{leftover:?}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{leftover:?}: a file abandoned long ago is not waited on"
        );
        assert_eq!(
            read_or_create_session_secret(profile.path()).expect("the start after"),
            secret,
            "{leftover:?}: the new secret is the install's authority from now on"
        );
    }
}

/// The same crash in a build from before the rename left a short
/// `creator-session-secret`: it must not block the start either, and is
/// replaced by a new canonical secret rather than read forever.
#[test]
fn an_empty_pre_rename_session_secret_does_not_block_the_start() {
    let profile = tempfile::tempdir().expect("tempdir");
    let auth = profile.path().join("auth");
    fs::create_dir_all(&auth).expect("auth dir");
    crate::commands::authorities::private_acl::secure_private_path(&auth, true)
        .expect("secure auth");
    leave_abandoned_secret(&auth.join("creator-session-secret"), "");

    let secret = read_or_create_session_secret(profile.path()).expect("start after the crash");
    assert!(secret.len() >= 32);
    assert_eq!(
        fs::read_to_string(auth.join("codevalanche-session-secret"))
            .expect("canonical secret")
            .trim(),
        secret
    );
    assert_eq!(
        read_or_create_session_secret(profile.path()).expect("the start after"),
        secret
    );
}

/// A secret that is being written right now (created a moment ago, not yet
/// filled) is still waited for, never taken over.
#[test]
fn a_session_secret_being_written_right_now_is_waited_for_not_replaced() {
    let profile = tempfile::tempdir().expect("tempdir");
    let auth = profile.path().join("auth");
    fs::create_dir_all(&auth).expect("auth dir");
    crate::commands::authorities::private_acl::secure_private_path(&auth, true)
        .expect("secure auth");
    let path = auth.join("codevalanche-session-secret");
    fs::write(&path, "").expect("fresh empty secret");
    crate::commands::authorities::private_acl::secure_private_path(&path, false)
        .expect("secure fresh secret");
    let writer_secret = "fedcba9876543210fedcba9876543210";
    let writer = {
        let path = path.clone();
        std::thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            fs::write(&path, format!("{writer_secret}\n")).expect("the writer finishes");
        })
    };
    assert_eq!(
        read_or_create_session_secret(profile.path()).expect("waits for the writer"),
        writer_secret
    );
    writer.join().expect("writer");
}

#[test]
fn simultaneous_launches_reuse_the_same_session_secret() {
    for attempt in 0..16 {
        let profile = Arc::new(tempfile::tempdir().expect("tempdir"));
        let auth = profile.path().join("auth");
        fs::create_dir_all(&auth).expect("auth");
        crate::commands::authorities::private_acl::secure_private_path(&auth, true)
            .expect("secure auth");
        let barrier = Arc::new(Barrier::new(8));
        let workers = (0..8)
            .map(|_| {
                let profile = Arc::clone(&profile);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    read_or_create_session_secret(profile.path())
                })
            })
            .collect::<Vec<_>>();
        let mut secrets = std::collections::BTreeSet::new();
        for worker in workers {
            secrets.insert(
                worker
                    .join()
                    .expect("launch panicked")
                    .expect("session secret"),
            );
        }
        assert_eq!(
            secrets.len(),
            1,
            "launches chose different secrets on attempt {attempt}: {secrets:?}"
        );
    }
}

/// A directory named like the server file must not satisfy the probe: the
/// resolver hands this path to a spawn, so only a real file counts.
#[test]
fn a_directory_where_the_server_file_should_be_is_not_an_app_root() {
    let root = tempfile::tempdir().expect("tempdir");
    // Same containment reason as
    // `the_packaged_layout_is_found_beside_the_executable`: on macOS the
    // resolver climbs out of `Contents/MacOS`, so the fixture must supply
    // that directory or the `..` escapes the tempdir and this test and
    // that one write the same absolute path from two threads.
    let exe_dir = packaged_bundle_exe_dir(root.path());
    let fake = packaged_payload_root(&exe_dir)
        .join("app")
        .join(".next")
        .join("standalone")
        .join("server.js");
    fs::create_dir_all(&fake).expect("mkdir fake");
    assert_eq!(packaged_app_root(&exe_dir), None);
}

/// A one-shot server that reads the request, then answers 200 with an
/// optional proof computed from the challenge it was sent.
fn health_answering(secret: Option<&'static str>) -> (u16, thread::JoinHandle<()>) {
    use std::io::{BufRead, BufReader};
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        let mut challenge = String::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case(HEALTH_CHALLENGE_HEADER) {
                    challenge = value.trim().to_owned();
                }
            }
        }
        let proof = secret
            .map(|key| format!("{HEALTH_PROOF_HEADER}: {}\r\n", health_proof(key, &challenge)))
            .unwrap_or_default();
        let mut socket = socket;
        let _ = write!(
            socket,
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n{proof}content-length: 2\r\n\r\n{{}}"
        );
    });
    (port, server)
}

#[test]
fn a_port_answering_without_the_proof_is_not_our_sidecar() {
    // Security review 1.1.17, finding 1: a squatter answering 200 must not be
    // treated as ready, or the launch token and session cookie go to it.
    let (port, server) = health_answering(None);
    let plan = ReadinessPlan::new(port, READINESS_TIMEOUT, READINESS_INTERVAL)
        .unwrap()
        .with_proof_key(&"a".repeat(64));
    let outcome = probe_health(&plan);
    server.join().unwrap();
    assert_eq!(outcome, Err("health_proof_missing".to_owned()));
}

#[test]
fn a_port_answering_with_a_proof_for_another_secret_is_refused() {
    let (port, server) = health_answering(Some("not-the-admission-secret"));
    let plan = ReadinessPlan::new(port, READINESS_TIMEOUT, READINESS_INTERVAL)
        .unwrap()
        .with_proof_key(&"a".repeat(64));
    let outcome = probe_health(&plan);
    server.join().unwrap();
    assert_eq!(outcome, Err("health_proof_missing".to_owned()));
}

#[test]
fn our_sidecar_proves_it_knows_the_admission_secret() {
    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let (port, server) = health_answering(Some(SECRET));
    let plan = ReadinessPlan::new(port, READINESS_TIMEOUT, READINESS_INTERVAL)
        .unwrap()
        .with_proof_key(SECRET);
    let outcome = probe_health(&plan);
    server.join().unwrap();
    assert_eq!(outcome, Ok(200));
}
