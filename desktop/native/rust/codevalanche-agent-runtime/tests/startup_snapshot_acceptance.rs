//! Explicit acceptance probe on an owned copy of Maintainer's journal. Never a live profile.
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

#[test]
#[ignore = "manual real-data-copy acceptance; requires explicit CV1127_STARTUP_FIXTURE"]
fn v1127_owned_real_data_snapshot_startup_acceptance() {
    let root =
        PathBuf::from(std::env::var_os("CV1127_STARTUP_FIXTURE").expect("explicit owned fixture"));
    let root = root.canonicalize().unwrap();
    let text = root.to_string_lossy().to_ascii_lowercase();
    assert!(
        text.starts_with(r"\\?\c:\temp\codevalanche1126-boot-")
            || text.starts_with(r"c:\temp\codevalanche1126-boot-"),
        "only the existing private owned clone is accepted"
    );
    assert!(!text.contains("appdata"));
    let config = JournalConfig {
        root_dir: root.clone(),
        owner_id: "v1127-owned-startup-acceptance".into(),
        external_key: None,
        created_at: "2026-11-05T00:00:00.000Z".into(),
    };
    let cold = Instant::now();
    let first = RuntimeStore::open(config.clone())
        .expect("full verified baseline with snapshot generation");
    let cold_ms = cold.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(
        first.runtime_truth().unwrap()["verification"]["verified"],
        true
    );
    let snapshot = root.join("events.state-snapshot.json");
    let truth = first.runtime_truth().unwrap();
    eprintln!("v1127_acceptance cold_with_snapshot_generation_ms={cold_ms:.3} snapshot_exists={} snapshot_bytes={} cache_state={} raw_bytes={} compressed_bytes={}",snapshot.is_file(),snapshot.metadata().map(|m|m.len()).unwrap_or(0), truth["snapshotCache"]["state"].as_str().unwrap_or("missing"), truth["snapshotCache"]["rawBytes"].as_u64().unwrap_or(0), truth["snapshotCache"]["compressedBytes"].as_u64().unwrap_or(0));
    assert!(
        snapshot.is_file(),
        "snapshot refused or too large; acceleration not established"
    );
    // Compare calculated state in memory only; assertion failures must never
    // print personal journal fields or projection contents into test logs.
    let expected_runs: Vec<String> = first
        .list_runs_for_wire()
        .unwrap()
        .iter()
        .map(|projection| projection.json_stringify())
        .collect();
    let expected_scopes = first.run_summary_scopes().unwrap();
    first
        .drain_for_shutdown()
        .expect("baseline drain preserves ACK");
    drop(first);
    let warm = Instant::now();
    let cached = RuntimeStore::open_for_desktop(config).expect("authenticated snapshot plus tail");
    let warm_ms = warm.elapsed().as_secs_f64() * 1000.0;
    let truth = cached.runtime_truth().unwrap();
    assert_eq!(
        truth["verification"]["verified"], false,
        "do not call a synchronous full replay a warm snapshot"
    );
    assert!(
        cached.last_committed_head().is_err(),
        "effects stay refused before full verification"
    );
    let actual_runs: Vec<String> = cached
        .list_runs_for_wire()
        .unwrap()
        .iter()
        .map(|projection| projection.json_stringify())
        .collect();
    assert!(
        actual_runs == expected_runs,
        "snapshot projections differ from verified replay"
    );
    assert!(
        cached.run_summary_scopes().unwrap() == expected_scopes,
        "snapshot scopes differ from verified replay"
    );
    eprintln!(
        "v1127_acceptance snapshot_open_ms={warm_ms:.3} state={} total_events={} calculated_state_matches=true",
        truth["verification"]["state"], truth["verification"]["totalCount"]
    );
    let visible = Instant::now();
    cached
        .start_background_verification()
        .expect("explicitly after simulated visible-frame boundary");
    loop {
        let truth = cached.runtime_truth().unwrap();
        match truth["verification"]["state"].as_str().unwrap_or("") {
            "clean" => break,
            "failed" | "cancelled" => {
                panic!("background verification failed; see safe diagnostics")
            }
            _ => {}
        }
        assert!(
            visible.elapsed() < Duration::from_secs(180),
            "full verification did not finish"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let verification_ms = visible.elapsed().as_secs_f64() * 1000.0;
    assert!(cached.last_committed_head().is_ok());
    cached.drain_for_shutdown().expect("final drain");
    eprintln!("v1127_acceptance full_background_verification_ms={verification_ms:.3} target_under_5000_met={}",warm_ms<5000.0);
    assert!(
        warm_ms < 5000.0,
        "actual calculated-state opening is not under5s"
    );
}
