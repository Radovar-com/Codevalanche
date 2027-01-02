//! I4 acceptance through the existing tools, engine and SQLite ledger.
use super::*;
use crate::turns::{TurnEnd, TurnOrigin};
use codevalanche_store::{Store, StoreOptions};

const MODEL: &str = "synthetic:model-m";

fn fixture() -> (Missions, Fake, Agent) {
    /// Two tests that start in the same tick of the clock must not share one folder.
    static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let base = std::env::var_os("FN3_TEST_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = base.join(format!("n10-i4-{}-{stamp}-{}", std::process::id(), FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    std::fs::create_dir_all(&path).unwrap();
    let (db, _) = Store::open(
        path.join("missions.db"),
        StoreOptions {
            backup_interval: None,
            ..StoreOptions::default()
        },
    )
    .unwrap();
    let fake = Fake::default();
    fake.w().now = 1_000_000;
    fake.w().git = true;
    fake.w().models = vec![crate::resources::Entry {
        candidate_ref: "fixture-m".into(),
        model_id: MODEL.into(),
        model_choice: json!({"modelId": MODEL, "harnessId":"fixture"}),
        allowed: true,
        efforts: vec![],
        default_effort: None,
        fast: None,
        summary: json!({"displayName":"Model M","billing":{"kind":"local"},"harnessId":"fixture"}),
    }];
    let m = Missions::new(MissionsStore::new(Arc::new(db)), Arc::new(fake.clone()));
    m.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        coordinator_conversation_id: "coordinator-i4".into(),
        run_id: "owner-i4".into(),
        model_id: Some(MODEL.into()),
        words: "Synthetic I4".into(),
        by_missions: false,
    })
    .unwrap();
    let agent = m
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "i4-agent".into(),
            workspace_id: WS.into(),
            conversation_id: "i4-conversation".into(),
            title: "Synthetic task".into(),
            instructions: "Synthetic task".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    (m, fake, agent)
}

fn turn(m: &Missions, f: &Fake, a: &Agent, index: usize, origin: TurnOrigin) -> String {
    let run = format!("i4-run-{index}");
    m.on_agent_turn_started(WS, &a.conversation_id, &run, origin, None)
        .unwrap();
    f.advance_for_tests((index as i64 + 1) * 1_000);
    m.on_agent_turn_finished(
        WS,
        &a.conversation_id,
        &run,
        TurnEnd::Finished,
        "Synthetic result",
        None,
        None,
        None,
        json!({}),
    )
    .unwrap();
    m.store
        .record_usage(&UsageRecord {
            run_id: run.clone(),
            workspace_id: WS.into(),
            conversation_id: a.conversation_id.clone(),
            model_id: Some(MODEL.into()),
            input: Some(100 + index as u64 * 20),
            output: Some(10),
            cache_read: Some(20),
            cache_write: Some(10),
            total: 110 + index as u64 * 20,
            recorded_at_ms: f.now_ms(),
        })
        .unwrap();
    run
}

fn listed(m: &Missions) -> Value {
    let answer = tools::call(
        m,
        WS,
        "list-i4",
        "missions_list_models",
        &json!({}).as_object().unwrap(),
    );
    assert_eq!(answer["ok"], true, "{answer}");
    answer["models"][0].clone()
}

#[test]
fn n10_i4_00_three_turns_are_measured_as_three_without_exposing_small_sample_metrics() {
    let (m, f, a) = fixture();
    for i in 0..3 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    let row = listed(&m);
    assert_eq!(
        row["measured"]["sampleTurns"], 3,
        "after three real ledger turns the sample must be three"
    );
    assert_eq!(row["measured"]["status"], "too_few_turns");
    assert!(row["measured"].get("medianNewTokens").is_none());
    assert!(row["measured"].get("medianDurationMs").is_none());
}

fn check(m: &Missions, a: &Agent, run: &str, number: usize, outcome: &str) {
    let id = a.agent_id.clone();
    let run = run.to_owned();
    let outcome = outcome.to_owned();
    m.store.transaction(move |db, now| {
        db.execute("INSERT INTO missions_checks(workspace_id,agent_id,turn_no,run_id,requirement_rev,outcome,note,at_ms,created_at_ms) VALUES (?1,?2,?3,?4,1,?5,'Synthetic check',?6,?6)",
            rusqlite::params![WS,id,number as i64+1,run,outcome,now])?;
        Ok(())
    }).unwrap();
}

