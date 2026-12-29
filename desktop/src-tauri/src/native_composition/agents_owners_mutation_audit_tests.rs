//! The observation window says what this run's diff showed and whether any
//! peer could have written beside it, never that this run authored the bytes.
use super::*;

const DIFF: &str = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
const START: &str = "2026-10-29T10:00:00.000Z";
const NOW: &str = "2026-10-29T10:05:00.000Z";

fn mode() -> Value {
    json!({"native":{"permissionMode":"acceptEdits"},"value":"acceptEdits","contractId":"claude-code"})
}
fn root_ref(dir: &Path) -> String {
    format!("local:{}", dir.display())
}
fn summary(run_id: &str, dir: &Path, started_at: &str, last_ts: &str, terminal: bool) -> RunSummary {
    RunSummary {
        run_id: run_id.into(),
        started_at: Some(started_at.into()),
        workspace_id: Some("w".into()),
        workspace_root_ref: Some(root_ref(dir)),
        last_ts: Some(last_ts.into()),
        terminal,
    }
}
fn options(summaries: Option<Vec<RunSummary>>, liveness: Option<WorkerLiveness>, execution_mode: Option<Value>) -> ObservationOptions {
    ObservationOptions {
        run_id: "run_1".into(),
        workspace_id: "w".into(),
        execution_mode,
        read_summary_snapshot: Arc::new(move || {
            summaries.clone().map(|summaries| SummarySnapshot { verified: true, total_runs: summaries.len(), summaries })
        }),
        is_run_worker_active: liveness,
        now: Some(Arc::new(|| NOW.to_owned())),
    }
}
fn own(dir: &Path) -> RunSummary {
    summary("run_1", dir, START, NOW, false)
}
fn observe(dir: &Path, peers: Vec<RunSummary>, liveness: Option<WorkerLiveness>) -> Observation {
    let mut summaries = vec![own(dir)];
    summaries.extend(peers);
    Observation::begin("run_1", "w", dir, options(Some(summaries), liveness, Some(mode())))
}
fn diff(content: &str) -> Value {
    json!({"artifactId":"diff_external_agent","format":"unified_diff","content":content})
}
fn sha(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}

#[test]
fn an_exclusive_window_matches_the_incumbent_record_byte_for_byte_and_leaves_undo_available() {
    let dir = tempfile::tempdir().unwrap();
    let mut observation = observe(dir.path(), vec![], None);
    let audit = observation.read_audit(&diff(DIFF)).unwrap();
    let expected = format!(
        "{{\"format\":\"codevalanche.native_workspace_observation.v1\",\"artifactId\":\"native-observation:run_1\",\"workspaceId\":\"w\",\"executionMode\":{{\"contractId\":\"claude-code\",\"value\":\"acceptEdits\",\"native\":{{\"permissionMode\":\"acceptEdits\"}}}},\"changedPaths\":[\"src/a.ts\"],\"status\":\"captured\",\"diffSha256\":\"{}\"}}",
        sha(DIFF)
    );
    assert_eq!(serde_json::to_string(&audit).unwrap(), expected);
    assert_eq!(observation.undo_unavailable_marker(), None);
}

#[test]
fn no_complete_snapshot_makes_the_overlap_possible_and_undo_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let mut observation = Observation::begin("run_1", "w", dir.path(), options(None, None, Some(mode())));
    let audit = observation.read_audit(&diff(DIFF)).unwrap();
    assert_eq!(
        serde_json::to_string(&audit["overlap"]).unwrap(),
        "{\"concurrent\":\"possible\",\"peerRunIds\":[],\"peerRunIdTotal\":0,\"peerRunIdReturned\":0,\"peerRunIdsTruncated\":false,\"attribution\":\"workspace_observed_not_exclusive\"}"
    );
    assert_eq!(
        serde_json::to_string(&observation.undo_unavailable_marker().unwrap()).unwrap(),
        "{\"format\":\"codevalanche.external_agent.undo_preimage.v1\",\"unrecoverablePaths\":[\"src/a.ts\"],\"files\":[]}"
    );
}

