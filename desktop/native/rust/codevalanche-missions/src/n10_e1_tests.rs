//! n10 E1 acceptance (MANDAT-FINAL "E1 — Anunțuri cu prioritate și treziri
//! grupate", K8.1–K8.3, K8.7–K8.10): the official `n10_e1_*` tests. The
//! frozen probes `n10_p09`, `p10`, `p12`, `p16` run under `n10-probes`.

use super::*;
use crate::engine::{ChatRow, EVENTS_PER_WAKE, INFORM_BATCH_MS};
use crate::model::{EventKind, Priority};
use crate::owner_actions::OwnerAction;
use crate::text::Code;

fn wakes(fake: &Fake) -> Vec<(String, RunStart)> {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).cloned().collect()
}

/// Every coordinator wake ends, so the coordinator is free at the next event.
fn finish_wakes(fake: &Fake) {
    for (run, _) in wakes(fake) {
        if fake.w().runs.get(&run).is_none_or(|o| o.phase != Phase::Finished) {
            fake.finish(&run);
        }
    }
}

fn agent(missions: &Missions, index: usize) -> Agent {
    let mut agents = missions.store.agents(WS).unwrap();
    agents.sort_by_key(|a| a.title.clone());
    agents.remove(index)
}

fn run_of(missions: &Missions, index: usize) -> String {
    agent(missions, index).run_id.expect("the agent runs")
}

/// B2-limita2 (decision 3A): there is no agent limit any more, so every agent
/// of the call already runs at once; nothing to set.
fn set_parallel(_missions: &Missions, _n: usize) {}

/// `n` agents of one call, all running at once; the coordinator is free.
fn running(n: usize) -> (tempfile::TempDir, Missions, Fake) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    set_parallel(&missions, n);
    assert_eq!(start(&missions, "call_e1", n)["ok"], true);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    for _ in 0..n {
        missions.tick(WS).unwrap();
    }
    // No PC-wide agent limit (NATIV B2-limita): every agent runs.
    let runs = missions.store.agents(WS).unwrap().iter().filter(|a| a.run_id.is_some()).count();
    assert_eq!(runs, n, "control: every agent runs");
    (dir, missions, fake)
}

fn fail_for_good(missions: &Missions, fake: &Fake, index: usize) {
    let a = agent(missions, index);
    missions.store.update_agent(&a.agent_id, None, |a| { a.restarts = 1; Ok(()) }).unwrap();
    fake.set(a.run_id.as_deref().unwrap(), Phase::Failed, "", 7);
}

#[test]
fn n10_e1_01_five_agents_finish_in_40s() {
    let (_dir, missions, fake) = running(5);
    let rows_before = fake.posts_len();
    for i in 0..5 {
        if i > 0 {
            fake.advance(10_000);
        }
        fake.set(&run_of(&missions, i), Phase::Finished, &format!("Result {i}"), 5);
        missions.tick(WS).unwrap();
        assert_eq!(fake.posts_len(), rows_before + i + 1, "the row of result {i} is written at once, without a model turn");
        finish_wakes(&fake);
    }
    let woke = wakes(&fake);
    assert!(woke.len() <= 2, "five results over 40 s: {} wakes", woke.len());
    let prompts: String = woke.iter().map(|(_, s)| s.prompt.clone()).collect();
    for i in 0..5 {
        assert!(prompts.contains(&format!("Result {i}")), "result {i} reached the coordinator");
    }
}