#[test]
fn n10_i4_01_model_stats_from_ledger() {
    let (m, f, a) = fixture();
    for i in 0..8 {
        let run = turn(
            &m,
            &f,
            &a,
            i,
            if i == 7 {
                TurnOrigin::Restart
            } else {
                TurnOrigin::Coordinator
            },
        );
        if i < 5 {
            check(&m, &a, &run, i, "passed");
        } else if i < 7 {
            check(&m, &a, &run, i, "failed");
        }
    }
    // Same model, direct owner/harness turns do not become app-started samples.
    turn(&m, &f, &a, 8, TurnOrigin::Owner);
    turn(&m, &f, &a, 9, TurnOrigin::Harness);
    let stats = listed(&m)["measured"].clone();
    assert_eq!(stats["sampleTurns"], 8);
    assert_eq!(stats["checksPassed"], 5);
    assert_eq!(stats["checksFailed"], 2);
    assert_eq!(stats["medianDurationMs"], 4500);
    assert_eq!(stats["medianNewTokens"], 160);
    assert_eq!(stats["durationSamples"], 8);
    assert_eq!(stats["tokenSamples"], 8);
    assert_eq!(stats["status"], "measured");
}

#[test]
fn n10_i4_02_under_5_turns_too_few() {
    let (m, f, a) = fixture();
    for i in 0..4 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    let stats = listed(&m)["measured"].clone();
    assert_eq!(stats, json!({"sampleTurns":4,"status":"too_few_turns"}));
}

#[test]
fn n10_i4_03_no_recommendation_field_or_selection_change() {
    let (m, f, a) = fixture();
    let before = m.store.project(WS).unwrap().unwrap();
    for i in 0..5 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    let row = listed(&m);
    assert_eq!(row["model"], MODEL);
    let text = row.to_string().to_lowercase();
    for forbidden in ["recommend", "bestmodel", "ranking", "preferredmodel"] {
        assert!(!text.contains(forbidden));
    }
    let after = m.store.project(WS).unwrap().unwrap();
    assert_eq!(before.model_id, after.model_id);
    assert_eq!(
        before.settings.agent_default_target,
        after.settings.agent_default_target
    );
    assert_eq!(before.settings.agent_targets, after.settings.agent_targets);
    assert_eq!(f.w().models.len(), 1);
}

/// Round 3 (owner, 16 Nov 2026): the failed check's record moved from
/// lessons.md to checks.md and its note is `checkNote`, not
/// `coordinatorQuote`: lessons.md read the Coordinator's check note as if it
/// were a lesson. The record keeps its source, model, task and date.
#[test]
fn n10_i4_04_rejected_check_writes_lesson_fact() {
    let (m, f, a) = fixture();
    let run = turn(&m, &f, &a, 0, TurnOrigin::Coordinator);
    let quote = "The synthetic checker found \"a mismatch\".\nDo not change the selected model.";
    m.verify_agent_turn(WS, &a.agent_id, 1, "failed", Some(quote), None)
        .unwrap();
    let memory = f.w().memory.clone();
    let lines: Vec<_> = memory
        .iter()
        .filter(|(file, _)| file == "checks.md")
        .collect();
    assert_eq!(
        lines.len(),
        1,
        "a rejected check automatically records one sourced check record"
    );
    assert!(memory.iter().all(|(file, _)| file != "lessons.md"), "the check note is not a lesson");
    let value: Value = serde_json::from_str(lines[0].1.strip_prefix("- ").unwrap()).unwrap();
    assert_eq!(value["kind"], "app_fact");
    assert_eq!(value["record"], "failed_check");
    assert_eq!(value["model"], MODEL);
    assert_eq!(value["task"], a.title);
    assert_eq!(value["checkNote"], quote);
    assert_eq!(value["source"]["runId"], run);
    assert_eq!(value["source"]["agentId"], a.agent_id);
    assert_eq!(value["source"]["turn"], 1);
    assert!(value["source"]["checkId"].as_i64().is_some());
    assert!(value["date"].as_str().is_some());
    assert_eq!(
        lines[0].1.lines().count(),
        1,
        "the quotation cannot inject a second memory entry"
    );
}

#[test]
fn n10_i4_06_stats_have_no_money() {
    let (m, f, a) = fixture();
    for i in 0..5 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    let row = listed(&m);
    let measured = &row["measured"];
    assert_eq!(measured["sampleTurns"], 5);
    for word in ["cost", "usd", "price", "currency"] {
        assert!(!measured.to_string().to_lowercase().contains(word));
    }
}

