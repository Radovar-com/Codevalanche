//! Windows Z9 process tests. Only Ports (CLI/chat) is a durable test double;
//! Missions, migrations, SQLite/WAL, turn ledger and recovery are production code.
//! Test folders are intentionally retained: the mandate forbids deletion.
#![cfg(windows)]

mod sol_f_support;
use codevalanche_missions::{
    model::COORDINATOR,
    turns::{TurnEnd, TurnOrigin},
    AgentState, Phase, Role,
};
use serde_json::json;
use sol_f_support::*;
use std::{
    collections::BTreeMap,
    sync::{Arc, Barrier},
};

#[test]
fn sol_f_01_crash_after_worker_admission_recovers_the_same_run_once() {
    if std::env::var_os("SOL_F_CHILD_ROOT").is_some() {
        return sol_f_child();
    }
    let root = proof_dir("worker-admission");
    crash_at(&root, "worker-admission");
    let (m, runtime) = reopen(&root);
    let admitted = runtime.runs(Role::Agent);
    assert_eq!(admitted.len(), 1, "crash must be after durable admission");
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let agents = m.store.agents(WS).unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(
        agents[0].run_id.as_deref(),
        Some(admitted[0].as_str()),
        "Z9: restart must reconnect the run accepted before the app died"
    );
    assert_eq!(agents[0].state, AgentState::Working);
    assert_eq!(runtime.runs(Role::Agent), admitted, "no second admission");
    assert_eq!(
        m.store.agent_turns(WS, &agents[0].agent_id).unwrap().len(),
        1
    );
    integrity(&m);
}

#[test]
fn sol_f_02_kill_mid_turn_restart_keeps_three_runs_and_queued_owner_messages() {
    let root = proof_dir("mid-turn");
    crash_at(&root, "mid-turn");
    let expected = manifest(&root);
    assert_eq!(
        expected.len(),
        3,
        "three owner messages were durable before the kill"
    );
    let (m, r) = reopen(&root);
    let first = r.runs(Role::Agent);
    assert_eq!(first.len(), 3);
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    assert_eq!(
        r.runs(Role::Agent),
        first,
        "restart must reuse the still-live runs"
    );
    assert_eq!(
        m.store
            .agents(WS)
            .unwrap()
            .iter()
            .filter(|a| a.state == AgentState::Working)
            .count(),
        3
    );
    assert_events(&m, &expected);
    finish_agents(&m, &r, "initial completed");
    assert_eq!(
        r.runs(Role::Agent).len(),
        6,
        "each queued message starts one follow-up"
    );
    finish_agents(&m, &r, "follow-up completed");
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    assert_eq!(r.runs(Role::Agent).len(), 6);
    assert_events(&m, &expected);
    for a in m.store.agents(WS).unwrap() {
        assert_eq!(m.store.agent_turns(WS, &a.agent_id).unwrap().len(), 2);
        assert!(a.last_answer.unwrap().starts_with("follow-up completed"));
    }
    assert!(inbox(&m)
        .iter()
        .filter(|row| expected.contains_key(&row.0))
        .all(|row| row.3));
    assert_owner_delivery(&r, &expected);
    integrity(&m);
}

#[test]
fn sol_f_03_simulated_pc_reboot_closes_old_runs_and_resumes_without_duplicates() {
    let root = proof_dir("cold-reboot");
    crash_at(&root, "mid-turn");
    let expected = manifest(&root);
    let (m, r) = reopen(&root);
    let initial = r.runs(Role::Agent);
    r.cold_boot(); // All test runtime processes are gone; persisted journals remain.
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    for run in &initial {
        let row = m.store.turn_of_run(run).unwrap().unwrap();
        assert_eq!(
            row.end,
            Some(TurnEnd::Interrupted),
            "reboot is never a successful finish"
        );
    }
    assert_events(&m, &expected);
    assert_eq!(
        r.runs(Role::Agent).len(),
        6,
        "one recovery admission per interrupted agent"
    );
    finish_agents(&m, &r, "after reboot");
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    assert_eq!(
        r.runs(Role::Agent).len(),
        6,
        "poll replay never restarts again"
    );
    assert_events(&m, &expected);
    assert!(inbox(&m)
        .iter()
        .filter(|row| expected.contains_key(&row.0))
        .all(|row| row.3));
    assert_owner_delivery(&r, &expected);
    integrity(&m);
}

