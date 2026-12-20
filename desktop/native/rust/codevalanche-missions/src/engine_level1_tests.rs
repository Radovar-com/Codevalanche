use super::*;
use proptest::{prelude::*, test_runner::TestCaseResult};

fn owner_turn(workspace: &str, run: &str, words: &str) -> CoordinatorTurn {
    CoordinatorTurn {
        workspace_id: workspace.into(),
        tenant_id: format!("tenant-{workspace}"),
        owner_id: format!("owner-{workspace}"),
        coordinator_conversation_id: format!("coord-{workspace}"),
        run_id: run.into(),
        model_id: Some("synthetic-model".into()),
        words: words.into(),
        by_missions: false,
    }
}

#[test]
fn a_foreign_turn_cannot_replace_the_coordinator_run() {
    let dir = tempfile::tempdir().unwrap();
    let missions = Missions::new(open(&dir), Arc::new(Fake::default()));
    let owner = missions.on_coordinator_turn(owner_turn(WS, "owner", "Ține «ghilimelele».")).unwrap();
    for field in ["tenant", "owner", "conversation"] {
        let mut foreign = owner_turn(WS, "foreign", "Wrong scope");
        match field {
            "tenant" => foreign.tenant_id = "foreign".into(),
            "owner" => foreign.owner_id = "foreign".into(),
            _ => foreign.coordinator_conversation_id = "foreign".into(),
        }
        assert_eq!(missions.on_coordinator_turn(foreign).unwrap_err().status, 403, "{field}");
        assert_eq!(missions.store.project(WS).unwrap().unwrap(), owner);
    }
    assert_eq!(missions.on_coordinator_turn(owner_turn(WS, "next", "Follow-up")).unwrap().coordinator_run_id.as_deref(), Some("next"));
}

#[test]
fn progress_beyond_the_byte_limit_waits_for_a_decision_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    start(&missions, "large", 3);
    for index in 1..=3 {
        // 1.1.82 (thin wakes): a wake copies an answer's first and last three
        // lines, each up to 240 characters; six long lines of four-byte
        // characters are the largest section an answer can still make (about
        // 5.8 KB), so two fit a 16 KB wake and the third waits.
        let line = "🧪".repeat(300);
        let text = format!("RESULT-{index}:{line}\n{}", vec![line.as_str(); 5].join("\n"));
        fake.set(&format!("run_{index}"), Phase::Finished, &text, 2);
    }
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().posts.len(), 3);
    fake.set("run_coord_1", Phase::Finished, "", 2);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().len(), 1);

    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let run = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    fake.set(&run, Phase::Finished, "", 3);
    fake.advance_for_tests(crate::engine::INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().len(), 1);
    let agent = &missions.list_agents(WS).unwrap()[0].agent_id;
    for conflict in ["first conflict", "second conflict"] {
        missions.store.push_event(WS, agent, conflict, model::EventKind::FileConflict).unwrap();
        missions.tick(WS).unwrap();
        let run = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
        fake.set(&run, Phase::Finished, "", 3);
    }

    let w = fake.w();
    let wakes: Vec<_> = w.started.iter().filter(|(_, start)| start.role == Role::Coordinator).collect();
    assert_eq!(wakes.len(), 3);
    // The decision first, then the oldest: two results ride the first wake, the third the next one.
    let carried: Vec<Vec<u8>> = wakes.iter().map(|(_, wake)| (1..=3).filter(|i| wake.prompt.contains(&format!("RESULT-{i}:"))).collect()).collect();
    assert_eq!(carried, [vec![1, 3], vec![2], vec![]]);
    for (_, wake) in &wakes {
        assert!(wake.prompt.len() <= 16 * 1024, "{}", wake.prompt.len());
        for index in 1..=3 {
            let marker = format!("RESULT-{index}:");
            let Some(position) = wake.prompt.find(&marker) else { continue };
            assert_eq!(wake.prompt.matches(&marker).count(), 1);
            let opened = wake.prompt[..position].rfind("<<<UNTRUSTED").expect("inside the untrusted envelope");
            assert!(!wake.prompt[opened..position].contains("<<<END_UNTRUSTED>>>"));
            assert!(wake.prompt[position..].contains("<<<END_UNTRUSTED>>>"));
        }
    }
    assert_eq!(w.posts.len(), 3);
    assert!(missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().is_empty());
}

