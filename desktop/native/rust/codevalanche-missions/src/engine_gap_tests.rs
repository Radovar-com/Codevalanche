//! Cases the mutation run showed were unpinned: every task action from the Tasks
//! panel, the exact argument limits of `missions_start_agents`, `tick_all` doing
//! the work, and the calendar outside the common range. Replacing any of these with
//! a different operator or a constant left every other test green.

use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::sync::{mpsc, Arc};

use crate::engine::*;
use crate::engine_tests::{setup, WS};
use crate::*;

fn args(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

fn start_one(missions: &Missions) -> String {
    let answer = tools::call(
        missions,
        WS,
        "call_gap",
        "missions_start_agents",
        &args(json!({"agents": [{"title": "Task", "instructions": "Do it."}]})),
    );
    answer["agents"][0]["id"].as_str().unwrap().to_owned()
}

#[test]
fn every_task_action_does_what_its_name_says() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start_one(&missions);

    let unread = missions.task_action(WS, &id, None, "mark_unread", None).unwrap();
    assert!(unread.unread);
    let read = missions.task_action(WS, &id, None, "mark_read", None).unwrap();
    assert!(!read.unread);

    finish_current(&missions, &fake, &id);
    missions.task_action(WS, &id, None, "mark_unread", None).unwrap();
    let accepted = missions.task_action(WS, &id, None, "accept", None).unwrap();
    assert_eq!(accepted.state, AgentState::Done);
    assert!(!accepted.unread);
    missions.task_action(WS, &id, None, "mark_unread", None).unwrap();
    let as_is = missions.task_action(WS, &id, None, "accept_as_is", None).unwrap();
    assert_eq!(as_is.state, AgentState::Done);
    assert!(!as_is.unread);

    // Reopen and verify-again deliver the default sentence, or the owner's note.
    let starts_before = fake_started(&fake);
    missions.task_action(WS, &id, None, "reopen", None).unwrap();
    assert!(last_prompt(&fake).contains("The owner reopened this task. Continue it."));
    assert!(fake_started(&fake) > starts_before);
    finish_current(&missions, &fake, &id);
    missions.task_action(WS, &id, None, "verify_again", Some("   ")).unwrap();
    assert!(last_prompt(&fake).contains("verify your work again"));
    finish_current(&missions, &fake, &id);
    missions.task_action(WS, &id, None, "reopen", Some("  Use the red logo.  ")).unwrap();
    assert!(last_prompt(&fake).contains("Use the red logo."));

    let unknown = missions.task_action(WS, &id, None, "explode", None).unwrap_err();
    assert_eq!(unknown.code, "projects_task_action_invalid");
    let missing = missions.task_action(WS, "agent_nope", None, "accept", None).unwrap_err();
    assert_eq!(missing.code, "projects_task_not_found");
}

/// "Accepted" is said of the contents the owner accepted, so each is kept as it was then.
#[test]
fn accepted_work_keeps_what_its_files_were() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("site");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("report.md"), "one").unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.display().to_string());
    let id = start_one(&missions);
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    fake.w().written.insert(run, vec!["report.md".into()]);
    finish_current(&missions, &fake, &id);
    let task = |missions: &Missions| {
        let (project, agents) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agents(WS).unwrap());
        crate::views::overview(&project, &agents, false)["tasks"][0].clone()
    };
    assert!(task(&missions).get("acceptedFiles").is_none());
    missions.task_action(WS, &id, None, "accept_as_is", None).unwrap();
    std::fs::write(folder.join("report.md"), "two").unwrap();
    let hash = crate::verify::sha256_file(&{ let one = dir.path().join("one"); std::fs::write(&one, "one").unwrap(); one });
    assert_eq!(task(&missions)["acceptedFiles"], serde_json::json!([{"path": "report.md", "sha256": hash}]));
}

