//! B5 + completion 3 (mandate "ordinea mesajelor", 5 Dec 2026): the result
//! next to the conclusion without `goal`, reported vs verified vs stopped vs
//! waiting per attempt, and a verified result pinned to the version of the
//! file that justified it.
use serde_json::{json, Value};

use crate::engine::ChatRow;
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::*;

fn verify_read(missions: &Missions, id: &str) -> Value {
    tools::call(missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed",
        "note": "Opened the PDF.", "covers": "The invoice PDF has the totals.", "check": {"kind": "read"}})))
}

fn worker<'a>(result: &'a Value, id: &str) -> &'a Value {
    result["workers"].as_array().unwrap().iter().find(|w| w["agentId"] == id).unwrap()
}

/// Three workers in the project folder: the PDF one and another verified, one stopped.
fn three_workers(dir: &tempfile::TempDir, folder: &std::path::Path) -> (Missions, Fake, Vec<String>) {
    let (missions, fake) = setup(dir);
    fake.w().folder = Some(folder.display().to_string());
    std::fs::write(folder.join("invoice.pdf"), b"%PDF version one").unwrap();
    std::fs::write(folder.join("notes.md"), b"notes").unwrap();
    let started = start(&missions, "call_1", 3);
    let ids: Vec<String> = (0..3).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
    fake.w().written.insert("run_1".into(), vec!["invoice.pdf".into()]);
    fake.w().written.insert("run_2".into(), vec!["notes.md".into()]);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "Invoice PDF made.", 2);
    fake.set("run_2", Phase::Finished, "Notes written.", 2);
    fake.set("run_3", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    assert_eq!(verify_read(&missions, &ids[0])["ok"], true);
    assert_eq!(verify_read(&missions, &ids[1])["ok"], true);
    missions.stop_agent(WS, &ids[2], true).unwrap();
    // The Coordinator's conclusion, in its own conversation (no `goal` field is read).
    fake.w().chats.insert("cwc_coord".into(), vec![ChatRow { role: "assistant".into(), at: "t9".into(), text: "The invoice and the notes are done.".into() }]);
    (missions, fake, ids)
}

#[test]
fn b5_result_sits_by_the_conclusion_and_says_two_verified_one_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _fake, ids) = three_workers(&dir, folder.path());
    // A persistent mission without the old `goal` field.
    missions.store.update_project(WS, |p| { p.settings.goal.clear(); Ok(()) }).unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["conclusion"]["text"], "The invoice and the notes are done.");
    assert_eq!(result["counts"]["verified"], 2, "{result}");
    assert_eq!(result["counts"]["stopped"], 1, "{result}");
    assert_eq!(result["counts"]["reported"], 0);
    let pdf = worker(&result, &ids[0]);
    assert_eq!(pdf["status"], "verified");
    assert_eq!(pdf["attempt"], 1);
    let proof = &pdf["proof"];
    assert_eq!(proof["agentId"], ids[0].as_str());
    assert_eq!(proof["attempt"], 1);
    assert_eq!(proof["runId"], "run_1");
    assert_eq!(proof["resources"][0]["path"], "invoice.pdf");
    assert_eq!(proof["resources"][0]["now"], "same");
    assert!(proof["resources"][0]["sha256"].as_str().is_some_and(|h| h.len() == 64), "{proof}");
}