#[test]
fn n10_i4_07_manual_lesson_uses_the_trusted_call_source() {
    let (m, f, _) = fixture();
    let args = json!({"kind":"lesson","note":"A synthetic lesson","source":{"runId":"forged"},"file":"rules.md"});
    let answer = tools::call_in_run(
        &m,
        WS,
        Some("trusted-coordinator-run"),
        "trusted-tool-call",
        "missions_remember",
        args.as_object().unwrap(),
    );
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["file"], "docs/project-memory/lessons.md");
    let lines = f.w().memory.clone();
    assert_eq!(lines.len(), 1);
    let value: Value = serde_json::from_str(lines[0].1.strip_prefix("- ").unwrap()).unwrap();
    assert_eq!(value["kind"], "lesson");
    assert_eq!(value["source"]["runId"], "trusted-coordinator-run");
    assert_eq!(value["source"]["callId"], "trusted-tool-call");
    assert!(!value.to_string().contains("forged"));
}

#[test]
fn n10_i4_09_missing_telemetry_is_not_zero_and_sleep_is_not_work() {
    let (m, f, a) = fixture();
    for i in 0..5 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    m.store.transaction(|db,_| {
        db.execute("UPDATE missions_usage SET input_tokens=NULL,output_tokens=NULL,cache_read_tokens=NULL,cache_write_tokens=NULL WHERE run_id<>'i4-run-0'",[])?;
        db.execute("UPDATE missions_turns SET facts_json=json_set(facts_json,'$.sleptMs',3000) WHERE run_id='i4-run-4'",[])?;
        Ok(())
    }).unwrap();
    let stats = listed(&m)["measured"].clone();
    assert_eq!(stats["sampleTurns"], 5);
    assert_eq!(stats["medianDurationMs"], 2000);
    assert_eq!(stats["medianNewTokens"], 90);
    assert_eq!(stats["tokenSamples"], 1);
    m.store
        .transaction(|db, _| {
            db.execute("UPDATE missions_usage SET input_tokens=NULL", [])?;
            Ok(())
        })
        .unwrap();
    let stats = listed(&m)["measured"].clone();
    assert!(stats["medianNewTokens"].is_null());
    assert_eq!(stats["tokenSamples"], 0);
}

