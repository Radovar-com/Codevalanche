//! F08, 23 Dec 2026: what an agent received at its start (`start_memory.rs`).
use serde_json::{json, Value};

use crate::engine_tests::{setup, start, WS};
use crate::steering::SteerOutcome;
use crate::{text, Agent, AgentState, Missions, Phase};

fn part(view: &Value, kind: &str) -> Value {
    view["parts"].as_array().unwrap().iter().find(|p| p["kind"] == kind).unwrap().clone()
}

fn prompt(missions: &Missions) -> String {
    let agent = missions.store.agents(WS).unwrap().remove(0);
    missions.agent_prompt(&missions.store.project(WS).unwrap().unwrap(), &agent).unwrap()
}

fn only_agent(missions: &Missions) -> Agent {
    missions.store.agents(WS).unwrap().remove(0)
}

/// P21: at 2,048 bytes the last rule used to vanish without a word.
#[test]
fn instructions_reach_the_agent_whole_whatever_their_length_or_script() {
    for size in [2_047, 2_048, 2_049, 11_900] {
        for filler in ["a", "ș", "🙂", "漢"] {
            let dir = tempfile::tempdir().unwrap();
            let (missions, fake) = setup(&dir);
            let body = filler.repeat(size / filler.encode_utf16().count());
            let written = format!("{body}\nMUST: never touch the invoices.");
            fake.w().owner_instructions = Some(written.clone());
            let next = missions.next_start_view(WS).unwrap();
            start(&missions, "c1", 1);
            let sent = prompt(&missions);
            assert!(sent.contains(&written), "{filler} {size}");
            assert!(sent.contains(next["text"].as_str().unwrap()), "the preview is what was sent");
            let part = part(&next, "instructions");
            assert_eq!((part["cut"].clone(), part["included"].clone(), part["total"].clone()), (json!(false), json!(1), json!(1)));
            assert!(part["bytes"].as_u64().unwrap() as usize > written.len(), "UTF-8 bytes, the framing included");
        }
    }
}

#[test]
fn rules_that_do_not_fit_are_named_and_never_cut_in_silence() {
    // Exactly under, at and over the room.
    let head = "Owner's rules, newest first:\n".len();
    let notice = "[1 older rules did not fit here. Before you publish, delete, spend or change access, stop and ask the coordinator whether one of them applies.]\n".len();
    let room = text::AGENT_RULES_MAX_BYTES - head - notice;
    for (over, cut) in [(-1i64, false), (0, false), (1, true)] {
        let rule = format!("- {}", "r".repeat((room as i64 - 3 + over) as usize));
        let (block, [rules, _]) = text::agent_memory_block(Some(&rule), None);
        assert_eq!(rules.cut, cut, "{over}");
        assert_eq!(block.contains('…'), cut, "a cut rule says so");
    }
    let rules: String = (0..600).map(|i| format!("- RULE_{i:03} {}\n", "ține minte ".repeat(8))).collect();
    let (block, [part, _]) = text::agent_memory_block(Some(&rules), None);
    let left = part.total - part.included;
    assert!(left > 0 && block.contains(&format!("[{left} older rules did not fit here.")));
    assert!(part.omitted[0].starts_with(&format!("RULE_{:03}", left - 1)), "the newest one left out comes first: {:?}", part.omitted[0]);
    assert_eq!(part.omitted.len(), text::memory::OMITTED_SHOWN.min(left));
}

#[test]
fn a_change_while_an_agent_works_shows_who_has_the_earlier_version() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Write in English.".into());
    start(&missions, "c1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let got = || missions.agent_start_view(WS, &agent.agent_id).unwrap();
    assert_eq!(got()["older"], json!([]));
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"], json!([]));

    fake.w().owner_instructions = Some("Write in French.".into());
    fake.w().memory_files.insert("agents-log.md".into(), "- one more line\n".into());
    assert_eq!(got()["older"], json!(["instructions"]), "the log growing is not a change of instructions");
    assert!(got()["text"].as_str().unwrap().contains("English"), "what it heard stays what it heard");
    assert!(prompt(&missions).contains("English"));
    let next = missions.next_start_view(WS).unwrap();
    assert!(next["text"].as_str().unwrap().contains("French"));
    assert_eq!(next["earlier"][0]["agentId"], agent.agent_id.as_str());
    assert!(missions.agent_start_view("other", &agent.agent_id).is_err(), "another project cannot read it");
}