#[derive(Clone, Copy, Debug)]
enum Event {
    Start(u8),
    Finish(u8),
    Fail(u8),
    Wait(u8),
    Resume(u8),
    Silence,
    OwnerTurn,
    CoordinatorFinishes,
    Reopen,
    Stop(u8),
    Archive,
}

fn event() -> impl Strategy<Value = Event> {
    prop_oneof![
        3 => (1..=4u8).prop_map(Event::Start),
        3 => any::<u8>().prop_map(Event::Finish),
        2 => any::<u8>().prop_map(Event::Fail),
        2 => any::<u8>().prop_map(Event::Wait),
        2 => any::<u8>().prop_map(Event::Resume),
        2 => Just(Event::Silence),
        2 => Just(Event::OwnerTurn),
        2 => Just(Event::CoordinatorFinishes),
        2 => Just(Event::Reopen),
        2 => any::<u8>().prop_map(Event::Stop),
        1 => Just(Event::Archive),
    ]
}

fn run_events(events: &[Event]) -> TestCaseResult {
    use std::collections::HashSet;

    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    let mut missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let owner_words = "Ține \"cuvintele\" <exact> așa.";
    let project = missions.on_coordinator_turn(owner_turn(WS, "owner-0", owner_words)).unwrap();
    prop_assert_eq!(&project.settings.goal, owner_words);
    let mut finished = Vec::new();

    for (step, event) in events.iter().copied().enumerate() {
        let project = missions.store.project(WS).unwrap().unwrap();
        let agents = missions.list_agents(WS).unwrap();
        let chosen = |index: u8| agents.get(usize::from(index) % agents.len().max(1));
        let archived = project.lifecycle == Lifecycle::Archived;
        let runs_before = fake.w().started.len();
        match event {
            Event::Start(count) => {
                let items = (0..count).map(|index| (format!("Task {step}-{index}"), "Do the assigned work.".into())).collect();
                let result = missions.start_agents(WS, &format!("call-{step}"), items);
                prop_assert_eq!(result.is_err(), archived);
            }
            Event::Finish(index) | Event::Fail(index) | Event::Wait(index) | Event::Resume(index) => {
                if let Some(agent) = chosen(index).filter(|a| matches!(a.state, AgentState::Working | AgentState::Waiting) && a.waiting_reason.as_deref() != Some("restarting")) {
                    if let Some(run) = &agent.run_id {
                        if fake.observe(run).is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting)) {
                            let marker = format!("generated-result-{step}-end");
                            let phase = match event {
                                Event::Finish(_) => Phase::Finished,
                                Event::Fail(_) => Phase::Failed,
                                Event::Wait(_) => Phase::Waiting,
                                _ => Phase::Running,
                            };
                            fake.set(run, phase, &marker, step as u64 + 2);
                            if phase == Phase::Finished {
                                finished.push(marker);
                            }
                        }
                    }
                }
            }
            Event::Silence => fake.advance(301_000),
            Event::OwnerTurn => {
                let words = format!("{owner_words} {step}");
                let run = format!("owner-{}", step + 1);
                fake.set(&run, Phase::Running, "", 1);
                let turn = missions.on_coordinator_turn(owner_turn(WS, &run, &words));
                prop_assert!(turn.is_ok(), "owner turn refused at step {}", step);
            }
            Event::CoordinatorFinishes => {
                if let Some(run) = &project.coordinator_run_id {
                    fake.set(run, Phase::Finished, "", 2);
                }
            }
            Event::Reopen => {
                drop(missions);
                missions = Missions::new(open(&dir), Arc::new(fake.clone()));
                let recovered = missions.store.project(WS).unwrap();
                prop_assert_eq!(recovered.as_ref(), Some(&project));
                prop_assert_eq!(missions.list_agents(WS).unwrap(), agents.clone());
            }
            Event::Stop(index) => {
                if let Some(agent) = chosen(index).filter(|a| !a.state.is_closed()) {
                    missions.stop_agent(WS, &agent.agent_id, true).unwrap();
                    prop_assert_eq!(missions.store.agent(&agent.agent_id).unwrap().unwrap().state, AgentState::Cancelled);
                }
            }
            Event::Archive => { missions.archive(WS).unwrap(); }
        }
        missions.tick(WS).unwrap();
        let project = missions.store.project(WS).unwrap().unwrap();
        prop_assert_eq!(&project.settings.goal, owner_words);
        let world = fake.w();
        if archived || matches!(event, Event::Archive) {
            prop_assert_eq!(world.started.len(), runs_before);
        }
        let post_ids: HashSet<_> = world.posts.iter().map(|(id, _)| id).collect();
        prop_assert_eq!(post_ids.len(), world.posts.len());
        for marker in &finished {
            prop_assert_eq!(world.posts.iter().filter(|(_, body)| body.contains(marker)).count(), 1);
            for (_, start) in world.started.iter().filter(|(_, start)| start.role == Role::Coordinator && start.prompt.contains(marker)) {
                let position = start.prompt.find(marker).unwrap();
                let before = &start.prompt[..position];
                prop_assert!(before.rfind("<<<UNTRUSTED").is_some_and(|open|
                    before.rfind("<<<END_UNTRUSTED>>>").is_none_or(|close| close < open)));
            }
        }
    }

    let project = missions.store.project(WS).unwrap().unwrap();
    if project.lifecycle != Lifecycle::Archived {
        let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().len();
        // A wake the engine stopped for silence puts its events back after a pause: let the pause pass.
        // n10 D1.8: an agent ended and unverified for 10 minutes adds one reminder while this
        // settles (two more 5-minute steps: the reminder, then the wake that takes it).
        for _ in 0..pending + crate::engine::WAKE_MAX_FAILURES as usize + 2 {
            fake.advance(crate::engine::WAKE_BACKOFF_MS[1]);
            if let Some(run) = missions.store.project(WS).unwrap().unwrap().coordinator_run_id {
                fake.set(&run, Phase::Finished, "", u64::MAX);
            }
            missions.tick(WS).unwrap();
        }
        let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
        prop_assert!(pending.iter().all(|item| item.priority() != model::Priority::Decide));
        let world = fake.w();
        for marker in &finished {
            let wakes = world.started.iter().filter(|(_, start)|
                start.role == Role::Coordinator && start.prompt.contains(marker)).count();
            // An informational result can wait for a future decision. Its row above is durable either way.
            prop_assert!(wakes <= crate::engine::WAKE_MAX_FAILURES as usize, "{} wakes", wakes);
            if wakes == 0 {
                prop_assert!(pending.iter().any(|item| item.body.contains(marker)), "missing queued result {}", marker);
            }
        }
    }
    Ok(())
}