#[test]
fn sol_f_04_kill_after_wake_admission_reuses_saved_batch_and_exact_event_ids() {
    let root = proof_dir("wake-admission");
    crash_at(&root, "wake-admission");
    let expected = manifest(&root);
    let (m, r) = reopen(&root);
    let original = r.runs(Role::Coordinator);
    assert_eq!(original.len(), 1);
    let batch = m
        .store
        .prepared_wake(WS)
        .unwrap()
        .expect("prepared group survived crash");
    assert_eq!(
        batch.event_ids,
        expected.keys().copied().collect::<Vec<_>>()
    );
    // A new event after the crash must never be ACKed as part of the old group.
    let source = m.store.agents(WS).unwrap()[0].agent_id.clone();
    let fresh = m
        .store
        .push_inbox(WS, COORDINATOR, &source, "SOL-F-NEW-EVENT")
        .unwrap();
    m.tick(WS).unwrap();
    assert_eq!(r.runs(Role::Coordinator), original);
    assert_eq!(
        m.store
            .delivered_by(&original[0])
            .unwrap()
            .iter()
            .map(|e| e.id)
            .collect::<Vec<_>>(),
        batch.event_ids
    );
    assert!(m
        .store
        .pending_inbox(WS, COORDINATOR)
        .unwrap()
        .iter()
        .any(|e| e.id == fresh));
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    assert_eq!(r.runs(Role::Coordinator), original);
    assert_events(&m, &expected);
    integrity(&m);
}

#[test]
fn sol_f_05_kill_after_chat_commit_posts_result_once_and_keeps_full_answer() {
    let root = proof_dir("post-committed");
    crash_at(&root, "post-committed");
    let (m, r) = reopen(&root);
    assert_eq!(r.count_posts(), 1, "chat commit happened before kill");
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    assert_eq!(
        r.count_posts(),
        1,
        "post retry uses the original message id"
    );
    assert_eq!(
        m.store.posts(WS).unwrap().len(),
        1,
        "domain receipt recovered once"
    );
    let agents = m.store.agents(WS).unwrap();
    let turns = m.store.agent_turns(WS, &agents[0].agent_id).unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns[0].answer.as_deref(),
        Some("SOL-F whole answer șț 日本語")
    );
    assert_eq!(turns[0].end, Some(TurnEnd::Finished));
    assert_eq!(
        agents[0].last_answer.as_deref(),
        Some("SOL-F whole answer șț 日本語")
    );
    integrity(&m);
}

#[test]
fn sol_f_06_kill_inside_sqlite_transaction_keeps_committed_rows_only() {
    let root = proof_dir("sqlite-transaction");
    crash_at(&root, "sqlite-transaction");
    let (m, _r) = reopen(&root);
    let expected = manifest(&root);
    assert_events(&m, &expected);
    assert!(
        !inbox(&m).iter().any(|row| row.2 == "SOL-F-UNCOMMITTED"),
        "half a transaction must not survive"
    );
    assert_eq!(m.store.agents(WS).unwrap().len(), 3);
    integrity(&m);
}