/// Plan .28 §5: "Reopen" or "Verify again" sent twice for the same view (the
/// first reply was lost) leaves one message for the agent, not two.
#[test]
fn reopen_sent_again_after_a_lost_reply_queues_one_message() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let id = start_one(&missions);
    for action in ["reopen", "verify_again"] {
        let seen = missions.store.agent(&id).unwrap().unwrap().revision;
        let before = missions.store.pending_inbox(WS, &id).unwrap().len();
        missions.task_action(WS, &id, Some(seen), action, None).unwrap();
        let again = missions.task_action(WS, &id, Some(seen), action, None).unwrap_err();
        assert_eq!(again.code, "projects_task_revision_stale", "{action}");
        assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), before + 1, "{action}: one message");
    }
}

/// Astra's audit (4 Dec): Reopen / Verify again interrupted after the view's
/// revision was taken but before its message was kept, then sent again,
/// leaves exactly one message: the revision and the message commit together.
#[test]
fn reopen_interrupted_before_its_message_was_kept_and_sent_again_queues_one_message() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let id = start_one(&missions);
    for (action, note) in [("reopen", "reopen once, please"), ("verify_again", "verify once, please")] {
        missions.store.update_project(WS, |p| { p.settings.finished_at_ms = Some(100); Ok(()) }).unwrap();
        let seen = missions.store.agent(&id).unwrap().unwrap().revision;
        let before = missions.store.pending_inbox(WS, &id).unwrap().len();
        *crate::store::FAIL_AFTER_OWNER_MESSAGE.lock().unwrap() = Some(note.to_owned());
        let interrupted = missions.task_action(WS, &id, Some(seen), action, Some(note));
        *crate::store::FAIL_AFTER_OWNER_MESSAGE.lock().unwrap() = None;
        assert!(interrupted.is_err(), "{action}: the fault interrupts the first attempt");
        assert!(missions.store.project(WS).unwrap().unwrap().finished(), "the failed command preserved the legacy finished mark");
        assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), before, "{action}: nothing half-kept");
        missions.task_action(WS, &id, Some(seen), action, Some(note)).unwrap_or_else(|e| panic!("{action}: the repeat goes through: {e:?}"));
        assert!(!missions.store.project(WS).unwrap().unwrap().finished());
        let after = missions.store.pending_inbox(WS, &id).unwrap();
        assert_eq!(after.len(), before + 1, "{action}: exactly one message");
        assert_eq!(after.last().unwrap().body, note);
    }
}

/// Astra's reverification (4 Dec): Reopen on a finished agent, with the app stopping
/// right after the message was kept. The agent must not stay stopped with the message
/// in its inbox: at the next start of the project it runs once, with that message.
#[test]
fn reopen_that_stops_right_after_its_message_was_kept_still_runs_the_agent_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start_one(&missions);
    finish_current(&missions, &fake, &id);
    let note = "continue once after the crash";
    let seen = missions.store.agent(&id).unwrap().unwrap().revision;
    *crate::store::CRASH_AFTER_MESSAGE_KEPT.lock().unwrap() = Some(note.to_owned());
    let stopped = missions.task_action(WS, &id, Some(seen), "reopen", Some(note));
    *crate::store::CRASH_AFTER_MESSAGE_KEPT.lock().unwrap() = None;
    assert!(stopped.is_err(), "the app stopped after the commit");
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Queued, "the message and the restart were kept together");
    let starts = fake_started(&fake);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(fake_started(&fake), starts + 1, "one run");
    assert!(last_prompt(&fake).contains(note), "the run carries the message");
    assert!(missions.store.pending_inbox(WS, &id).unwrap().is_empty(), "nothing left waiting");
    let again = missions.task_action(WS, &id, Some(seen), "reopen", Some(note)).unwrap_err();
    assert_eq!(again.code, "projects_task_revision_stale", "the repeat of the same view adds nothing");
}