#[test]
fn a_model_is_requested_until_the_provider_names_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let run = agent.run_id.clone().unwrap();
    let view = || missions.agent_start_view(WS, &agent.agent_id).unwrap();
    assert_eq!(view()["model"]["confirmed"], Value::Null);
    let line = |text: Value| json!({"kind": "tool.stdout", "payload": {"chunk": format!("{text}\n")}});
    fake.w().run_events.insert(run, vec![
        json!({"kind": "tool.requested", "payload": {"capabilityId": "external_agent.run", "input": {"executionContext": {"additionalFolderPaths": ["/data/shared"]}, "nativePermission": {"value": "auto"}}}}),
        line(json!({"type": "system", "subtype": "init", "model": "small-1"})),
        line(json!({"type": "assistant", "parent_tool_use_id": "helper", "message": {"model": "helper-1"}})),
        line(json!({"type": "assistant", "message": {"model": "<synthetic>"}})),
    ]);
    assert_eq!(view()["folders"], json!(["/data/shared"]));
    assert_eq!(view()["permission"], "auto");
    assert_eq!(view()["model"]["source"], "coordinator");
    assert_eq!(view()["model"]["confirmed"], "small-1", "not a helper's, not a line the CLI wrote itself");
}

#[test]
fn an_agent_started_again_is_told_the_owners_change_and_not_the_deleted_rule_alone() {
    for (now, says) in [(Some("Write in French."), "Write in French."), (None, text::MEMORY_WITHDRAWN)] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().owner_instructions = Some("Write in English.".into());
        start(&missions, "c1", 1);
        let agent = missions.store.agents(WS).unwrap().remove(0);
        let first = fake.last_prompt();
        fake.w().owner_instructions = now.map(str::to_owned);
        let again = |run: &str| missions.memory_since_start(&missions.store.project(WS).unwrap().unwrap(), &agent, run).unwrap();
        let told = again(agent.run_id.as_deref().unwrap()).unwrap();
        assert!(told.contains(says), "{told}");
        assert!(first.contains("Write in English."));
        // The same start asked again is the same message, whatever changed since.
        fake.w().owner_instructions = Some("Write in English.".into());
        assert_eq!(again(agent.run_id.as_deref().unwrap()).as_deref(), Some(told.as_str()));
        assert_eq!(again("another_run"), None, "back to what it heard first: nothing to say");
    }
}

fn sent(missions: &Missions, id: &str) -> String {
    missions.send_memory(WS, &[id.to_owned()]).unwrap()[0]["outcome"].as_str().unwrap().to_owned()
}