// Test-only workload control. Normal runs retain the original full stress
// budget; an explicitly bounded verification must never silently skip cases.
const GENERATED_CASES_ENV: &str = "CODEVALANCHE_MISSIONS_GENERATED_CASES";
const MAX_GENERATED_CASES: u32 = 25_000;

fn parse_generated_case_count(raw: Option<&str>) -> Result<u32, &'static str> {
    let Some(raw) = raw else { return Ok(2_500) };
    let invalid = "expected a decimal integer from 1 through 25000";
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid);
    }
    raw.parse::<u32>().ok().filter(|count| (1..=MAX_GENERATED_CASES).contains(count)).ok_or(invalid)
}

fn generated_missions_config() -> ProptestConfig {
    let raw = match std::env::var(GENERATED_CASES_ENV) {
        Ok(raw) => Some(raw),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => panic!("{GENERATED_CASES_ENV} must contain a decimal integer"),
    };
    let cases = parse_generated_case_count(raw.as_deref()).unwrap_or_else(|error| panic!("{GENERATED_CASES_ENV}: {error}"));
    let config = ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() };
    eprintln!("Missions generated events: {cases} sequences; RNG seed {}", config.rng_seed);
    config
}

#[test]
fn generated_case_count_default_keeps_the_full_stress_budget() {
    assert_eq!(parse_generated_case_count(None), Ok(2_500));
}

#[test]
fn generated_case_count_accepts_the_minimum_without_skipping_the_shard() {
    assert_eq!(parse_generated_case_count(Some("1")), Ok(1));
}

#[test]
fn generated_case_count_accepts_explicit_bounded_default_and_maximum_counts() {
    for (raw, expected) in [("250", 250), ("2500", 2_500), ("25000", 25_000)] {
        assert_eq!(parse_generated_case_count(Some(raw)), Ok(expected), "{raw}");
    }
}