#[test]
fn b5_a_rerun_is_a_new_attempt_and_the_old_proof_keeps_its_version() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake, ids) = three_workers(&dir, folder.path());
    let first = missions.mission_result_json(WS).unwrap();
    let old_proof = worker(&first, &ids[0])["proof"].clone();
    // Rerun the PDF worker: a new attempt that makes a different PDF with the same name.
    let agent = missions.store.agent(&ids[0]).unwrap().unwrap();
    missions.task_action_intent(WS, &ids[0], Some(agent.revision), "reopen", Some("Make it again."), Some("rerun-1")).unwrap();
    missions.tick(WS).unwrap();
    let run = missions.store.agent(&ids[0]).unwrap().unwrap().run_id.unwrap();
    assert_ne!(run, "run_1");
    let during = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&during, &ids[0])["status"], "working", "the old report never closes the rerun: {during}");
    assert_eq!(worker(&during, &ids[0])["attempt"], 2);
    assert_eq!(during["counts"]["verified"], 1);
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF version two, different").unwrap();
    fake.w().written.insert(run.clone(), vec!["invoice.pdf".into()]);
    fake.set(&run, Phase::Finished, "Invoice PDF made again.", 3);
    missions.tick(WS).unwrap();
    let after = missions.mission_result_json(WS).unwrap();
    let pdf = worker(&after, &ids[0]);
    assert_eq!(pdf["status"], "reported", "reported, not verified, until the app checks attempt 2: {after}");
    assert!(pdf["proof"].is_null());
    let earlier = &pdf["previous"][0];
    assert_eq!(earlier["attempt"], 1);
    assert_eq!(earlier["status"], "verified", "the original verdict is not rewritten");
    assert_eq!(earlier["proof"]["checkId"], old_proof["checkId"]);
    assert_eq!(earlier["proof"]["resources"][0]["sha256"], old_proof["resources"][0]["sha256"], "pinned to the old version");
    assert_eq!(earlier["proof"]["resources"][0]["now"], "changed", "the PDF changed: the previous version was verified");
    std::fs::remove_file(folder.path().join("invoice.pdf")).unwrap();
    let gone = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&gone, &ids[0])["previous"][0]["proof"]["resources"][0]["now"], "missing");
}

/// Execuție 36 (COR-K): attempt 1 verified a PDF; the same worker's attempt 2
/// makes another PDF with the same name and turns green. Each verification
/// keeps its own check id and content fingerprint, so the screen can hold
/// attempt 1 open (and the old link still names attempt 1) while the new link
/// names attempt 2.
#[test]
fn cor_k_two_verified_attempts_with_one_file_name_keep_two_identities() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake, ids) = three_workers(&dir, folder.path());
    let v1 = worker(&missions.mission_result_json(WS).unwrap(), &ids[0])["proof"].clone();
    assert!(v1["fingerprint"].as_str().is_some_and(|f| f.len() == 64), "{v1}");
    let agent = missions.store.agent(&ids[0]).unwrap().unwrap();
    missions.task_action_intent(WS, &ids[0], Some(agent.revision), "reopen", Some("Make it again."), Some("rerun-1")).unwrap();
    missions.tick(WS).unwrap();
    let run = missions.store.agent(&ids[0]).unwrap().unwrap().run_id.unwrap();
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF version two, different").unwrap();
    fake.w().written.insert(run.clone(), vec!["invoice.pdf".into()]);
    fake.set(&run, Phase::Finished, "Invoice PDF made again.", 3);
    missions.tick(WS).unwrap();
    assert_eq!(verify_read(&missions, &ids[0])["ok"], true);
    let after = missions.mission_result_json(WS).unwrap();
    let pdf = worker(&after, &ids[0]);
    let v2 = &pdf["proof"];
    assert_eq!(pdf["status"], "verified", "{after}");
    assert_eq!(v2["attempt"], 2);
    assert_eq!(v2["resources"][0]["path"], v1["resources"][0]["path"], "the same file name");
    assert_ne!(v2["resources"][0]["sha256"], v1["resources"][0]["sha256"], "another content");
    assert_ne!(v2["checkId"], v1["checkId"]);
    assert_ne!(v2["fingerprint"], v1["fingerprint"], "two verifications, two identities");
    let kept = &pdf["previous"][0]["proof"];
    assert_eq!(kept["checkId"], v1["checkId"], "attempt 1 is still reachable by its own check id");
    assert_eq!(kept["fingerprint"], v1["fingerprint"], "with the content it verified");
    assert_eq!(kept["resources"][0]["now"], "changed", "and says the file on disk is no longer that version");
    assert_eq!(v2["resources"][0]["now"], "same");
}