#[test]
fn an_unverified_or_duplicated_snapshot_is_no_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_path_buf();
    let mut unverified = options(None, None, Some(mode()));
    let own_row = own(&path);
    unverified.read_summary_snapshot =
        Arc::new(move || Some(SummarySnapshot { verified: false, total_runs: 1, summaries: vec![own_row.clone()] }));
    let audit = Observation::begin("run_1", "w", dir.path(), unverified).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
    let mut duplicated = options(None, None, Some(mode()));
    let own_row = own(&path);
    duplicated.read_summary_snapshot = Arc::new(move || {
        Some(SummarySnapshot { verified: true, total_runs: 2, summaries: vec![own_row.clone(), own_row.clone()] })
    });
    let audit = Observation::begin("run_1", "w", dir.path(), duplicated).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
}

#[test]
fn a_terminal_peer_in_the_same_or_a_nested_root_during_the_window_is_a_confirmed_peer() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("pkg");
    std::fs::create_dir(&nested).unwrap();
    let peers = vec![
        summary("run_b", dir.path(), "2026-10-29T09:00:00.000Z", "2026-10-29T10:01:00.000Z", true),
        summary("run_a", &nested, "2026-10-29T10:02:00.000Z", "2026-10-29T10:03:00.000Z", true),
    ];
    let mut observation = observe(dir.path(), peers, None);
    let audit = observation.read_audit(&diff(DIFF)).unwrap();
    assert_eq!(
        serde_json::to_string(&audit["overlap"]).unwrap(),
        "{\"concurrent\":true,\"peerRunIds\":[\"run_a\",\"run_b\"],\"peerRunIdTotal\":2,\"peerRunIdReturned\":2,\"peerRunIdsTruncated\":false,\"attribution\":\"workspace_observed_not_exclusive\"}"
    );
    assert!(observation.undo_unavailable_marker().is_some());
}

#[test]
fn more_than_eight_confirmed_peers_are_truncated_in_order() {
    let dir = tempfile::tempdir().unwrap();
    let peers = (0..10)
        .map(|i| summary(&format!("run_p{i}"), dir.path(), START, "2026-10-29T10:01:00.000Z", true))
        .collect();
    let audit = observe(dir.path(), peers, None).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["peerRunIds"].as_array().unwrap().len(), 8);
    assert_eq!(audit["overlap"]["peerRunIds"][0], "run_p0");
    assert_eq!(audit["overlap"]["peerRunIdTotal"], 10);
    assert_eq!(audit["overlap"]["peerRunIdReturned"], 8);
    assert_eq!(audit["overlap"]["peerRunIdsTruncated"], true);
}

#[test]
fn peers_outside_the_window_or_the_workspace_are_excluded() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let peers = vec![
        // Ended before this run started.
        summary("run_old", dir.path(), "2026-10-29T08:00:00.000Z", "2026-10-29T09:00:00.000Z", true),
        // Another root.
        summary("run_elsewhere", other.path(), START, NOW, false),
        // Started after the window closed.
        summary("run_later", dir.path(), "2026-10-29T11:00:00.000Z", "2026-10-29T11:00:00.000Z", false),
    ];
    let mut observation = observe(dir.path(), peers, None);
    let audit = observation.read_audit(&diff(DIFF)).unwrap();
    assert!(audit.get("overlap").is_none());
    assert_eq!(observation.undo_unavailable_marker(), None);
}