#[test]
fn generated_case_count_refuses_zero_instead_of_silently_skipping() {
    for raw in ["0", "0000"] {
        assert!(parse_generated_case_count(Some(raw)).is_err(), "{raw}");
    }
}

#[test]
fn generated_case_count_refuses_excessive_and_overflowing_counts() {
    for raw in ["25001", "4294967295", "4294967296", "999999999999999999999999999999999"] {
        assert!(parse_generated_case_count(Some(raw)).is_err(), "{raw}");
    }
}

#[test]
fn generated_case_count_refuses_blank_signed_fractional_and_nondecimal_values() {
    for raw in ["", " ", "\t250", "250\n", "-1", "+1", "1.0", "2_500", "1e2", "NaN", "２５０"] {
        assert!(parse_generated_case_count(Some(raw)).is_err(), "{raw:?}");
    }
}

proptest! {
    #![proptest_config(generated_missions_config())]
    // Independent seeds and temporary stores let the four test threads cover
    // 10,000 sequences by default, without competing for the same database.
    // Explicit bounded runs may set CODEVALANCHE_MISSIONS_GENERATED_CASES to
    // 1..=25,000 per shard; invalid settings fail instead of reducing coverage.
    #[test]
    fn generated_mission_events_shard_a(events in prop::collection::vec(event(), 4..17)) {
        run_events(&events)?;
    }
    #[test]
    fn generated_mission_events_shard_b(events in prop::collection::vec(event(), 4..17)) {
        run_events(&events)?;
    }
    #[test]
    fn generated_mission_events_shard_c(events in prop::collection::vec(event(), 4..17)) {
        run_events(&events)?;
    }
    #[test]
    fn generated_mission_events_shard_d(events in prop::collection::vec(event(), 4..17)) {
        run_events(&events)?;
    }
}


/// What an older build's watchdog did after a long silence: it cancelled
/// the run (which may still be stopping) and left the agent waiting on the owner.
fn give_up_as_an_older_build(missions: &Missions, fake: &Fake, agent_id: &str) {
    let agent = missions.store.agent(agent_id).unwrap().unwrap();
    fake.cancel(agent.run_id.as_deref().unwrap());
    missions.store.update_agent(agent_id, None, |a| {
        a.state = AgentState::Waiting;
        a.waiting_reason = Some("watchdog".into());
        Ok(())
    }).unwrap();
}

#[test]
fn an_owner_can_reopen_an_agent_the_watchdog_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().steer_ok = true;
    let agent = missions
        .start_agents(WS, "watchdog", vec![("Quiet".into(), "Wait".into())])
        .unwrap()
        .remove(0);
    // n10 A2: the app no longer stops a silent agent; an older build left it
    // "waiting on you" (`watchdog`), and the owner can still reopen it.
    give_up_as_an_older_build(&missions, &fake, &agent.agent_id);
    let waiting = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!(waiting.waiting_reason.as_deref(), Some("watchdog"));
    let note = "  Continuă cu «varianta B» și verifică șirul.\n";
    let next = missions
        .task_action(
            WS,
            &agent.agent_id,
            Some(waiting.revision),
            "reopen",
            Some(note),
        )
        .unwrap();
    assert_eq!(next.state, AgentState::Working);
    let w = fake.w();
    let (_, start) = w.started.last().unwrap();
    assert_eq!(start.display_prompt, note);
    assert!(start.prompt.ends_with(note));
    assert_ne!(next.run_id, waiting.run_id);
}

#[test]
fn reopening_waits_for_the_previous_process_to_finish_cancelling() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().steer_ok = true;
    let agent = missions.start_agents(WS, "slow-cancel", vec![("Quiet".into(), "Wait".into())])
        .unwrap().remove(0);
    fake.w().slow_cancel = true;
    give_up_as_an_older_build(&missions, &fake, &agent.agent_id);
    let stopped = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!(stopped.waiting_reason.as_deref(), Some("watchdog"));
    let old_run = stopped.run_id.as_deref().unwrap();
    assert_eq!(fake.observe(old_run).unwrap().phase, Phase::Running);
    let queued = missions.task_action(WS, &agent.agent_id, Some(stopped.revision), "reopen", Some("Continue")).unwrap();
    assert_eq!(queued.state, AgentState::Queued);
    assert_eq!(queued.run_id.as_deref(), Some(old_run));
    missions.tick(WS).unwrap();
    // n10 A2: no restart came first, so the reopen is the agent's second run.
    assert_eq!(fake.w().started.iter().filter(|(_, run)| run.role == Role::Agent).count(), 1);
    fake.set(old_run, Phase::Cancelled, "", 3);
    missions.tick(WS).unwrap();
    let active = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!(active.state, AgentState::Working);
    assert_ne!(active.run_id.as_deref(), Some(old_run));
    assert_eq!(fake.w().started.iter().filter(|(_, run)| run.role == Role::Agent).count(), 2);
}