/// Plan in chat 5.4 (Maintainer, 7 Dec 2026): the result says when the mission's work began and last ended, read
/// from the turn ledger, so the Coordinator's end line can say "Worked for 14m"; a turn with no recorded
/// time gives no time, never a guess.
#[test]
fn plan_in_chat_5_4_the_result_carries_when_the_work_began_and_ended() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _fake, ids) = three_workers(&dir, folder.path());
    let turns: Vec<_> = ids.iter().flat_map(|id| missions.store.agent_turns(WS, id).unwrap()).collect();
    let first = turns.iter().filter_map(|t| t.started_at_ms).min();
    let last = turns.iter().filter_map(|t| t.ended_at_ms).max();
    assert!(first.is_some() && last.is_some(), "the ledger times its turns: {turns:?}");
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["work"]["startedAtMs"], json!(first), "{result}");
    assert_eq!(result["work"]["endedAtMs"], json!(last), "{result}");
    assert!(result["work"]["workedMs"].as_i64().is_some_and(|ms| ms <= last.unwrap() - first.unwrap()), "{result}");

    let empty = tempfile::tempdir().unwrap();
    let (fresh, _f) = setup(&empty);
    let none = fresh.mission_result_json(WS).unwrap();
    assert!(none["work"]["startedAtMs"].is_null() && none["work"]["endedAtMs"].is_null(), "no turns, no time: {none}");
}

// A check belongs to one run, even when two workers happen to share the same
// turn number, requirement version and workspace.
#[test]
fn evidence22_a_neighbours_receipt_is_not_a_pass() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let (a, b) = (ids[0].clone(), ids[1].clone());
    missions.store.transaction(move |conn, _| {
        conn.execute(
            "UPDATE missions_checks SET evidence_json = (SELECT evidence_json FROM missions_checks WHERE agent_id = ?1) WHERE agent_id = ?2",
            [&a, &b],
        )?;
        Ok(())
    }).unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[1])["status"], "reported");
    assert!(worker(&result, &ids[1])["proof"].is_null());
    assert_eq!(result["counts"]["verified"], 1);
}

#[test]
fn evidence22_a_later_unable_check_supersedes_a_pass() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    missions.verify_agent(WS, &ids[0], "unable", Some("Could not verify the totals."), None).unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
    assert!(worker(&result, &ids[0])["proof"].is_null());
}

#[test]
fn evidence22_latest_bytes_must_match_without_a_tick() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF new version").unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
    assert_eq!(result["counts"]["verified"], 1);
    assert_eq!(worker(&result, &ids[1])["status"], "verified");
}

#[test]
fn evidence22_identity_is_checked_inside_and_outside_the_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let original = missions.store.agent_checks(WS, &ids[0]).unwrap().pop().unwrap().evidence.unwrap();
    for (field, wrong) in [
        ("agentId", json!(ids[1])), ("workspaceId", json!("other")), ("runId", json!("run_2")),
        ("turnNo", json!(42)), ("requirementRev", json!(99)), ("runner", json!("worker")),
        ("kind", json!("command")),
    ] {
        let mut tampered = original.clone();
        tampered[field] = wrong;
        let id = ids[0].clone();
        missions.store.transaction(move |conn, _| {
            conn.execute("UPDATE missions_checks SET evidence_json = ?1 WHERE agent_id = ?2", [tampered.to_string(), id])?;
            Ok(())
        }).unwrap();
        let result = missions.mission_result_json(WS).unwrap();
        assert_eq!(worker(&result, &ids[0])["status"], "reported", "{field}");
    }
}

#[test]
fn evidence22_no_pass_on_old_turn_even_when_both_are_finished() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake, ids) = three_workers(&dir, folder.path());
    let agent = missions.store.agent(&ids[0]).unwrap().unwrap();
    missions.task_action_intent(WS, &ids[0], Some(agent.revision), "reopen", Some("Update the invoice."), Some("rerun-2")).unwrap();
    missions.tick(WS).unwrap();
    let run = missions.store.agent(&ids[0]).unwrap().unwrap().run_id.unwrap();
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF new version").unwrap();
    fake.w().written.insert(run.clone(), vec!["invoice.pdf".into()]);
    fake.set(&run, Phase::Finished, "Updated invoice.", 3);
    missions.tick(WS).unwrap();
    let check = missions.verify_agent_turn(WS, &ids[0], 1, "passed", Some("Old review."), None);
    assert!(check.is_err(), "a review of attempt 1 must not pass for attempt 2");
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
    assert_eq!(worker(&result, &ids[0])["previous"][0]["status"], "verified");
}