#[test]
fn sol_f_07_eight_hours_compressed_preserves_288_turns_and_event_accounting() {
    let root = proof_dir("compressed-eight-hours");
    let (mut m, mut r) = reopen(&root);
    seed(&m);
    let agents = start_three_or_one(&m, 3);
    let mut expected = BTreeMap::new();
    // 96 intervals x five minutes: eight logical hours, no wall-clock delay.
    // Three native turn hooks are replayed each interval to exercise deduplication.
    for interval in 0..96 {
        for a in &agents {
            let current = m.store.agent(&a.agent_id).unwrap().unwrap();
            let run = current.run_id.as_deref().unwrap();
            let answer = format!("SOL-F-ANSWER-{interval}-{} șț 日本語", a.agent_id);
            let started = m
                .on_agent_turn_started(WS, &a.conversation_id, run, TurnOrigin::Coordinator, None)
                .unwrap();
            let replay = m
                .on_agent_turn_started(WS, &a.conversation_id, run, TurnOrigin::Coordinator, None)
                .unwrap();
            assert_eq!(started.turn_no, replay.turn_no);
            r.set(run, Phase::Finished, &answer, 2);
            for _ in 0..2 {
                m.on_agent_turn_finished(
                    WS,
                    &a.conversation_id,
                    run,
                    TurnEnd::Finished,
                    &answer,
                    None,
                    None,
                    None,
                    json!({}),
                )
                .unwrap();
            }
            let body = format!("SOL-F-EVENT-{interval}-{}", a.agent_id);
            let id = m
                .store
                .push_inbox(WS, COORDINATOR, &a.agent_id, &body)
                .unwrap();
            expected.insert(id, body);
        }
        r.finish_coordinators();
        r.advance(300_000);
        m.tick(WS).unwrap();
        if interval < 95 {
            for a in &agents {
                m.message_agent(
                    WS,
                    &a.agent_id,
                    &format!("Next interval {}", interval + 1),
                    false,
                )
                .unwrap();
            }
        }
        if interval == 31 || interval == 63 {
            // Close every connection and every volatile map, then open from disk.
            let logical_now = codevalanche_missions::Ports::now_ms(&*r);
            drop(m);
            drop(r);
            (m, r) = reopen(&root);
            r.clock
                .store(logical_now, std::sync::atomic::Ordering::SeqCst);
        }
    }
    for _ in 0..3 {
        r.finish_coordinators();
        m.tick(WS).unwrap();
    }
    assert_events(&m, &expected);
    assert_eq!(expected.len(), 288);
    let actual_events = inbox(&m)
        .iter()
        .filter(|row| row.2.starts_with("SOL-F-EVENT-"))
        .count();
    assert_eq!(actual_events, 288, "no duplicate event bodies with new ids");
    assert!(inbox(&m)
        .iter()
        .filter(|row| expected.contains_key(&row.0))
        .all(|row| row.3));
    let mut total = 0;
    for a in agents {
        let rows = m.store.agent_turns(WS, &a.agent_id).unwrap();
        assert_eq!(rows.len(), 96);
        for (interval, row) in rows.iter().enumerate() {
            assert_eq!(
                row.answer.as_deref(),
                Some(format!("SOL-F-ANSWER-{interval}-{} șț 日本語", a.agent_id).as_str())
            );
            assert_eq!(row.turn_no, interval as u64 + 1);
            assert_eq!(row.end, Some(TurnEnd::Finished));
        }
        total += rows.len();
    }
    assert_eq!(r.runs(Role::Agent).len(), 288);
    assert_eq!(r.count_posts(), 288, "one chat result per logical turn");
    assert_eq!(
        m.store.posts(WS).unwrap().len(),
        288,
        "one durable result receipt per turn"
    );
    assert_eq!(
        codevalanche_missions::Ports::now_ms(&*r) - START_MS,
        8 * 60 * 60 * 1000
    );
    assert_eq!(total, 288);
    println!(
        "SOL-F COMPRESSED logical_hours=8 agents=3 turns={total} event_manifest=288 restarts=2"
    );
    integrity(&m);
}