#[test]
fn overview_library_attention_usage_and_revisioned_actions_follow_the_ui_contract() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let agents = missions
        .start_agents(
            WS,
            "views",
            vec![
                ("Answer".into(), "Write".into()),
                ("Approval".into(), "Ask".into()),
            ],
        )
        .unwrap();
    fake.set(
        agents[0].run_id.as_deref().unwrap(),
        Phase::Finished,
        "A Romanian result: șir.",
        2,
    );
    fake.set(agents[1].run_id.as_deref().unwrap(), Phase::Waiting, "", 2);
    missions.tick(WS).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let rows = missions.list_agents(WS).unwrap();
    let answer = rows
        .iter()
        .find(|a| a.agent_id == agents[0].agent_id)
        .unwrap();
    let waiting = rows
        .iter()
        .find(|a| a.agent_id == agents[1].agent_id)
        .unwrap();
    let overview = views::overview(&project, &rows, false);
    let tasks = overview["tasks"].as_array().unwrap();
    let task = tasks
        .iter()
        .find(|row| row["assignmentId"] == answer.agent_id)
        .unwrap();
    assert_eq!(task["state"], "done_not_verified");
    assert_eq!(task["taskRevision"], answer.revision);
    assert_eq!(task["owner"]["conversationId"], "cwc_coord");
    assert_eq!(overview["threads"].as_array().unwrap().len(), 2);

    let library = views::library(&rows);
    assert_eq!(library["items"].as_array().unwrap().len(), 1);
    assert_eq!(library["items"][0]["kind"], "result");
    assert_eq!(
        library["items"][0]["conversationId"],
        answer.conversation_id
    );

    let posts = missions.store.posts(WS).unwrap();
    let wait_post = posts.iter().find(|p| p.3 == "agentWaiting").unwrap();
    let attention = views::attention(
        &project,
        &rows,
        &|a| (a.agent_id == waiting.agent_id).then(|| wait_post.4.clone()),
        &|_| None,
    );
    let block = &attention["blocks"][0];
    assert_eq!(block["messageId"], wait_post.4);
    assert_eq!(block["conversationId"], "cwc_coord");
    assert_eq!(block["items"][0]["status"], "unresolved");
    assert_eq!(block["items"][0]["threadId"], waiting.agent_id);
    let discovery = views::discovery(&project, &rows);
    assert_eq!(
        discovery["materializationRevision"],
        attention["materializationRevision"]
    );
    assert_eq!(
        discovery["readUrl"],
        "/api/codevalanche/workspaces/ws1/projects/attention?conversationId=cwc_coord"
    );

    let usage = usage::view(&project, &rows, &[], &[]);
    assert_eq!(usage["reported"], false);
    assert_eq!(usage["threads"][0]["coordinator"], true);
    assert_eq!(usage["threads"][0]["conversationId"], "cwc_coord");
    assert_eq!(usage["threads"].as_array().unwrap().len(), 3);

    let next = missions
        .set_settings(WS, project.settings_revision, &json!({"nudgeAfterSeconds": 120}))
        .unwrap();
    assert_eq!(views::settings_json(&next)["nudgeAfterSeconds"], 120);
    assert_eq!(views::settings_json(&next)["revision"], 1);
    assert_eq!(
        missions
            .set_settings(WS, 0, &json!({"nudgeAfterSeconds": 180}))
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), next);
    let accepted = missions
        .task_action(
            WS,
            &answer.agent_id,
            Some(answer.revision),
            "accept_as_is",
            None,
        )
        .unwrap();
    assert_eq!(accepted.state, AgentState::Done);
    assert_eq!(
        missions
            .task_action(
                WS,
                &answer.agent_id,
                Some(answer.revision),
                "mark_unread",
                None
            )
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(
        missions.store.agent(&answer.agent_id).unwrap().unwrap(),
        accepted
    );
}
