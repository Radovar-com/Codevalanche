//! Pause the actual proxy's single-thread executor in a child test process.
//! The diagnostic uses a capacity-one signal, never a request or credential.
use super::*;
use std::time::{Duration, Instant};
use crate::proxy::http_ingress::live_state::{LiveStateRegister, LEASE};

const TEST: &str = "proxy::engine_link_tests::stopped_listener_and_expired_publisher_are_distinct_and_recover";
const CHILD: &str = "P28_ENGINE_CHILD";

#[test]
fn stopped_listener_and_expired_publisher_are_distinct_and_recover() {
    if let Some(dir) = std::env::var_os(CHILD) {
        let root = std::path::Path::new(&dir);
        crate::server_error_journal::install(root, crate::server_error_journal::crash_box::start(root));
        exercise();
        crate::server_error_journal::crash_box::end_session();
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", TEST, "--nocapture"])
        .env(CHILD, root.path())
        .env("APPDATA", root.path())
        .env("LOCALAPPDATA", root.path())
        .current_dir(root.path())
        .output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let mut reports = Vec::new();
    for entry in std::fs::read_dir(root.path().join("logs/crash-box")).unwrap() {
        let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        assert!(!text.contains("private") && !text.contains("127.0.0.1"));
        let report: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(report["detail"]["silentMs"].as_u64().unwrap() >= 15000);
        assert!(report["detail"]["silentMs"].as_u64().unwrap() < 60_000, "paused time counted");
        reports.push(format!("{}:{}", report["reason"].as_str().unwrap(), report["detail"]["stage"].as_str().unwrap()));
    }
    reports.sort();
    assert_eq!(reports, [
        "engine_link_recovered:listener",
        "engine_link_recovered:publisher",
        "engine_link_stall:listener",
        "engine_link_stall:listener_closed",
        "engine_link_stall:publisher",
    ]);
}

fn exercise() {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let ctx = Arc::new(tests::context());
    let register = Arc::new(LiveStateRegister::default());
    let (shutdown, stop) = watch::channel(false);
    let (mut link, rx) = EngineLink::new(&register, stop.clone());
    let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let server = runtime.spawn(accept_loop(listener, ctx, stop, rx));
    let start = Instant::now();
    let tick = |s| start + Duration::from_secs(s);
    // The listener must consume the ping. No waits based on machine speed.
    let serve = |link: &EngineLink| runtime.block_on(async {
        drop(tokio::time::timeout(Duration::from_secs(5), link.ping.reserve()).await.unwrap().unwrap());
    });

    link.observe(tick(0), true);
    serve(&link);
    // Outside block_on, a current-thread runtime really does not run.
    for n in 1..=9 {
        link.observe(tick(n * 3), true);
    }
    assert_eq!(link.ping.capacity(), 0);
    link.observe(tick(28), false);
    link.observe(tick(29), true);
    serve(&link);
    link.observe(tick(30), true);
    serve(&link);

    // Keep serving while the native engine's existing publisher goes silent.
    register.begin_generation_at("private-generation", tick(30));
    publish(&register, tick(30), 1, 0);
    for n in 11..=20 {
        link.observe(tick(n * 3), true);
        serve(&link);
    }
    assert_eq!(register.publisher_expired(tick(30) + LEASE), Some(true));
    publish(&register, tick(63), 2, 33000);
    link.observe(tick(63), true);
    serve(&link);
    // No repeats, no false accusations while paused, hidden or shutting down.
    link.observe(tick(64), true);
    link.observe(tick(3600), true);
    for n in 1..=12 {
        link.observe(tick(3600 + n * 3), false);
    }
    // Let the client lose the listener without a requested shutdown.
    // Even after a long suspended interval report just once.
    server.abort();
    assert!(runtime.block_on(server).unwrap_err().is_cancelled());
    for n in 13..=22 {
        link.observe(tick(3600 + n * 3), true);
    }
    link.observe(tick(5000), false);
    for n in 1..=12 {
        link.observe(tick(7000 + n * 3), true);
    }
    shutdown.send(true).unwrap();
    for n in 13..=24 {
        link.observe(tick(7000 + n * 3), true);
    }
}

fn publish(register: &LiveStateRegister, now: Instant, seq: u64, sent: u64) {
    for kind in ["liveStateFence", "liveStateSettle"] {
        let mut msg = serde_json::json!({"kind":kind, "protocolVersion":1, "generation":"private-generation",
            "pid":7, "key":"icuProfile", "seq":seq});
        if kind == "liveStateSettle" {
            msg["value"] = serde_json::json!({"private": "do not record"});
            msg["sentAtMs"] = sent.into();
        }
        let (status, body) = register.apply(&msg, now);
        assert_eq!(status, 200, "{body}");
    }
}

#[test]
fn overlapping_engine_failures_recover_only_with_independent_evidence() {
    const CHILD: &str = "P28_DUAL_CHILD";
    if let Some(dir) = std::env::var_os(CHILD) {
        let root = std::path::Path::new(&dir);
        let boxes = root.join("logs/crash-box");
        crate::server_error_journal::install(root, crate::server_error_journal::crash_box::start(root));
        let register = Arc::new(LiveStateRegister::default());
        let (_shutdown, stop) = watch::channel(false);
        let (mut link, mut rx) = EngineLink::new(&register, stop);
        let now = Instant::now();
        register.begin_generation_at("private-generation", now);
        publish(&register, now, 1, 0);
        // Keep a ping pending while the publisher lease expires.
        for n in 0..=15 { link.observe(now + Duration::from_secs(n * 3), true); }
        let count = || std::fs::read_dir(&boxes).unwrap().count();
        assert_eq!(count(), 2, "one stalled channel hid the other");
        rx.try_recv().unwrap();
        link.observe(now + Duration::from_secs(48), true);
        assert_eq!(count(), 3, "the listener alone replied");
        register.end_generation("private-generation");
        let later = now + Duration::from_secs(51);
        rx.try_recv().unwrap();
        link.observe(later, true);
        register.begin_generation_at("private-generation", later);
        rx.try_recv().unwrap();
        link.observe(later + Duration::from_secs(3), true);
        assert_eq!(count(), 3, "an empty generation cannot prove publisher recovery");
        publish(&register, later + Duration::from_secs(6), 1, 6000);
        rx.try_recv().unwrap();
        link.observe(later + Duration::from_secs(6), true);
        assert_eq!(count(), 4);
        crate::server_error_journal::crash_box::end_session();
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "proxy::engine_link_tests::overlapping_engine_failures_recover_only_with_independent_evidence", "--nocapture"])
        .env(CHILD, root.path())
        .env("APPDATA", root.path())
        .env("LOCALAPPDATA", root.path())
        .current_dir(root.path())
        .output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let mut reports = Vec::new();
    for entry in std::fs::read_dir(root.path().join("logs/crash-box")).unwrap() {
        let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        assert!(!text.contains("private"));
        let report: serde_json::Value = serde_json::from_str(&text).unwrap();
        reports.push(format!("{}:{}", report["reason"].as_str().unwrap(), report["detail"]["stage"].as_str().unwrap()));
    }
    reports.sort();
    assert_eq!(reports, [
        "engine_link_recovered:listener",
        "engine_link_recovered:publisher",
        "engine_link_stall:listener",
        "engine_link_stall:publisher",
    ]);
}