#[test]
fn n10_e1_03_long_owner_message_full_text_readable() {
    let (_dir, missions, fake) = running(2);
    let a = agent(&missions, 0);
    let full = "ă🦀".repeat(2_500);
    assert_eq!(full.chars().count(), 5_000);
    fake.w().chats.insert(a.conversation_id.clone(), vec![ChatRow { role: "user".into(), at: "2026-11-15T08:00:00Z".into(), text: full.clone() }]);
    missions.on_owner_message(WS, &a.conversation_id, "run_owner_msg", &full).unwrap();
    // K8.3: the event carries the first 1,000 characters, the message id and `truncated`.
    let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
    let event = pending.iter().find(|i| i.event == Some(EventKind::OwnerWrote)).expect("the owner's message is an event");
    assert!(event.body.contains("messageId: run_owner_msg; truncated: true"), "{}", event.body);
    assert!(event.body.contains(&full.chars().take(1_000).collect::<String>()));
    assert!(!event.body.contains(&full.chars().take(1_001).collect::<String>()), "only the preview rides the wake");
    // The whole text stays readable.
    let read = tools::call(&missions, WS, "read", "missions_read_agent", &args(json!({"agent": a.agent_id})));
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["messages"][0]["text"], full);
    // And it wakes the coordinator now (`decide`), with the preview.
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 1);
    assert!(woke[0].1.prompt.contains("truncated: true"));
}

#[test]
fn n10_e1_05_question_does_not_start_30s_clock() {
    let (_dir, missions, fake) = running(2);
    let a = agent(&missions, 0);
    let card = json!({"kind": "question", "question": "Which variant?", "options": ["A", "B"]});
    fake.w().requests.insert(a.run_id.clone().unwrap(), card.clone());
    fake.set(a.run_id.as_deref().unwrap(), Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    let read = tools::call(&missions, WS, "read", "missions_read_agent", &args(json!({"agent": a.agent_id})));
    assert_eq!(read["waitingFor"], card, "control: the question is visible at once");
    // f26 (21 Nov 2026): a helper's question goes to the coordinator at once,
    // which may answer it itself; only an approval keeps the 120 s clock.
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 1, "a question: one wake, at once");
    fake.advance(crate::watchdog::UNANSWERED_WAKE_MS + INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 1, "once per question");
}

#[test]
fn n10_e1_06_decide_wakes_immediately_when_free() {
    let (_dir, missions, fake) = running(2);
    fail_for_good(&missions, &fake, 0);
    let before = fake.w().now_for_tests();
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().now_for_tests(), before, "no time passed");
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 1, "a failed agent wakes the coordinator in the same tick");
    assert!(woke[0].1.prompt.contains(&agent(&missions, 0).title));
}

#[test]
fn n10_e1_07_inform_waits_for_a_decision() {
    let (_dir, missions, fake) = running(4);
    for i in 0..3 {
        if i > 0 {
            fake.advance(10_000);
        }
        fake.set(&run_of(&missions, i), Phase::Finished, &format!("inform-{i}"), 5);
        missions.tick(WS).unwrap();
    }
    fake.advance(31_000);
    missions.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty(), "partial results do not wake after the former deadline");
    fake.set(&run_of(&missions, 3), Phase::Finished, "final result", 5);
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 1, "the group completing wakes once");
    for i in 0..3 {
        assert!(woke[0].1.prompt.contains(&format!("inform-{i}")), "all three ride the wake");
    }
}

#[test]
fn progress_stays_visible_without_waking_the_coordinator() {
    let (_dir, missions, fake) = running(3);
    let mut progress = Vec::new();
    for index in 0..20 {
        let worker = agent(&missions, index % 3);
        progress.push(missions.store.push_event(WS, &worker.agent_id, &format!("Progress {}", index + 1), EventKind::LongStep).unwrap());
        missions.tick(WS).unwrap();
        fake.advance(31_000);
        missions.tick(WS).unwrap();
        finish_wakes(&fake);
        missions.tick(WS).unwrap();
    }
    let progress_wakes = wakes(&fake).len();
    let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
    let visible = pending.iter().filter(|event| progress.contains(&event.id)).count();
    for index in 0..3 {
        fake.set(&run_of(&missions, index), Phase::Finished, &format!("Result {index}"), 5);
    }
    missions.tick(WS).unwrap();
    let all = wakes(&fake);
    println!("worker_count=3 progress_count={} progress_wakes={progress_wakes} pending_progress={visible} all_wakes={}", progress.len(), all.len());
    assert_eq!(progress_wakes, 0);
    assert_eq!(visible, 20);
    assert_eq!(all.len(), 1, "the completed group still wakes the coordinator");
    assert!(all[0].1.prompt.contains("Result 2"));
}