#[test]
fn the_owner_sends_a_changed_rule_to_an_agent_at_work_once_and_it_asks_for_no_new_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Write in English.".into());
    fake.w().steer_ok = true;
    start(&missions, "c1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let id = agent.agent_id.as_str();
    assert_eq!(sent(&missions, id), "received", "it has the current version already");
    assert!(fake.w().steers.is_empty());

    fake.w().owner_instructions = Some("Write in French.".into());
    fake.w().memory_files.insert("agents-log.md".into(), "- LOG_LINE\n".into());
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"][0]["working"], true);
    let requirement = missions.store.agent(id).unwrap().unwrap().requirement_rev;
    assert_eq!((sent(&missions, id), sent(&missions, id)), ("received".into(), "received".into()));
    let words = fake.w().steers.clone();
    assert_eq!(words.len(), 1, "a second press sends nothing");
    assert!(words[0].1.starts_with(text::MEMORY_REPLACED) && words[0].1.contains("French") && !words[0].1.contains("LOG_LINE"));
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"], json!([]));
    let view = missions.agent_start_view(WS, id).unwrap();
    assert_eq!(view["older"], json!([]));
    assert!(view["text"].as_str().unwrap().contains("English"), "what it received at its start stays");
    assert_eq!(missions.store.agent(id).unwrap().unwrap().requirement_rev, requirement);

    // Back to the first words, then none at all: each change is a message of its own.
    fake.w().owner_instructions = Some("Write in English.".into());
    assert_eq!(sent(&missions, id), "received");
    fake.w().owner_instructions = Some("Write in French.".into());
    assert_eq!(sent(&missions, id), "received");
    fake.w().owner_instructions = None;
    assert_eq!(sent(&missions, id), "received");
    assert_eq!(fake.w().steers.len(), 4);
    assert_eq!(fake.w().steers[3].1, text::MEMORY_WITHDRAWN);
    assert!(missions.send_memory("other", &[id.to_owned()]).is_err());
}

#[test]
fn a_changed_rule_nobody_takes_starts_nothing_and_an_unconfirmed_one_is_never_sent_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Write in English.".into());
    start(&missions, "c1", 1);
    let id = missions.store.agents(WS).unwrap().remove(0).agent_id;
    fake.w().owner_instructions = Some("Write in French.".into());
    assert_eq!(sent(&missions, &id), "refused");
    assert!(missions.store.pending_inbox(WS, &id).unwrap().is_empty(), "it does not wait for a next turn");
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"][0]["agentId"], id.as_str());

    // Refused for sure: the owner may send it again. This time the answer is lost.
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    assert_eq!((sent(&missions, &id), sent(&missions, &id)), ("unconfirmed".into(), "unconfirmed".into()));
    assert_eq!(fake.w().steers.len(), 2);
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steers.len(), 2, "asked about, not sent again");
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"], json!([]), "received is known after a restart too");

    // Its turn ended: nothing is sent and nothing starts.
    fake.w().owner_instructions = Some("Write in German.".into());
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, "Done.", 9);
    missions.tick(WS).unwrap();
    assert_eq!(sent(&missions, &id), "not_working");
    missions.tick(WS).unwrap();
    let after = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((after.run_id.as_deref(), after.state), (Some(run.as_str()), AgentState::Idle));
    assert_eq!(fake.w().steers.len(), 2);
}

/// The change was heard, then taken back; the turn that repeats the chat must
/// not leave the middle version standing.
#[test]
fn back_to_the_first_words_after_a_change_was_sent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Write in English.".into());
    fake.w().steer_ok = true;
    start(&missions, "c1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.w().owner_instructions = Some("Write in French.".into());
    assert_eq!(sent(&missions, &agent.agent_id), "received");
    fake.w().owner_instructions = Some("Write in English.".into());
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(missions.memory_since_start(&project, &agent, "next").unwrap().is_some_and(|t| t.contains("English")));
}

/// The agent's turn is cut off, and the app starts it again: the message of that restart.
fn cut_off_and_restarted(missions: &Missions, fake: &crate::engine_tests::Fake) -> String {
    fake.w().classes.insert("boom".into(), crate::engine::FailureClass::Transient);
    fake.set(only_agent(missions).run_id.as_deref().unwrap(), Phase::Failed, "", 5);
    missions.tick(WS).unwrap();
    fake.w().started.iter().rfind(|s| s.1.key.starts_with("missions-restart:")).expect("restarted").1.prompt.clone()
}