/// Astra's audit (4 Dec): archiving while the runtime's journal cannot be
/// read must not take that for "no turn running". The mission stays open,
/// naming the agent; once the journal reads again, archive goes through, and
/// archiving a second time is the same.
#[test]
fn archive_while_the_journal_cannot_be_read_keeps_the_mission_open() {
    use crate::engine::Phase;
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let _ = start_one(&missions);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    if let Some(run) = agent.run_id.as_deref() {
        fake.set(run, Phase::Finished, "done", 2);
    }
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    fake.w().admitted.push("<unreadable>".to_owned());
    let refused = missions.archive(WS).unwrap_err();
    assert_eq!(refused.code, "projects_archive_unconfirmed");
    assert_eq!(refused.running, [agent.title.clone(), "coordinator".to_owned()], "the coordinator cannot be told apart either");
    fake.w().admitted.clear();
    assert_eq!(missions.archive(WS).unwrap().lifecycle, crate::model::Lifecycle::Archived);
    assert_eq!(missions.archive(WS).unwrap().lifecycle, crate::model::Lifecycle::Archived);
}

/// Astra's reverification (4 Dec): a coordinator turn a slash command or an answered
/// question started, without publishing its run id, keeps a mission with no agents open;
/// the archive goes through once the runtime says that conversation has no turn.
#[test]
fn archive_waits_for_a_coordinator_turn_whose_run_id_was_never_published() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(missions.store.agents(WS).unwrap().is_empty(), "a mission with no agents");
    fake.w().admitted.push(project.coordinator_conversation_id.clone());
    let refused = missions.archive(WS).unwrap_err();
    assert_eq!(refused.code, "projects_archive_unconfirmed");
    assert_eq!(refused.running, ["coordinator".to_owned()]);
    fake.w().admitted.push("<unreadable>".to_owned());
    assert_eq!(missions.archive(WS).unwrap_err().running, ["coordinator".to_owned()], "an unreadable journal waits too");
    fake.w().admitted.clear();
    assert_eq!(missions.archive(WS).unwrap().lifecycle, crate::model::Lifecycle::Archived);
}

/// Astra's reverification (4 Dec): the owner's Stop while the runtime's journal cannot
/// be read. The card must not say "stopped" before the runtime confirms the turn ended:
/// it says "stopping", and once the journal reads again and the run has ended, the
/// reason goes.
#[test]
fn stop_while_the_journal_cannot_be_read_says_stopping_until_the_end_is_confirmed() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start_one(&missions);
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.clone().unwrap();
    fake.w().unreadable.push(run.clone());
    let stopped = missions.task_action(WS, &id, None, "stop", None).unwrap();
    assert_eq!(stopped.state, AgentState::Cancelled);
    assert_eq!(stopped.waiting_reason.as_deref(), Some(STOPPING), "not confirmed yet");
    let project = missions.store.project(WS).unwrap().unwrap();
    let view = crate::views::overview(&project, &[stopped.clone()], false);
    let task = &view["tasks"][0];
    assert_eq!(task["state"], "working");
    assert_eq!(task["stopping"], true);
    assert_eq!(task["ownerStatus"]["group"], "working");
    assert!(missions.store.turn_of_run(&run).unwrap().unwrap().end.is_none());
    let stop_post = format!("{}:{id}:{run}", crate::text::Code::AgentStopped.key());
    assert!(!missions.store.has_post(&stop_post).unwrap());
    assert_eq!(missions.task_action(WS, &id, None, "accept_as_is", None).unwrap_err().code, "projects_task_stop_required");
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().waiting_reason.as_deref(), Some(STOPPING), "still unreadable");
    fake.w().unreadable.clear();
    fake.finish(&run);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().waiting_reason, None, "the end is confirmed");
    assert!(missions.store.has_post(&stop_post).unwrap());
}