#[test]
fn n10_e1_08_quiet_rides_next_wake() {
    let (_dir, missions, fake) = running(2);
    let a = agent(&missions, 0);
    missions.owner_did(WS, &a.agent_id, OwnerAction::Renamed, Some("Renamed by the owner")).unwrap();
    let quiet = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
    assert_eq!(quiet.len(), 1);
    assert_eq!(quiet[0].priority(), Priority::Quiet);
    for _ in 0..10 {
        fake.advance(30_000);
        missions.tick(WS).unwrap();
    }
    assert!(wakes(&fake).is_empty(), "five minutes: a rename never wakes by itself");
    fake.set(&run_of(&missions, 0), Phase::Finished, "first result", 5);
    fake.set(&run_of(&missions, 1), Phase::Finished, "later result", 5);
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 1);
    assert!(woke[0].1.prompt.contains("Renamed by the owner"), "{}", woke[0].1.prompt);
    assert!(missions.store.delivered_by(&woke[0].0).unwrap().iter().any(|i| i.id == quiet[0].id), "the quiet note rode that wake");
}

/// X5 (Maintainer 15 Nov 08:10: a row, not a card).
#[test]
fn n10_e1_09_coordinator_quota_paused() {
    let (_dir, missions, fake) = running(3);
    let woke_before = wakes(&fake).len();
    let coordinator = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    fake.set(&coordinator, Phase::QuotaPaused, "", 2);
    let rows_before = fake.posts_len();
    for i in 0..3 {
        fake.set(&run_of(&missions, i), Phase::Finished, &format!("done {i}"), 5);
    }
    missions.tick(WS).unwrap();
    fake.advance(10 * 60_000);
    missions.tick(WS).unwrap();
    let posts = fake.w().posts[rows_before..].to_vec();
    let results = posts.iter().filter(|(_, body)| body.contains("done ")).count();
    assert_eq!(results, 3, "the three rows are written: {posts:?}");
    let limit: Vec<_> = posts.iter().filter(|(_, body)| body.ends_with("[codevalanche:missions.coordinatorPlanLimit]")).collect();
    assert_eq!(limit.len(), 1, "one row says what the owner can do, once: {posts:?}");
    assert!(limit[0].1.starts_with("From Coordinator (cwc_coord), run "), "{}", limit[0].1);
    assert_eq!(missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().len(), 3, "the events are kept");
    assert!(missions.store.open_owner_cards(WS).unwrap().is_empty(), "no card (Maintainer: no new cards)");
    assert_eq!(wakes(&fake).len(), woke_before, "no wake while paused");
    assert!(fake.w().cancels.is_empty(), "no agent is stopped");

    // The owner restarts it (or the limit resets): the events go in one wake.
    fake.set(&coordinator, Phase::Finished, "", 3);
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), woke_before + 1);
    for i in 0..3 {
        assert!(woke.last().unwrap().1.prompt.contains(&format!("done {i}")));
    }
}

#[test]
fn n10_e1_12_resume_summary_after_idle() {
    let (_dir, missions, fake) = running(4);
    fail_for_good(&missions, &fake, 0);
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 1);
    assert!(!wakes(&fake)[0].1.prompt.starts_with("State of the project"), "a coordinator just at work gets no summary");
    finish_wakes(&fake);
    missions.tick(WS).unwrap();
    fake.advance(31 * 60_000);
    missions.tick(WS).unwrap();
    fail_for_good(&missions, &fake, 1);
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 2);
    let prompt = &woke[1].1.prompt;
    assert!(prompt.starts_with("State of the project from the app"), "{prompt}");
    let summary = prompt.split("\n\n").next().unwrap();
    assert!(summary.len() <= text::RESUME_SUMMARY_MAX_BYTES);
    for i in 0..4 {
        assert!(summary.contains(&format!("\"Task {i}\"")), "agent {i} is in the summary: {summary}");
    }
}