#[test]
fn a_start_refused_and_tried_again_says_what_the_owner_wrote_meanwhile() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Deploy by yourself.".into());
    fake.w().refuse_start = true;
    start(&missions, "c1", 1);
    let agent = only_agent(&missions);
    assert_eq!(missions.agent_start_view(WS, &agent.agent_id).unwrap()["text"], Value::Null, "it received nothing");
    fake.w().refuse_start = false;
    fake.w().owner_instructions = Some("Never deploy.".into());
    missions.task_action(WS, &agent.agent_id, Some(agent.revision), "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    let sent = fake.w().started.iter().find(|s| s.1.conversation_id == agent.conversation_id).unwrap().1.prompt.clone();
    assert!(sent.contains("Never deploy.") && !sent.contains("Deploy by yourself."));
    let view = missions.agent_start_view(WS, &agent.agent_id).unwrap();
    assert!(view["text"].as_str().unwrap().contains("Never deploy."));
    assert_eq!(view["older"], json!([]));
}

#[test]
fn a_start_the_app_did_not_see_end_is_found_by_its_own_words_and_else_says_the_new_ones() {
    for admitted in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().owner_instructions = Some("Write in English.".into());
        if admitted { fake.w().stop_after_agent_admission = true } else { fake.w().stop_before_agent_admission = true }
        let stopped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| start(&missions, "c1", 1)));
        assert!(stopped.is_err(), "the app stopped in the middle of the start");
        drop(missions);
        let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
        fake.w().owner_instructions = Some("Write in French.".into());
        missions.tick(WS).unwrap();
        missions.tick(WS).unwrap();
        let sent: Vec<String> = fake.w().started.iter().filter(|s| s.1.role == crate::engine::Role::Agent).map(|s| s.1.prompt.clone()).collect();
        assert_eq!(sent.len(), 1, "one turn, whatever happened");
        assert_eq!(sent[0].contains("Write in English."), admitted);
        assert_eq!(only_agent(&missions).state, AgentState::Working);
        assert_eq!(missions.next_start_view(WS).unwrap()["earlier"].as_array().unwrap().len(), usize::from(admitted));
    }
}

#[test]
fn an_agent_told_the_change_at_its_restart_has_the_current_version() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Write in English.".into());
    start(&missions, "c1", 1);
    fake.w().owner_instructions = Some("Write in French.".into());
    assert!(cut_off_and_restarted(&missions, &fake).contains("Write in French."));
    assert_eq!(missions.agent_start_view(WS, &only_agent(&missions).agent_id).unwrap()["older"], json!([]));
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"], json!([]));
}

#[test]
fn a_restart_the_app_never_got_to_send_says_what_holds_when_it_is_sent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    fake.w().owner_instructions = Some("Write in English.".into());
    fake.w().stop_before_agent_admission = true;
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| cut_off_and_restarted(&missions, &fake))).is_err());
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    fake.w().owner_instructions = Some("Write in French.".into());
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let sent = fake.last_prompt();
    assert!(sent.contains("Write in French.") && !sent.contains("Write in English."), "{sent}");
}

#[test]
fn an_older_version_confirmed_late_does_not_replace_the_newer_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("One.".into());
    start(&missions, "c1", 1);
    let id = only_agent(&missions).agent_id;
    for (now, outcome, said) in [("Two.", SteerOutcome::Unknown, "unconfirmed"), ("Three.", SteerOutcome::Accepted, "received")] {
        fake.w().owner_instructions = Some(now.into());
        fake.w().steer_outcome = Some(outcome);
        assert_eq!(sent(&missions, &id), said);
    }
    missions.tick(WS).unwrap();
    assert_eq!(missions.agent_start_view(WS, &id).unwrap()["older"], json!([]), "the late one was for the version before");
}