#[test]
fn a_live_peer_is_confirmed_an_untold_one_possible_and_an_abandoned_one_excluded() {
    let dir = tempfile::tempdir().unwrap();
    let peer = || vec![summary("run_peer", dir.path(), "2026-10-29T09:00:00.000Z", "2026-10-29T09:30:00.000Z", false)];
    let live: WorkerLiveness = Arc::new(|_| Some(true));
    let audit = observe(dir.path(), peer(), Some(live)).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], true);
    assert_eq!(audit["overlap"]["peerRunIds"], json!(["run_peer"]));
    let audit = observe(dir.path(), peer(), None).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
    let gone: WorkerLiveness = Arc::new(|_| Some(false));
    let audit = observe(dir.path(), peer(), Some(gone)).read_audit(&diff(DIFF)).unwrap();
    assert!(audit.get("overlap").is_none());
}

#[test]
fn a_peer_without_a_resolvable_root_or_workspace_is_possible() {
    let dir = tempfile::tempdir().unwrap();
    let mut peer = summary("run_peer", dir.path(), START, NOW, true);
    peer.workspace_root_ref = Some("local:relative/path".into());
    let audit = observe(dir.path(), vec![peer], None).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
    let mut peer = summary("run_peer", dir.path(), START, NOW, true);
    peer.workspace_id = Some("  ".into());
    let audit = observe(dir.path(), vec![peer], None).read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
}

#[test]
fn an_empty_diff_is_no_changes_without_a_hash_or_an_undo_marker() {
    let dir = tempfile::tempdir().unwrap();
    let mut observation = observe(dir.path(), vec![], None);
    let audit = observation.read_audit(&diff("")).unwrap();
    assert_eq!(audit["status"], "no_changes");
    assert_eq!(audit["changedPaths"], json!([]));
    assert!(audit["diffSha256"].is_null());
    assert_eq!(observation.undo_unavailable_marker(), None);
}

#[test]
fn omitted_created_paths_are_captured_after_the_diff_paths() {
    let dir = tempfile::tempdir().unwrap();
    let mut artifact = diff(DIFF);
    artifact["omittedCreatedPaths"] = json!(["big/new.bin", "src/a.ts", 7]);
    let audit = observe(dir.path(), vec![], None).read_audit(&artifact).unwrap();
    assert_eq!(audit["changedPaths"], json!(["src/a.ts", "big/new.bin"]));
}

#[test]
fn an_undescribable_diff_reads_no_audit_but_still_marks_undo_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let mut unavailable = diff(DIFF);
    unavailable["unavailable"] = json!(true);
    let mut observation = observe(dir.path(), vec![], None);
    assert_eq!(observation.read_audit(&unavailable), None);
    assert!(observation.undo_unavailable_marker().is_some());
    // Sticky: the next readable diff is still "possible".
    let audit = observation.read_audit(&diff(DIFF)).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");

    let escaping = "diff --git a/../x b/../x\n--- a/../x\n+++ b/../x\n@@ -1 +1 @@\n-a\n+b\n";
    assert_eq!(observe(dir.path(), vec![], None).read_audit(&diff(escaping)), None);
    let summaries = Some(vec![own(dir.path())]);
    assert_eq!(Observation::begin("run_1", "w", dir.path(), options(summaries, None, None)).read_audit(&diff(DIFF)), None);
    let mut mismatched = options(Some(vec![own(dir.path())]), None, Some(mode()));
    mismatched.run_id = "run_other".into();
    assert_eq!(Observation::begin("run_1", "w", dir.path(), mismatched).read_audit(&diff(DIFF)), None);
}

#[test]
fn unfiltered_created_files_make_the_overlap_possible() {
    let dir = tempfile::tempdir().unwrap();
    let mut artifact = diff(DIFF);
    artifact["createdFilesUnfiltered"] = json!(true);
    let audit = observe(dir.path(), vec![], None).read_audit(&artifact).unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
}