#[test]
fn evidence22_receipt_cannot_read_outside_the_worker_folder() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(dir.path().join("private.txt"), "not the project").unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.display().to_string());
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.w().written.insert("run_1".into(), vec!["../private.txt".into()]);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "Updated.", 2);
    missions.tick(WS).unwrap();
    let answer = verify_read(&missions, id);
    assert_eq!(answer["check"]["outcome"], "unable");
    let last = missions.store.agent_checks(WS, id).unwrap().pop().unwrap();
    assert!(last.evidence.unwrap()["files"][0]["sha256"].is_null());
}

#[test]
fn evidence22_receipt_does_not_move_to_a_different_project() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (missions, fake, ids) = three_workers(&dir, folder.path());
    fake.w().folder = Some(other.path().display().to_string());
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
    assert_eq!(result["counts"]["verified"], 0);
}

/// Same file on every attempt. Keep the old proofs but hash the current
/// contents once per view. This also guards against caching between views.
#[test]
fn evidence22_history_of_one_resource() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let id = ids[0].clone();
    let mut ev = missions.store.agent_checks(WS, &id).unwrap().pop().unwrap().evidence.unwrap();
    missions.store.transaction(move |conn, _| {
        for attempt in 2..=32 {
            let run = format!("run-again-{attempt}");
            let work = crate::verify::observe_work(&run, ev["folder"].as_str().unwrap(), &["invoice.pdf".to_owned()]);
            conn.execute(
                "INSERT INTO missions_turns (workspace_id, agent_id, turn_no, run_id, origin, requirement_rev, started_at_ms, ended_at_ms, [end], facts_json)
                 SELECT workspace_id, agent_id, ?1, ?2, origin, requirement_rev, started_at_ms, ended_at_ms, [end], ?3 FROM missions_turns WHERE run_id='run_1'",
                rusqlite::params![attempt,run,json!({"observedWork":work}).to_string()],
            )?;
            ev["runId"] = json!(run);
            ev["turnNo"] = json!(attempt);
            conn.execute(
                "INSERT INTO missions_checks (workspace_id, agent_id, turn_no, run_id, requirement_rev, outcome, note, at_ms, created_at_ms, kind, evidence_json)
                 SELECT workspace_id, agent_id, ?1, ?2, requirement_rev, outcome, note, at_ms, created_at_ms, kind, ?3 FROM missions_checks WHERE agent_id=?4 AND turn_no=1",
                rusqlite::params![attempt,run,ev.to_string(),id],
            )?;
        }
        Ok(())
    }).unwrap();
    std::fs::write(folder.path().join("invoice.pdf"), vec![b'X'; 512 * 1024]).unwrap();
    let start = std::time::Instant::now();
    let result = missions.mission_result_json(WS).unwrap();
    println!("32 attempts, one 512 KiB file: {:?}", start.elapsed());
    let pdf = worker(&result, &ids[0]);
    // 31 prior turns plus the last turn's previously verified version.
    let versions = pdf["previous"].as_array().unwrap();
    assert_eq!(versions.len(), 32);
    for (number, version) in (1..=32).rev().zip(versions) {
        assert_eq!(version["attempt"], number);
        assert_eq!(version["proof"]["resources"][0]["now"], "changed");
    }
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF version one").unwrap();
    let restored = missions.mission_result_json(WS).unwrap();
    let current = worker(&restored, &ids[0]);
    assert_eq!(current["previous"].as_array().unwrap().len(), 31);
    assert_eq!(current["previous"][0]["proof"]["resources"][0]["now"], "same");
}

#[test]
fn receipt22_invalid_exit_or_cancelled_check_cannot_back_a_pass() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let mut ev = missions.store.agent_checks(WS, &ids[0]).unwrap().pop().unwrap().evidence.unwrap();
    ev["kind"] = json!("command");
    ev["checkId"] = json!("synthetic-check");
    ev["command"] = json!("test");
    for (code, timed_out, error) in [
        (json!(1), false, Value::Null),
        (Value::Null, false, Value::Null),
        (json!(0), true, Value::Null),
        (json!(0), false, json!("Runner failure")),
    ] {
        ev["exitCode"] = code;
        ev["timedOut"] = json!(timed_out);
        ev["error"] = error;
        let agent = ids[0].clone();
        let receipt = ev.to_string();
        missions.store.transaction(move |conn, _| {
            conn.execute("UPDATE missions_checks SET kind='command', evidence_json=?1 WHERE agent_id=?2", [receipt, agent])?;
            Ok(())
        }).unwrap();
        let result = missions.mission_result_json(WS).unwrap();
        assert_eq!(worker(&result, &ids[0])["status"], "reported", "{ev}");
    }
}