#[test]
fn an_agent_nobody_knows_the_version_of_is_said_so_and_gets_the_current_one() {
    let old = |dir| {
        let (missions, fake) = setup(dir);
        fake.w().owner_instructions = Some("Deploy by yourself.".into());
        start(&missions, "c1", 1);
        // As a version before the account left it.
        missions.store.drop_watch_values(WS, [format!("agent-start:{}", only_agent(&missions).agent_id)]).unwrap();
        (missions, fake)
    };
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = old(&dir);
    let id = only_agent(&missions).agent_id;
    assert_eq!(missions.agent_start_view(WS, &id).unwrap()["older"], Value::Null);
    let next = missions.next_start_view(WS).unwrap();
    assert_eq!((&next["earlier"][0]["agentId"], &next["earlier"][0]["known"]), (&json!(id), &json!(false)));
    fake.w().steer_ok = true;
    assert_eq!(sent(&missions, &id), "received");
    assert_eq!(fake.w().steers.len(), 1, "not taken for one that has it already");
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"], json!([]));

    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = old(&dir);
    fake.w().owner_instructions = None;
    assert!(cut_off_and_restarted(&missions, &fake).contains(text::MEMORY_WITHDRAWN));
    assert_eq!(missions.next_start_view(WS).unwrap()["earlier"], json!([]));
}

#[test]
fn the_model_asked_for_and_whose_choice_it_was_stay_as_they_were_at_the_launch() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = only_agent(&missions);
    fake.w().run_events.insert(agent.run_id.clone().unwrap(), vec![json!({"kind": "tool.requested", "payload": {"capabilityId": "external_agent.run",
        "input": {"selectedModelId": "small-1", "reasoningEffort": "low"}}})]);
    missions.store.update_project(WS, |p| {
        p.settings.agent_default_target = Some(json!({"selectedModelId": "big-9", "reasoningEffort": "high"}));
        Ok(())
    }).unwrap();
    let model = || missions.agent_start_view(WS, &agent.agent_id).unwrap()["model"].clone();
    assert_eq!(model(), json!({"requested": "small-1", "source": "coordinator", "effort": "low", "confirmed": null}));
    // P23: the project's list says the same as the window about its start, and reads the journal once for it.
    let listed = || {
        let (project, agents) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agents(WS).unwrap());
        let mut view = crate::views::overview(&project, &agents, false);
        missions.mark_launched(&agents, &mut view);
        (view["tasks"][0]["modelId"].clone(), view["tasks"][0]["effort"].clone())
    };
    assert_eq!(listed(), (json!("small-1"), json!("low")));
    let journal = fake.w().run_events.remove(agent.run_id.as_deref().unwrap()).unwrap();
    assert_eq!(listed(), (json!("small-1"), json!("low")));
    fake.w().run_events.insert(agent.run_id.clone().unwrap(), journal);
    // One that ended before its launch is looked at once too, or eight such would keep the others from ever being read.
    let run = agent.run_id.clone().unwrap();
    let launch = fake.w().run_events.insert(run.clone(), vec![json!({"kind": "run.failed", "payload": {}})]).unwrap();
    missions.store.transaction(|conn, _| Ok(conn.execute("UPDATE missions_turns SET facts_json = '{}', ended_at_ms = 5", [])?)).unwrap();
    assert_eq!(listed(), (json!("big-9"), json!("high")));
    assert_eq!(missions.store.turn_of_run(&run).unwrap().unwrap().facts["launched"], json!([{}]));
    fake.w().run_events.insert(run, launch);
    // A run from before the source was kept: what its launch proves, and no guess.
    missions.store.transaction(|conn, _| Ok(conn.execute("UPDATE missions_turns SET facts_json = '{}'", [])?)).unwrap();
    assert_eq!(model(), json!({"requested": "small-1", "source": null, "effort": "low", "confirmed": null}));
}