#[test]
fn sol_f_08_three_parallel_callbacks_replayed_twice_create_one_result_each() {
    let root = proof_dir("three-parallel");
    let (m, r) = reopen(&root);
    seed(&m);
    let agents = start_three_or_one(&m, 3);
    assert_eq!(
        agents
            .iter()
            .filter(|a| a.state == AgentState::Working)
            .count(),
        3
    );
    let m = Arc::new(m);
    let gate = Arc::new(Barrier::new(4));
    let mut handles = vec![];
    for a in agents.clone() {
        let m = m.clone();
        let r = r.clone();
        let gate = gate.clone();
        handles.push(std::thread::spawn(move || {
            let run = a.run_id.as_deref().unwrap();
            let answer = format!("SOL-F-PARALLEL-{}", a.agent_id);
            gate.wait();
            r.set(run, Phase::Finished, &answer, 2);
            for _ in 0..2 {
                m.on_agent_turn_started(WS, &a.conversation_id, run, TurnOrigin::Coordinator, None)
                    .unwrap();
                m.on_agent_turn_finished(
                    WS,
                    &a.conversation_id,
                    run,
                    TurnEnd::Finished,
                    &answer,
                    None,
                    None,
                    None,
                    json!({}),
                )
                .unwrap();
            }
        }));
    }
    gate.wait();
    for h in handles {
        h.join().unwrap();
    }
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    assert_eq!(r.runs(Role::Agent).len(), 3);
    assert_eq!(r.count_posts(), 3);
    for a in agents {
        let rows = m.store.agent_turns(WS, &a.agent_id).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].answer.as_deref(),
            Some(format!("SOL-F-PARALLEL-{}", a.agent_id).as_str())
        );
    }
    println!("SOL-F PARALLEL active_agents=3 callback_threads=3 duplicate_callbacks=2 results=3");
    integrity(&m);
}

/// Runs only in a new owned OS process, which `crash_at` starts as a copy of
/// `CHILD_HOST_TEST` with `SOL_F_CHILD_ROOT` set; the parent kills it at a marker.
fn sol_f_child() {
    let root = std::path::PathBuf::from(std::env::var_os("SOL_F_CHILD_ROOT").unwrap());
    let scenario = std::env::var("SOL_F_CHILD_SCENARIO").unwrap();
    let (m, runtime) = reopen(&root);
    seed(&m);
    match scenario.as_str() {
        "worker-admission" => {
            runtime.arm(&scenario);
            start_three_or_one(&m, 1);
        }
        "mid-turn" => {
            runtime.set("owner-run", Phase::Running, "", 1);
            start_three_or_one(&m, 3);
            let expected = queued_owner_messages(&m);
            save_manifest(&root, &expected);
            runtime.arm(&scenario);
            runtime.checkpoint(&scenario);
        }
        "wake-admission" => {
            let agent = start_three_or_one(&m, 1).remove(0);
            let mut expected = BTreeMap::new();
            for body in ["SOL-F-WAKE-E1", "SOL-F-WAKE-E2"] {
                let id = m
                    .store
                    .push_inbox(WS, COORDINATOR, &agent.agent_id, body)
                    .unwrap();
                expected.insert(id, body.into());
            }
            save_manifest(&root, &expected);
            runtime.arm(&scenario);
            m.tick(WS).unwrap();
        }
        "post-committed" => {
            runtime.set("owner-run", Phase::Running, "", 1);
            let agent = start_three_or_one(&m, 1).remove(0);
            runtime.set(
                agent.run_id.as_deref().unwrap(),
                Phase::Finished,
                "SOL-F whole answer șț 日本語",
                2,
            );
            runtime.arm(&scenario);
            m.tick(WS).unwrap();
        }
        "sqlite-transaction" => {
            start_three_or_one(&m, 3);
            let expected = queued_owner_messages(&m);
            save_manifest(&root, &expected);
            runtime.arm(&scenario);
            m.store.transaction(move |db,now| {
                db.execute("INSERT INTO missions_inbox(workspace_id,recipient,kind,body,created_at_ms) VALUES (?1,'coordinator','test','SOL-F-UNCOMMITTED',?2)",rusqlite::params![WS,now])?;
                runtime.checkpoint("sqlite-transaction"); Ok(())
            }).unwrap();
        }
        _ => panic!("unknown child scenario: {scenario}"),
    }
    panic!("checkpoint not reached: {scenario}");
}