#[test]
fn n10_e1_13_resume_summary_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    set_parallel(&missions, 4);
    start(&missions, "call_e1", 4);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    fail_for_good(&missions, &fake, 0);
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 1);
    finish_wakes(&fake);
    missions.tick(WS).unwrap();

    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    fail_for_good(&missions, &fake, 1);
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 2);
    let prompt = &woke[1].1.prompt;
    assert!(prompt.starts_with("State of the project from the app"), "{prompt}");
    let summary = prompt.split("\n\n").next().unwrap();
    assert!(summary.len() <= text::RESUME_SUMMARY_MAX_BYTES);
    for i in 0..4 {
        assert!(summary.contains(&format!("\"Task {i}\"")), "agent {i} is in the summary: {summary}");
    }
    // Only the first wake after the restart.
    finish_wakes(&fake);
    missions.tick(WS).unwrap();
    fail_for_good(&missions, &fake, 2);
    missions.tick(WS).unwrap();
    assert!(!wakes(&fake)[2].1.prompt.starts_with("State of the project"));
}

#[test]
fn a_project_created_in_this_session_gets_no_restart_summary_at_its_first_wake() {
    // 1.1.73.6 (retest 23 Nov): a project made this session got "State of the
    // project ... the app restarted" 35 s after the coordinator's own report.
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.advance(10_000);
    start(&missions, "call_e1", 2);
    fake.set("run_coord_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    fake.advance(20_000);
    fake.set("run_coord_1", Phase::Finished, "", 2);
    missions.tick(WS).unwrap();
    assert!(missions.store.last_coordinator_activity(WS).unwrap().is_some(), "control: the turn end was kept");
    fake.advance(35_000);
    fail_for_good(&missions, &fake, 0);
    missions.tick(WS).unwrap();
    let woke = wakes(&fake);
    assert_eq!(woke.len(), 1);
    assert!(!woke[0].1.prompt.starts_with("State of the project"), "{}", woke[0].1.prompt);
}

#[test]
fn n10_e1_14_decide_survives_batch_cap() {
    let (_dir, missions, fake) = running(2);
    let a = agent(&missions, 0);
    let mut decide = Vec::new();
    for i in 0..60 {
        let event = if matches!(i, 52 | 55 | 58) { EventKind::AgentFailed } else { EventKind::AgentFinished };
        let id = missions.store.push_event(WS, &a.agent_id, &format!("event {i}"), event).unwrap();
        if event == EventKind::AgentFailed {
            decide.push(id);
        }
    }
    assert_eq!(decide.len(), 3, "control: three decide after the 50th");
    let all: Vec<i64> = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().iter().map(|i| i.id).collect();
    assert_eq!(all.len(), 60);
    missions.tick(WS).unwrap();
    let first = wakes(&fake);
    assert_eq!(first.len(), 1, "a decide wakes at once");
    let taken: Vec<i64> = missions.store.delivered_by(&first[0].0).unwrap().iter().map(|i| i.id).collect();
    assert!(taken.len() <= EVENTS_PER_WAKE);
    assert_eq!(taken.len(), EVENTS_PER_WAKE, "a full group");
    assert!(decide.iter().all(|id| taken.contains(id)), "every decide goes in the first group: {taken:?}");
    assert_eq!(taken[..EVENTS_PER_WAKE - 3], all[..EVENTS_PER_WAKE - 3], "then the oldest");
    finish_wakes(&fake);
    fake.advance(INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 1, "remaining progress cannot start a second wake");
    let next = missions.store.push_event(WS, &a.agent_id, "file conflict", EventKind::FileConflict).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 2, "the conflict still wakes the coordinator");
    let mut delivered: Vec<i64> = wakes(&fake).iter().flat_map(|(run, _)| missions.store.delivered_by(run).unwrap()).map(|i| i.id).collect();
    assert_eq!(delivered.iter().filter(|id| **id == next).count(), 1);
    delivered.retain(|id| *id != next);
    delivered.sort_unstable();
    assert_eq!(delivered, all, "all 60 arrive, none twice, no decide lost");
}