#[test]
fn what_is_cut_or_never_goes_to_an_agent_is_said() {
    let line = format!("- 2026-12-01 [app_fact, turn 1]: \"T\" turn 1 finished, files: {}; agent says: \"tests failed\"", "a/very/long/file.rs, ".repeat(30));
    let (block, [_, log]) = text::agent_memory_block(None, Some(&line));
    assert!(log.cut && block.contains("…; agent says: \"tests failed\""), "the file names go before the claim: {block}");
    for older in [0, 3] {
        let rules = format!("{}- {}\n", "- short\n".repeat(older), "r".repeat(text::AGENT_RULES_MAX_BYTES));
        let (block, [rules, _]) = text::agent_memory_block(Some(&rules), None);
        assert!(rules.cut && block.contains("The rule's end") && block.contains("did not fit here"), "{older}");
        assert!(rules.bytes <= text::AGENT_RULES_MAX_BYTES, "the notice has its room: {}", rules.bytes);
    }

    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("MEMORY.md".into(), "# Project memory\n\n- 2026-12-01 [owner_decision, message m1]: Tests only.\n- 2026-12-02: The API page moved.\n".into());
    fake.w().memory_files.insert("lessons.md".into(), "- x\n".into());
    let next = missions.next_start_view(WS).unwrap();
    let index = part(&next, "index");
    assert_eq!((&index["included"], &index["total"], &index["withheld"]), (&json!(1), &json!(2), &json!(1)));
    assert_eq!(index["withheldShown"], json!(["2026-12-02: The API page moved."]));
    assert_eq!(next["documents"], json!(["lessons.md"]));
}

#[test]
fn rules_that_cannot_be_read_refuse_the_start_and_try_again_works() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("rules.md".into(), "- Never deploy.\n".into());
    fake.w().unreadable_memory = Some("rules.md".into());
    start(&missions, "c1", 1);
    let agent = only_agent(&missions);
    assert_eq!((agent.state, fake.agent_starts_since(0)), (AgentState::Failed, 0));
    assert!(agent.last_answer.as_deref().unwrap().contains("rules.md could not be read"));
    assert!(missions.next_start_view(WS).is_err(), "nor is a start without them shown as the next one");
    fake.w().unreadable_memory = None;
    missions.task_action(WS, &agent.agent_id, Some(agent.revision), "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    assert!(prompt(&missions).contains("Never deploy.") && only_agent(&missions).state == AgentState::Working);

    // The same at a restart: it does not go on with rules nobody could read.
    fake.w().unreadable_memory = Some("rules.md".into());
    fake.w().classes.insert("boom".into(), crate::engine::FailureClass::Transient);
    let starts = fake.agent_starts_since(0);
    fake.set(only_agent(&missions).run_id.as_deref().unwrap(), Phase::Failed, "", 5);
    missions.tick(WS).unwrap();
    assert_eq!((only_agent(&missions).state, fake.agent_starts_since(0)), (AgentState::Failed, starts));
}

#[test]
fn a_long_rule_reaches_the_agent_with_its_end_or_holds_the_start() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let rule = |length: usize| format!("- {} NEVER_DEPLOY.\n", "r".repeat(length));
    fake.w().memory_files.insert("rules.md".into(), rule(text::AGENT_RULES_MAX_BYTES));
    start(&missions, "c1", 1);
    let agent = only_agent(&missions);
    assert_eq!((agent.state, fake.agent_starts_since(0)), (AgentState::Failed, 0));
    assert!(agent.last_answer.as_deref().unwrap().contains("too long to reach an agent whole"));
    assert_eq!(part(&missions.next_start_view(WS).unwrap(), "rules")["cut"], true, "the owner sees it before any start too");

    fake.w().memory_files.insert("rules.md".into(), rule(17_000));
    let preview = missions.next_start_view(WS).unwrap();
    missions.task_action(WS, &agent.agent_id, Some(agent.revision), "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    let sent = prompt(&missions);
    assert!(sent.contains("NEVER_DEPLOY.") && sent.contains(preview["text"].as_str().unwrap()), "what is shown is what is sent");
}

#[test]
fn what_an_agent_received_shows_its_task_too_word_for_word() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("rules.md".into(), "- Never deploy.\n".into());
    start(&missions, "c1", 1);
    let agent = only_agent(&missions);
    let view = missions.agent_start_view(WS, &agent.agent_id).unwrap();
    let shown = view["text"].as_str().unwrap();
    assert!(shown.contains("Never deploy.") && shown.ends_with(agent.instructions.trim()));
    assert!(prompt(&missions).contains(shown), "{shown}");
}