#[test]
fn stop_an_idle_owner_turn_and_reopen_with_an_unreadable_journal_waits_for_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start_one(&missions);
    finish_current(&missions, &fake, &id);
    let agent = missions.store.agent(&id).unwrap().unwrap();
    let direct = "run_direct_owner";
    fake.set(direct, Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &agent.conversation_id, direct).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
    fake.w().slow_cancel = true;
    // The lossy observation has no run to return; observe_known reports that
    // the journal is unavailable rather than that the run has disappeared.
    fake.w().runs.remove(direct);
    fake.w().unreadable.push(direct.into());
    let starts = fake.started_len();
    let stopped = missions.task_action(WS, &id, None, "stop", None).unwrap();
    assert!(stopped.stopping());
    assert!(fake.w().cancels.iter().any(|run| run == direct));
    missions.task_action(WS, &id, Some(stopped.revision), "reopen", Some("continue after Stop")).unwrap();
    fake.advance_for_tests(60_000);
    missions.tick(WS).unwrap();
    assert!(fake.w().cancels.iter().filter(|run| *run == direct).count() >= 2);
    assert_eq!(fake.agent_starts_since(starts), 0);
    fake.w().unreadable.clear();
    fake.set(direct, Phase::Cancelled, "", 2);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(fake.agent_starts_since(starts), 1);
}

#[test]
fn a_stopped_mission_still_polls_an_unconfirmed_stop_without_restarting_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start_one(&missions);
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    fake.w().slow_cancel = true;
    missions.stop_agent(WS, &id, true).unwrap();
    missions.store.update_project(WS, |p| { p.lifecycle = Lifecycle::Stopped; Ok(()) }).unwrap();
    let starts = fake.started_len();
    fake.advance_for_tests(60_000);
    assert!(missions.tick_all().is_empty());
    assert_eq!(fake.w().cancels.iter().filter(|r| **r == run).count(), 2);
    fake.set(&run, Phase::Cancelled, "", 2);
    assert!(missions.tick_all().is_empty());
    assert!(!missions.store.agent(&id).unwrap().unwrap().stopping());
    assert_eq!(fake.started_len(), starts);
}

fn fake_started(fake: &crate::engine_tests::Fake) -> usize {
    fake.started_len()
}

fn last_prompt(fake: &crate::engine_tests::Fake) -> String {
    fake.last_prompt()
}

/// End the agent's current run so the next message starts a new turn.
fn finish_current(missions: &Missions, fake: &crate::engine_tests::Fake, id: &str) {
    let run = missions.store.agent(id).unwrap().unwrap().run_id.clone().unwrap();
    fake.finish(&run);
    missions.tick(WS).unwrap();
}

#[test]
fn start_agents_limits_are_exact() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let agent = |title: String, instructions: String| json!({"title": title, "instructions": instructions});
    let call = |id: &str, agents: Vec<Value>| {
        tools::call(&missions, WS, id, "missions_start_agents", &args(json!({"agents": agents})))
    };

    let eight: Vec<Value> = (0..AGENTS_PER_CALL).map(|i| agent(format!("T{i}"), "x".into())).collect();
    assert_eq!(call("c8", eight)["ok"], true);
    let nine: Vec<Value> = (0..=AGENTS_PER_CALL).map(|i| agent(format!("T{i}"), "x".into())).collect();
    assert_eq!(call("c9", nine)["ok"], false);

    // Lengths count characters, not bytes: 120 × "ș" is a legal title.
    assert_eq!(call("t120", vec![agent("ș".repeat(TITLE_MAX), "x".into())])["ok"], true);
    assert_eq!(call("t121", vec![agent("ș".repeat(TITLE_MAX + 1), "x".into())])["ok"], false);
    assert_eq!(call("tblank", vec![agent("   ".into(), "x".into())])["ok"], false);
    assert_eq!(call("i20k", vec![agent("T".into(), "ă".repeat(INSTRUCTIONS_MAX))])["ok"], true);
    assert_eq!(call("i20k1", vec![agent("T".into(), "ă".repeat(INSTRUCTIONS_MAX + 1))])["ok"], false);
    assert_eq!(call("iblank", vec![agent("T".into(), "\n\t ".into())])["ok"], false);
}

#[test]
fn tick_all_does_the_work_of_tick() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start_one(&missions);
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.clone().unwrap();
    fake.finish(&run);
    assert!(missions.tick_all().is_empty());
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
    assert_eq!(fake.posts_len(), 1);
}

