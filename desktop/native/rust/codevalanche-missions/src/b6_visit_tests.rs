//! §5b.7 / T16 (mandate "ordinea mesajelor", 5 Dec 2026): "what changed
//! while I was away", from a persisted visit marker, with no model call.
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, WS};
use crate::*;

fn kinds(view: &Value) -> Vec<(String, String)> {
    view["changes"].as_array().unwrap().iter()
        .map(|c| (c["kind"].as_str().unwrap().to_owned(), c["identity"].as_str().unwrap().to_owned())).collect()
}

#[test]
fn b6_the_return_line_names_the_decision_and_the_verified_pdf_once() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.path().display().to_string());
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF one").unwrap();
    let started = start(&missions, "call_1", 3);
    let ids: Vec<String> = (0..3).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    for run in ["run_1", "run_2", "run_3"] {
        fake.set(run, Phase::Running, "", 1);
    }
    missions.tick(WS).unwrap();
    missions.visit_mark(WS, "cwc_coord", "win-1").unwrap();
    assert!(kinds(&missions.visit_changes(WS, "cwc_coord", "win-1").unwrap()).is_empty(), "nothing changed yet");

    // Away: B asks for an approval, C delivers a verified PDF, A only reports progress.
    fake.w().requests.insert("run_2".into(), json!({"kind": "approval", "runId": "run_2", "approvalId": "appr_b", "command": "npm publish"}));
    fake.set("run_2", Phase::Waiting, "", 4);
    fake.w().written.insert("run_3".into(), vec!["invoice.pdf".into()]);
    fake.set("run_3", Phase::Finished, "PDF made.", 4);
    fake.set("run_1", Phase::Running, "", 9);
    missions.tick(WS).unwrap();
    let verified = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": ids[2], "outcome": "passed",
        "note": "Opened it.", "covers": "The PDF has the totals.", "check": {"kind": "read"}})));
    assert_eq!(verified["ok"], true, "{verified}");
    fake.set("run_1", Phase::Running, "", 12);
    missions.tick(WS).unwrap();

    let back = missions.visit_changes(WS, "cwc_coord", "win-1").unwrap();
    assert!(back["since"]["atMs"].is_number());
    assert_eq!(kinds(&back), vec![
        ("decision".to_owned(), "decision:worker:run_2:appr_b".to_owned()),
        ("verified".to_owned(), format!("worker:{}", ids[2])),
    ], "the decision first, then the verified PDF; A's progress is no news: {back}");
    assert_eq!(back["changes"][1]["versionChanged"], false);

    // The same events again (a replay, a re-read): the same line, nothing more.
    missions.tick(WS).unwrap();
    assert_eq!(kinds(&missions.visit_changes(WS, "cwc_coord", "win-1").unwrap()), kinds(&back));
    // Seen and left again: a replay afterwards is no news.
    missions.visit_mark(WS, "cwc_coord", "win-1").unwrap();
    missions.tick(WS).unwrap();
    assert!(kinds(&missions.visit_changes(WS, "cwc_coord", "win-1").unwrap()).is_empty());

    // Another window's first visit: only the current demonstrable state.
    let first = missions.visit_changes(WS, "cwc_coord", "win-2").unwrap();
    assert!(first["since"].is_null());
    assert_eq!(kinds(&first).len(), 2, "{first}");
    assert!(first["changes"].as_array().unwrap().iter().all(|c| c["kind"] != "resolved"));

    // The PDF changed after its verification: the line says the verified version is not this one.
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF two").unwrap();
    let moved = missions.visit_changes(WS, "cwc_coord", "win-1").unwrap();
    let pdf = moved["changes"].as_array().unwrap().iter().find(|c| c["identity"] == format!("worker:{}", ids[2]).as_str()).cloned().unwrap();
    assert_eq!(pdf["versionChanged"], true, "{moved}");
}

/// Execuție 36 (COR-K): two windows on one mission keep two marks. A leaves;
/// a decision appears and a PDF is verified; B sees them and leaves again;
/// A still finds both, with the verification's exact identity; once A has
/// seen them, another return with nothing new repeats nothing. And reversed.
#[test]
fn cor_k_two_windows_keep_their_own_visit_marks() {
    for (first, second) in [("main", "window-1"), ("window-1", "main")] {
        let dir = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().folder = Some(folder.path().display().to_string());
        std::fs::write(folder.path().join("invoice.pdf"), b"%PDF one").unwrap();
        let started = start(&missions, "call_1", 3);
        let ids: Vec<String> = (0..3).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
        fake.set("run_coord_1", Phase::Running, "", 1);
        for run in ["run_1", "run_2", "run_3"] {
            fake.set(run, Phase::Running, "", 1);
        }
        missions.tick(WS).unwrap();
        missions.visit_mark(WS, "cwc_coord", first).unwrap();
        missions.visit_mark(WS, "cwc_coord", second).unwrap();

        fake.w().requests.insert("run_2".into(), json!({"kind": "approval", "runId": "run_2", "approvalId": "appr_b", "command": "npm publish"}));
        fake.set("run_2", Phase::Waiting, "", 4);
        fake.w().written.insert("run_3".into(), vec!["invoice.pdf".into()]);
        fake.set("run_3", Phase::Finished, "PDF made.", 4);
        missions.tick(WS).unwrap();
        let verified = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": ids[2], "outcome": "passed",
            "note": "Opened it.", "covers": "The PDF has the totals.", "check": {"kind": "read"}})));
        assert_eq!(verified["ok"], true, "{verified}");
        let proof = missions.mission_result_json(WS).unwrap()["workers"].as_array().unwrap().iter()
            .find(|w| w["agentId"] == ids[2].as_str()).unwrap()["proof"].clone();

        // The other window sees the news, and leaves again (twice).
        assert_eq!(kinds(&missions.visit_changes(WS, "cwc_coord", second).unwrap()).len(), 2);
        missions.visit_mark(WS, "cwc_coord", second).unwrap();
        missions.visit_mark(WS, "cwc_coord", second).unwrap();
        assert!(kinds(&missions.visit_changes(WS, "cwc_coord", second).unwrap()).is_empty());

        // The first window still finds the decision and the right PDF.
        let back = missions.visit_changes(WS, "cwc_coord", first).unwrap();
        assert_eq!(kinds(&back), vec![
            ("decision".to_owned(), "decision:worker:run_2:appr_b".to_owned()),
            ("verified".to_owned(), format!("worker:{}", ids[2])),
        ], "{first} keeps its own mark: {back}");
        assert_eq!(back["changes"][1]["checkId"], proof["checkId"]);
        assert_eq!(back["changes"][1]["fingerprint"], proof["fingerprint"], "the exact verification, by its content");
        // Seen there too: nothing repeats.
        missions.visit_mark(WS, "cwc_coord", first).unwrap();
        missions.tick(WS).unwrap();
        assert!(kinds(&missions.visit_changes(WS, "cwc_coord", first).unwrap()).is_empty());
    }
}
