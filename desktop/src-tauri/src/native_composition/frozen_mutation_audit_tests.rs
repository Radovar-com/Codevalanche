//! Replays tests/fixtures/fn3-agent-runtime/mutation-audit-node.json: which files a turn is said to have
//! changed, who else could have, and whether undo stays possible.
use super::*;

#[test]
fn every_frozen_window_is_told_the_same() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/mutation-audit-node.json")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let nested = dir.path().join("pkg");
    std::fs::create_dir(&nested).unwrap();
    let here = |run: &str, started: &str, last: &str, terminal: bool| summary(run, dir.path(), started, last, terminal);
    let ended = "2026-10-29T10:01:00.000Z";
    let silent = || vec![here("run_peer", "2026-10-29T09:00:00.000Z", "2026-10-29T09:30:00.000Z", false)];
    let cases = fixture["cases"].as_object().unwrap();
    for (name, recorded) in cases {
        let mut artifact = diff(if name == "empty" { "" } else { DIFF });
        let mut execution_mode = Some(mode());
        let mut liveness: Option<WorkerLiveness> = None;
        let mut peers = vec![];
        match name.as_str() {
            "exclusive" | "no_snapshot" | "empty" => {}
            "confirmed" => {
                peers = vec![
                    here("run_b", "2026-10-29T09:00:00.000Z", ended, true),
                    summary("run_a", &nested, "2026-10-29T10:02:00.000Z", "2026-10-29T10:03:00.000Z", true),
                ]
            }
            "truncated" => peers = (0..10).map(|index| here(&format!("run_p{index}"), START, ended, true)).collect(),
            "excluded" => {
                peers = vec![
                    here("run_old", "2026-10-29T08:00:00.000Z", "2026-10-29T09:00:00.000Z", true),
                    summary("run_elsewhere", elsewhere.path(), START, NOW, false),
                    here("run_later", "2026-10-29T11:00:00.000Z", "2026-10-29T11:00:00.000Z", false),
                ]
            }
            "live_peer" | "untold_peer" | "abandoned_peer" => {
                peers = silent();
                liveness = match name.as_str() {
                    "live_peer" => Some(Arc::new(|_| Some(true))),
                    "abandoned_peer" => Some(Arc::new(|_| Some(false))),
                    _ => None,
                };
            }
            "omitted" => artifact["omittedCreatedPaths"] = json!(["big/new.bin", "src/a.ts", 7]),
            "unavailable" => artifact["unavailable"] = json!(true),
            "unfiltered" => artifact["createdFilesUnfiltered"] = json!(true),
            "no_mode" => execution_mode = None,
            other => panic!("{other}"),
        }
        peers.insert(0, own(dir.path()));
        let summaries = (name != "no_snapshot").then_some(peers);
        let mut observation = Observation::begin("run_1", "w", dir.path(), options(summaries, liveness, execution_mode));
        let audit = observation.read_audit(&artifact);
        let native = json!({"audit": audit, "marker": observation.undo_unavailable_marker()});
        assert_eq!(native.to_string(), recorded.as_str().unwrap(), "{name}");
    }
    assert_eq!(cases.len(), 13);
}