#[test]
fn date_holds_outside_the_common_range() {
    assert_eq!(date(-1), "1969-12-31");
    assert_eq!(date(-86_400_000 * 365), "1969-01-01");
    assert_eq!(date(1_709_164_800_000), "2024-02-29");
    assert_eq!(date(4_107_542_400_000), "2100-03-01");
    assert_eq!(date(253_402_300_799_999), "9999-12-31");
}

/// The TypeScript owner refused "accept as is" on a task that is still working or
/// queued (`projects_task_stop_required`). The Rust engine marked a working agent
/// Done while its run kept going: the run was orphaned (still spending quota, its
/// answer never delivered) and its slot was handed to a queued agent, so more
/// agents ran than the parallel limit allows.
#[test]
fn accept_refuses_an_agent_that_is_still_working_or_queued() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    // B2-limita2: no agent limit and no "Pause all" (B1-curat): T1 waits
    // for T0 (`after`), so one works and one is queued.
    let started = tools::call(
        &missions,
        WS,
        "call_first",
        "missions_start_agents",
        &args(json!({"agents": [{"title": "T0", "instructions": "x"}, {"title": "T1", "instructions": "x", "after": ["T0"]}]})),
    );
    assert_eq!(started["ok"], true, "{started}");
    let agents = missions.list_agents(WS).unwrap();
    let working = &agents.iter().find(|agent| agent.state == AgentState::Working).unwrap().agent_id;
    let queued = &agents.iter().find(|agent| agent.state == AgentState::Queued).unwrap().agent_id;
    assert_eq!(fake.started_len(), 1);
    for (id, action) in [(working, "accept"), (working, "accept_as_is"), (queued, "accept")] {
        let refused = missions.task_action(WS, id, None, action, None).unwrap_err();
        assert_eq!(refused.code, "projects_task_stop_required", "{action} on {id}");
    }
    assert_eq!(missions.store.agent(working).unwrap().unwrap().state, AgentState::Working);
    assert_eq!(missions.store.agent(queued).unwrap().unwrap().state, AgentState::Queued);
    assert_eq!(fake.started_len(), 1, "the queued agent did not start");
    // Once stopped, it can be accepted as is.
    missions.task_action(WS, working, None, "stop", None).unwrap();
    let accepted = missions.task_action(WS, working, None, "accept_as_is", None).unwrap();
    assert_eq!(accepted.state, AgentState::Done);
}

thread_local! {
    static BEFORE_ACCEPT_WRITE: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}

/// Insert a competing commit between the ownership lookup and acceptance.
pub(crate) fn before_accept_write() {
    if let Some(compete) = BEFORE_ACCEPT_WRITE.with(|hook| hook.borrow_mut().take()) {
        compete();
    }
}

#[test]
fn accept_preserves_a_worker_reopened_between_lookup_and_write() {
    for (action, check_revision, expected_error) in [
        ("accept", true, "projects_task_revision_stale"),
        ("accept_as_is", false, "projects_task_stop_required"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let missions = Arc::new(missions);
        let id = start_one(&missions);
        finish_current(&missions, &fake, &id);
        let finished = missions.store.agent(&id).unwrap().unwrap();
        assert_eq!(finished.state, AgentState::Idle);
        let revision = finished.revision;
        let (sent, reopened) = mpsc::channel();
        let concurrent = missions.clone();
        let concurrent_id = id.clone();
        BEFORE_ACCEPT_WRITE.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                let active = concurrent.task_action(
                    WS, &concurrent_id, Some(revision), "reopen", Some("A new task arrived."),
                ).unwrap();
                sent.send(active).unwrap();
            }));
        });

        let error = missions.task_action(WS, &id, check_revision.then_some(revision), action, None).unwrap_err();
        assert_eq!(error.code, expected_error);
        let active = reopened.try_recv().unwrap();
        assert_eq!(active.state, AgentState::Working);
        assert_ne!(active.run_id, finished.run_id);
        assert!(active.revision > revision);
        assert_eq!(missions.store.agent(&id).unwrap().unwrap(), active);
    }
}