#[test]
fn a_run_whose_index_scope_changed_or_points_elsewhere_is_possible() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let mut elsewhere = own(other.path());
    elsewhere.run_id = "run_1".into();
    let audit = Observation::begin("run_1", "w", dir.path(), options(Some(vec![elsewhere]), None, Some(mode())))
        .read_audit(&diff(DIFF))
        .unwrap();
    assert_eq!(audit["overlap"]["concurrent"], "possible");
    let missing = Observation::begin("run_1", "w", dir.path(), options(Some(vec![]), None, Some(mode())))
        .read_audit(&diff(DIFF))
        .unwrap();
    assert_eq!(missing["overlap"]["concurrent"], "possible");
}

#[test]
fn native_permission_is_normalized_in_its_declared_key_order() {
    assert_eq!(
        serde_json::to_string(&normalize_native_permission(&mode()).unwrap()).unwrap(),
        "{\"contractId\":\"claude-code\",\"value\":\"acceptEdits\",\"native\":{\"permissionMode\":\"acceptEdits\"}}"
    );
    let codex = json!({"contractId":"codex","value":":workspace","native":{"permissions":":workspace","extra":1}});
    assert_eq!(
        normalize_native_permission(&codex).unwrap(),
        json!({"contractId":"codex","value":":workspace","native":{"permissions":":workspace"}})
    );
    for refused in [
        json!({"contractId":"zcode","value":"turbo","native":{"mode":"turbo"}}),
        json!({"contractId":"codex","value":" x","native":{"permissions":" x"}}),
        json!({"contractId":"codex","value":"x","native":{"permissions":"y"}}),
        json!({"contractId":"gemini-cli","value":"-bad","native":{"approvalMode":"-bad"}}),
        json!({"contractId":"other","value":"x","native":{}}),
        json!(null),
    ] {
        assert_eq!(normalize_native_permission(&refused), None, "{refused}");
    }
    assert!(normalize_native_permission(&json!({"contractId":"zcode","value":"codevalanche:harness-default","native":{"mode":"codevalanche:harness-default"}})).is_some());
    assert!(normalize_native_permission(&json!({"contractId":"gemini-cli","value":"auto_edit","native":{"approvalMode":"auto_edit"}})).is_some());
}

#[test]
fn windows_are_kept_by_run_id_until_forgotten() {
    let dir = tempfile::tempdir().unwrap();
    let mut opts = options(Some(vec![own(dir.path())]), None, Some(mode()));
    opts.run_id = "run_registry".into();
    let mut row = own(dir.path());
    row.run_id = "run_registry".into();
    opts.read_summary_snapshot = Arc::new(move || Some(SummarySnapshot { verified: true, total_runs: 1, summaries: vec![row.clone()] }));
    assert_eq!(read_audit("run_registry", &diff(DIFF)), None);
    begin("run_registry", "w", dir.path(), opts);
    let audit = read_audit("run_registry", &diff(DIFF)).unwrap();
    assert_eq!(audit["artifactId"], "native-observation:run_registry");
    assert!(audit.get("overlap").is_none());
    assert_eq!(undo_unavailable_marker("run_registry"), None);
    forget("run_registry");
    assert_eq!(read_audit("run_registry", &diff(DIFF)), None);
    // Without a bound runtime no window opens at read time.
    assert_eq!(read_audit_native("run_unbound", "w", dir.path(), &diff(DIFF)), None);
}

#[test]
fn the_summary_row_reads_the_store_shape() {
    let row = json!({"runId":"run_1","lastTs":NOW,"terminal":true,"startedAt":START,"workspaceId":"w","workspaceRootRef":"local:/tmp/x"});
    let summary = RunSummary::from_value(&row).unwrap();
    assert!(summary.terminal);
    assert_eq!(summary.workspace_root_ref.as_deref(), Some("local:/tmp/x"));
    assert_eq!(RunSummary::from_value(&json!({"runId":null})), None);
    assert_eq!(read_timestamp("2026-10-29T10:00:00.123Z"), Some(1_793_268_000_123));
    assert_eq!(read_timestamp("not a date"), None);
}

#[path = "frozen_mutation_audit_tests.rs"]
mod frozen_answers;