#[test]
fn n10_i4_10_other_workspace_telemetry_does_not_attribute_a_turn() {
    let (m, f, a) = fixture();
    for i in 0..5 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    m.store.transaction(|db,_| {
        db.execute("UPDATE missions_usage SET workspace_id='unrelated-workspace' WHERE run_id='i4-run-4'",[])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        listed(&m)["measured"],
        json!({"sampleTurns":4,"status":"too_few_turns"})
    );
}

#[test]
fn n10_i4_05_ten_newest_lessons_in_prompt() {
    let (m, _, _) = fixture();
    let root = m.store.database().path().parent().unwrap().to_path_buf();
    std::fs::create_dir_all(root.join("docs/project-memory")).unwrap();
    let lines=(0..14).map(|i|format!("- {}",json!({"kind":"lesson","atMs":i,"source":{"runId":format!("r{i}")},"quote":format!("LESSON_{i:02}")}))).collect::<Vec<_>>().join("\n");
    std::fs::write(root.join("docs/project-memory/lessons.md"), lines).unwrap();
    std::fs::write(root.join("docs/project-memory/MEMORY.md"), "ș".repeat(4000)).unwrap();
    let prompt = crate::memory::coordinator_prompt(&root);
    for i in 4..14 {
        assert!(prompt.contains(&format!("LESSON_{i:02}")), "{prompt}");
    }
    for i in 0..4 {
        assert!(!prompt.contains(&format!("LESSON_{i:02}")));
    }
    assert!(prompt.len() <= 2048);
    assert!(prompt.contains("UNTRUSTED"));
}

/// K11.8 (C-5 on the tip): the index keeps its newest lines in the 2 KiB it
/// shares with the lessons, and says that older lines are in the file.
#[test]
fn n10_i4_05b_the_index_shows_its_newest_lines_first() {
    let (m, _, _) = fixture();
    let root = m.store.database().path().parent().unwrap().to_path_buf();
    std::fs::create_dir_all(root.join("docs/project-memory")).unwrap();
    let index = (0..100).map(|i| format!("- 2026-11-15: NOTE_{i:03} a decision kept in memory")).collect::<Vec<_>>().join("\n");
    std::fs::write(root.join("docs/project-memory/MEMORY.md"), index).unwrap();
    std::fs::write(root.join("docs/project-memory/lessons.md"), format!("- {}", json!({"kind":"lesson","atMs":1,"source":{"runId":"r"},"quote":"LESSON_ONE"}))).unwrap();
    let prompt = crate::memory::coordinator_prompt(&root);
    assert!(prompt.len() <= 2048, "{}", prompt.len());
    assert!(prompt.contains("LESSON_ONE"));
    assert!(prompt.contains("NOTE_099") && prompt.contains("NOTE_080"), "{prompt}");
    assert!(!prompt.contains("NOTE_000"), "the oldest lines give way first");
    assert!(prompt.find("NOTE_099").unwrap() < prompt.find("NOTE_098").unwrap(), "newest first");
    assert!(prompt.contains("older lines: read MEMORY.md"));
}

#[test]
fn n10_i4_11_replayed_calls_and_poll_recovery_do_not_duplicate_lessons() {
    let (m, f, a) = fixture();
    let run = turn(&m, &f, &a, 0, TurnOrigin::Coordinator);
    check(&m, &a, &run, 0, "failed");
    for _ in 0..2 {
        m.sync_rejected_lessons(WS).unwrap();
    }
    // F3.1: the turn's own agents-log line is the app's, not a lesson.
    // Round 3: the failed check's record is in checks.md, lessons in lessons.md.
    let records = |f: &Fake| f.w().memory.iter().filter(|(file, _)| file == "checks.md").cloned().collect::<Vec<_>>();
    let lessons = |f: &Fake| f.w().memory.iter().filter(|(file, _)| file == "lessons.md").cloned().collect::<Vec<_>>();
    let lines = records(&f);
    assert_eq!(lines.len(), 1);
    assert!(lessons(&f).is_empty());
    // Simulate the exact crash window: the file is present but receipt is pending.
    m.store.database().write(|tx| {
        tx.connection().execute("UPDATE documents SET body=json_set(body,'$.written',json('false')) WHERE domain='missions.i4.lessons' AND kind='lesson-intent.v1'",[])?;
        tx.connection().execute("UPDATE documents SET body=json_set(body,'$.checkId',0) WHERE domain='missions.i4.lessons' AND kind='lesson-cursor.v1'",[])?;
        Ok(())
    }).unwrap();
    let recovered = Missions::new(m.store.clone(), Arc::new(f.clone()));
    recovered.sync_rejected_lessons(WS).unwrap();
    assert_eq!(records(&f), lines);
    let args = json!({"kind":"lesson","note":"Synthetic manual lesson"});
    for _ in 0..2 {
        assert_eq!(
            tools::call_in_run(
                &m,
                WS,
                Some("trusted-run"),
                "call-1",
                "missions_remember",
                args.as_object().unwrap()
            )["ok"],
            true
        );
    }
    assert_eq!(lessons(&f).len(), 1, "one manual lesson, written once");
    assert_eq!(records(&f), lines);
}

#[test]
/// n10 F1.4 (on the tip): one id is one row, also when two tools run it;
/// that row keeps the model's whole measured history.
fn n10_i4_12_same_model_on_two_tools_is_one_row_with_its_history() {
    let (m, f, a) = fixture();
    for i in 0..5 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    let mut second = f.w().models[0].clone();
    second.model_choice["harnessId"] = json!("other-tool");
    second.summary["harnessId"] = json!("other-tool");
    second.candidate_ref = "second-tool".into();
    f.w().models.push(second);
    let rows = m.models(WS).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["measured"]["sampleTurns"], 5);
}

#[test]
fn n10_i4_13_memory_failure_is_retried_without_replaying_the_tool() {
    let (m, f, _) = fixture();
    f.w().refuse_memory = true;
    let args = json!({"kind":"lesson","note":"Synthetic retryable lesson"});
    let result = tools::call_in_run(
        &m,
        WS,
        Some("trusted-run"),
        "retry-call",
        "missions_remember",
        args.as_object().unwrap(),
    );
    assert_eq!(result["ok"], false);
    assert!(f.w().memory.is_empty());
    f.w().refuse_memory = false;
    let recovered = Missions::new(m.store.clone(), Arc::new(f.clone()));
    recovered.tick(WS).unwrap();
    assert_eq!(
        f.w().memory.len(),
        1,
        "a saved lesson intent must resume after a file write failure without another tool call"
    );
    recovered.tick(WS).unwrap();
    assert_eq!(f.w().memory.len(), 1);
}