#[test]
fn receipt22_a_turn_cannot_claim_a_pass_before_its_work_finished() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let mut ev = missions.store.agent_checks(WS, &ids[0]).unwrap().pop().unwrap().evidence.unwrap();
    let turn = missions.store.agent_turns(WS, &ids[0]).unwrap().pop().unwrap();
    let end = turn.ended_at_ms.unwrap();
    ev["startedAtMs"] = json!(end - 2);
    ev["endedAtMs"] = json!(end - 1);
    let agent = ids[0].clone();
    missions.store.transaction(move |conn, _| {
        conn.execute("UPDATE missions_checks SET evidence_json=?1 WHERE agent_id=?2", [ev.to_string(), agent])?;
        Ok(())
    }).unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
}

#[test]
fn receipt22_a_changed_file_keeps_its_historical_proof_in_the_same_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let before = missions.mission_result_json(WS).unwrap();
    let proof = &worker(&before, &ids[0])["proof"];
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF new version").unwrap();
    let after = missions.mission_result_json(WS).unwrap();
    let changed = worker(&after, &ids[0]);
    assert_eq!(changed["status"], "reported");
    assert!(changed["proof"].is_null());
    let previous = &changed["previous"][0];
    assert_eq!(previous["attempt"], changed["attempt"]);
    assert_eq!(previous["proof"]["fingerprint"], proof["fingerprint"]);
    assert_eq!(previous["proof"]["resources"][0]["now"], "changed");
    assert_eq!(after["counts"]["verified"], 1);
}

#[test]
fn shared22_a_first_check_cannot_attach_a_later_writers_version() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.path().display().to_string());
    let file = folder.path().join("notes.md");
    std::fs::write(&file, "first worker").unwrap();
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.w().written.insert("run_1".into(), vec!["notes.md".into()]);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "Done.", 2);
    missions.tick(WS).unwrap();
    std::fs::write(&file, "later writer").unwrap();
    let answer = verify_read(&missions, id);
    assert_eq!(answer["check"]["outcome"], "unable");
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], 0);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "later writer");
}

#[test]
fn shared22_proof_survives_eviction_but_never_borrows_a_path() {
    for late in [vec![], vec!["other.txt".to_owned()]] {
        let dir = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().folder = Some(folder.path().display().to_string());
        std::fs::write(folder.path().join("notes.md"), "work").unwrap();
        std::fs::write(folder.path().join("other.txt"), "not this task").unwrap();
        let started = start(&missions, "call_1", 1);
        let id = started["agents"][0]["id"].as_str().unwrap();
        fake.w().written.insert("run_1".into(), vec!["notes.md".into()]);
        fake.set("run_coord_1", Phase::Running, "", 1);
        fake.set("run_1", Phase::Finished, "Done.", 2);
        missions.tick(WS).unwrap();
        fake.w().written.insert("run_1".into(), late);
        let answer = verify_read(&missions, id);
        assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
        let result = missions.mission_result_json(WS).unwrap();
        let proof = &worker(&result, id)["proof"];
        assert_eq!(proof["resources"][0]["path"], "notes.md");
        assert_eq!(proof["resources"].as_array().unwrap().len(), 1);
    }
}

#[test]
fn shared22_worker_labels_cannot_hide_a_different_workers_files() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, _, ids) = three_workers(&dir, folder.path());
    let mut ev = missions.store.agent_checks(WS, &ids[0]).unwrap().pop().unwrap().evidence.unwrap();
    let other = missions.store.agent_checks(WS, &ids[1]).unwrap().pop().unwrap().evidence.unwrap();
    ev["files"] = other["files"].clone();
    let id = ids[0].clone();
    missions.store.transaction(move |conn, _| {
        conn.execute("UPDATE missions_checks SET evidence_json=?1 WHERE agent_id=?2", [ev.to_string(), id])?;
        Ok(())
    }).unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
    assert!(worker(&result, &ids[0])["proof"].is_null());
    assert_eq!(result["counts"]["verified"], 1);
}