#[test]
fn n10_e1_15_priority_table() {
    use EventKind::*;
    let table = [
        (AgentFailed, Priority::Decide),
        (QuestionUnanswered, Priority::Decide),
        (OwnerWrote, Priority::Decide),
        (FileConflict, Priority::Decide),
        (CallFinished, Priority::Decide),
        (OwnerAnswered, Priority::Decide),
        (EvidenceStale, Priority::Decide),
        (DeliveryProblem, Priority::Decide),
        (PossiblyStuck, Priority::Decide),
        (ProjectMessage, Priority::Decide),
        (AgentFinished, Priority::Inform),
        (QuestionAnswered, Priority::Inform),
        (Delivered, Priority::Inform),
        (LongStep, Priority::Inform),
        (DeliveryWaiting, Priority::Inform),
        (WatchNotice, Priority::Inform),
        (AppSignal, Priority::Inform),
        (OwnerAction, Priority::Quiet),
        (PeerNote, Priority::Quiet),
    ];
    assert_eq!(table.len(), EventKind::ALL.len(), "every type is in the table");
    for (kind, priority) in table {
        assert_eq!(kind.priority(), priority, "{}", kind.as_str());
        assert_eq!(EventKind::parse(kind.as_str()), Some(kind), "stored as {}", kind.as_str());
    }
    // The type is stored with the row and read back the same.
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    for kind in EventKind::ALL {
        missions.store.push_event(WS, "agent_x", kind.as_str(), kind).unwrap();
    }
    for item in missions.store.pending_inbox(WS, model::COORDINATOR).unwrap() {
        let kind = EventKind::parse(&item.body).unwrap();
        assert_eq!(item.event, Some(kind));
        assert_eq!(item.priority(), kind.priority());
    }
}

#[test]
fn n10_e1_16_stale_evidence_is_decide() {
    for (key, reason) in [("mergeStale", ""), ("mergeWaiting", "target_advanced")] {
        let event = crate::merge::event_of_merge(key, reason);
        assert_eq!(event, EventKind::EvidenceStale, "{key}/{reason}");
        assert_eq!(event.priority(), Priority::Decide, "{key}/{reason}");
    }
    // Held, failed, waiting long: decisions; waiting for the owner's click: information.
    for key in ["mergeHeld", "mergeFailed", "mergeStuck"] {
        assert_eq!(crate::merge::event_of_merge(key, "").priority(), Priority::Decide, "{key}");
    }
    assert_eq!(crate::merge::event_of_merge("mergeReady", "").priority(), Priority::Inform);
    assert_eq!(crate::merge::event_of_merge("merged", "").priority(), Priority::Inform);
}

/// n10 E1 × A2: A2's codes land in E1's fixed table with the same weight A2
/// gave them (`Code::priority`), so the two tables never disagree.
#[test]
fn n10_e1_17_the_a2_codes_wake_with_the_weight_a2_gave_them() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    for code in [Code::AgentFailed, Code::AgentNeedsYou, Code::AgentWaiting, Code::AgentRestarted, Code::AgentLongStep, Code::AgentPossiblyStuck, Code::AgentActionUnknown] {
        let event = missions.event_of_report(&agent, Some(code)).unwrap();
        assert_eq!(event.priority().as_str(), code.priority(), "{code:?} -> {event:?}");
    }
}