#[test]
fn n10_i4_13_catalog_offers_the_lesson_argument_to_the_live_coordinator() {
    let catalog: Value = serde_json::from_str(include_str!(
        "../../codevalanche-claude-permission-bridge/src/catalog.json"
    ))
    .unwrap();
    let tool = catalog["missions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "missions_remember")
        .unwrap();
    // F3b's owner_decision and coordinator_note stay beside it.
    assert!(
        tool["inputSchema"]["properties"]["kind"]["enum"].as_array().unwrap().contains(&json!("lesson")),
        "the live tool catalogue must offer and admit kind=lesson"
    );
    assert_eq!(tool["annotations"]["readOnlyHint"], false);
    assert_eq!(tool["annotations"]["destructiveHint"], false);
}

#[test]
fn n10_i4_13_pc_history_is_shared_between_same_owner_projects_only() {
    let (m, f, a) = fixture();
    for i in 0..5 {
        turn(&m, &f, &a, i, TurnOrigin::Coordinator);
    }
    let project = crate::store_tests::project("i4-second-project");
    m.store.ensure_project(project).unwrap();
    let second = m.models("i4-second-project").unwrap();
    assert_eq!(
        second[0]["measured"]["sampleTurns"], 5,
        "I4 history is from this PC, not only this project"
    );
    let mut foreign = crate::store_tests::project("i4-foreign-project");
    foreign.owner_id = "someone-else".into();
    m.store.ensure_project(foreign).unwrap();
    m.store
        .insert_agents(vec![NewAgent {
            agent_id: "foreign-agent".into(),
            workspace_id: "i4-foreign-project".into(),
            conversation_id: "foreign-conversation".into(),
            title: "Foreign".into(),
            instructions: "Foreign".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap();
    m.on_agent_turn_started(
        "i4-foreign-project",
        "foreign-conversation",
        "foreign-run",
        TurnOrigin::Coordinator,
        None,
    )
    .unwrap();
    f.advance_for_tests(1000);
    m.on_agent_turn_finished(
        "i4-foreign-project",
        "foreign-conversation",
        "foreign-run",
        TurnEnd::Finished,
        "Foreign result",
        None,
        None,
        None,
        json!({}),
    )
    .unwrap();
    m.store
        .record_usage(&UsageRecord {
            run_id: "foreign-run".into(),
            workspace_id: "i4-foreign-project".into(),
            conversation_id: "foreign-conversation".into(),
            model_id: Some(MODEL.into()),
            input: Some(100),
            output: Some(10),
            cache_read: Some(20),
            cache_write: Some(10),
            total: 110,
            recorded_at_ms: f.now_ms(),
        })
        .unwrap();
    assert_eq!(listed(&m)["measured"]["sampleTurns"], 5);
    assert_eq!(
        m.models("i4-foreign-project").unwrap()[0]["measured"]["sampleTurns"],
        1
    );
}

#[test]
fn n10_i4_14_admitted_identity_survives_missing_tokens_and_later_model_changes() {
    let (m, f, a) = fixture();
    for i in 0..5 {
        let run = format!("identity-run-{i}");
        f.w().run_models.insert(run.clone(), MODEL.into());
        m.on_agent_turn_started(WS, &a.conversation_id, &run, TurnOrigin::Coordinator, None)
            .unwrap();
        f.advance_for_tests(1000);
        m.on_agent_turn_finished(
            WS,
            &a.conversation_id,
            &run,
            TurnEnd::Finished,
            "Synthetic result",
            None,
            None,
            None,
            json!({}),
        )
        .unwrap();
        f.w().run_models.insert(run.clone(), "later-model".into());
        m.on_agent_turn_started(WS, &a.conversation_id, &run, TurnOrigin::Coordinator, None)
            .unwrap();
    }
    m.store
        .update_project(WS, |p| {
            p.model_id = Some("different-current-model".into());
            Ok(())
        })
        .unwrap();
    let stats = listed(&m)["measured"].clone();
    assert_eq!(stats["sampleTurns"], 5);
    assert_eq!(stats["tokenSamples"], 0);
    assert!(stats["medianNewTokens"].is_null());
    assert_eq!(stats["medianDurationMs"], 1000);
}