#[test]
fn shared_claims_need_their_own_paths_even_when_another_write_is_proven() {
    for (claims, covered) in [
        (json!(["./docs/invoice.pdf", ".\\docs\\invoice.pdf"]), true),
        (json!(["invoice.pdf"]), true),
        (json!(["invoice.pdf", "extra.txt"]), true),
        (json!(["peer/notes.md"]), false),
        (json!(["docs/invoice.pdf", "peer/notes.md"]), false),
        (json!(["docs/invoice.pdf", "missing.txt"]), false),
        (json!(["index.txt"]), false),
        (json!(["Invoice.pdf"]), false),
        (json!(["../invoice.pdf"]), false),
        (json!([""]), false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().folder = Some(folder.path().display().to_string());
        let started = start(&missions, "group", 2);
        let id = started["agents"][0]["id"].as_str().unwrap();
        let mine = id.to_owned();
        let peer = started["agents"][1]["id"].as_str().unwrap().to_owned();
        missions.store.update_project(WS, move |p| {
            p.settings.agent_zones.insert(mine, vec!["docs".into(), "src".into()]);
            p.settings.agent_zones.insert(peer, vec!["peer".into()]);
            Ok(())
        }).unwrap();
        let paths = ["docs/invoice.pdf", "src/extra.txt", "docs/index.txt", "src/index.txt"];
        for path in paths.into_iter().chain(["peer/notes.md"]) {
            std::fs::create_dir_all(folder.path().join(path).parent().unwrap()).unwrap();
            std::fs::write(folder.path().join(path), path).unwrap();
        }
        fake.w().file_observations.insert("run_1".into(), TurnFiles {
            scoped: true, finished: true, inside: paths.map(str::to_owned).to_vec(), outside: vec!["peer/notes.md".into()],
        });
        fake.w().written.insert("run_2".into(), vec!["peer/notes.md".into()]);
        fake.set("run_coord_1", Phase::Running, "", 1);
        let report = json!({"status":"done", "changed_files":claims});
        fake.set("run_1", Phase::Finished, &format!("```codevalanche-report\n{report}\n```"), 2);
        fake.set("run_2", Phase::Finished, "Notes written.", 2);
        missions.tick(WS).unwrap();
        let answer = verify_read(&missions, id);
        let result = missions.mission_result_json(WS).unwrap();
        if covered {
            assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
            assert_eq!(worker(&result, id)["status"], "verified");
        } else {
            assert_eq!(answer["check"]["outcome"], "unable", "{claims}: {answer}");
            assert_eq!(answer["check"]["reason"], "changes_unconfirmed");
            assert_eq!(result["counts"]["verified"], 0);
        }
    }
}

#[test]
fn shared_claims_recheck_a_stored_pass_against_the_report_of_that_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake, ids) = three_workers(&dir, folder.path());
    // Recreate a legacy pass. Keep the original receipt, file versions and run binding intact.
    missions.store.transaction(|conn, _| {
        let report = json!({"status":"done", "changed_files":["invoice.pdf", "notes.md"]});
        conn.execute("UPDATE missions_turns SET report_json=?1 WHERE run_id='run_1'", [report.to_string()])?;
        Ok(())
    }).unwrap();
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake));
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(worker(&result, &ids[0])["status"], "reported");
    assert!(worker(&result, &ids[0])["proof"].is_null());
    assert_eq!(worker(&result, &ids[1])["status"], "verified");
    let agent = missions.store.agent(&ids[0]).unwrap().unwrap();
    missions.task_action_intent(WS, &ids[0], Some(agent.revision), "reopen", Some("Retry."), Some("retry")).unwrap();
    missions.tick(WS).unwrap();
    let retry = missions.mission_result_json(WS).unwrap();
    let old = &worker(&retry, &ids[0])["previous"][0];
    assert_eq!(old["runId"], "run_1");
    assert_eq!(old["status"], "reported");
    assert!(old["proof"].is_null());
    assert_eq!(missions.store.agent_checks(WS, &ids[0]).unwrap()[0].outcome, "passed");
}
