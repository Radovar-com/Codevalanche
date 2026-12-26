//! F02, 23 Dec 2026: the plan shown before anything starts (`plan.rs`).
use std::sync::Arc;

use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, Fake, Gate, WS};
use crate::plan::{After, PartChosen};
use crate::store_tests::open;
use crate::{tools, Missions};

fn part(title: &str, after: &[&str]) -> Value {
    json!({"title": title, "instructions": format!("Do {title}."), "result": format!("{title} works"), "check": "npm test", "after": after})
}

fn propose(missions: &Missions, call: &str, parts: Vec<Value>) -> Value {
    tools::call(missions, WS, call, "missions_start_agents", &args(json!({"agents": parts, "proposal": true})))
}

fn choice(part: usize, after: Vec<After>) -> PartChosen {
    PartChosen { part, model: None, effort: None, agent: None, after }
}

fn titles(missions: &Missions) -> Vec<String> {
    missions.store.agents(WS).unwrap().into_iter().map(|a| a.title).collect()
}

fn told(missions: &Missions, words: &str) -> usize {
    missions.store.read(|c| Ok(c.query_row("SELECT COUNT(*) FROM missions_inbox WHERE body LIKE '%' || ?1 || '%'", [words], |r| r.get::<_, i64>(0))?)).unwrap() as usize
}

fn three(missions: &Missions, fake: &Fake) -> String {
    let answer = propose(missions, "p1", vec![part("Git", &[]), part("Screen", &["Git"]), part("Notes", &[])]);
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!((titles(missions).len(), fake.agent_starts_since(0)), (0, 0), "a plan starts nothing");
    answer["planId"].as_str().unwrap().to_owned()
}

#[test]
fn a_plan_is_shown_whole_and_starts_as_the_owner_changed_it_exactly_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = three(&missions, &fake);
    let view = missions.plan_view(WS).unwrap();
    assert_eq!((&view["planId"], &view["state"]), (&json!(id), &json!("open")), "{view}");
    assert_eq!(view["parts"][1]["after"], json!([{"part": 0}]), "{view}");
    assert_eq!((&view["parts"][1]["result"], &view["parts"][1]["check"]), (&json!("Screen works"), &json!("npm test")));

    // Git now waits for Screen; Notes is left out.
    let choices = [choice(1, vec![]), choice(0, vec![After::Part(1)])];
    let started = missions.start_plan(WS, &id, &choices).unwrap();
    assert_eq!(started["agents"].as_array().unwrap().len(), 2, "{started}");
    let mut names = titles(&missions);
    names.sort();
    assert_eq!(names, ["Git", "Screen"]);
    let agents = missions.store.agents(WS).unwrap();
    let by = |title: &str| agents.iter().find(|a| a.title == title).unwrap().clone();
    assert_eq!(missions.store.dependencies(WS, &by("Git").agent_id).unwrap()[0].depends_on, by("Screen").agent_id);
    assert_eq!(fake.agent_starts_since(0), 1, "the one that waits did not start");
    assert!(fake.last_prompt().contains("Expected result: Screen works") && fake.last_prompt().contains("How it will be checked: npm test"));
    assert_eq!(missions.plan_view(WS).unwrap(), Value::Null, "nothing waits any more");
    assert_eq!(told(&missions, "left out 1 part(s)"), 1);

    // A second press, a second window, the app opened again.
    assert_eq!(missions.start_plan(WS, &id, &choices).unwrap_err().code, "missions_plan_changed");
    assert_eq!(missions.cancel_plan(WS, &id).unwrap_err().code, "missions_plan_changed");
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert_eq!(missions.start_plan(WS, &id, &choices).unwrap_err().code, "missions_plan_changed");
    assert_eq!((titles(&missions).len(), told(&missions, "started the plan")), (2, 1));
}

#[test]
fn a_start_cut_in_the_middle_goes_on_with_what_was_chosen_and_makes_no_second_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = three(&missions, &fake);
    missions.start_plan(WS, &id, &[choice(0, vec![])]).unwrap();
    // As if the app had closed between the start and its record.
    let raw = missions.store.watch_value(WS, "start-plan").unwrap().unwrap().replace("\"started\"", "\"starting\"");
    missions.store.set_watch_value(WS, "start-plan", &raw).unwrap();
    assert_eq!(missions.plan_view(WS).unwrap()["state"], "starting");
    missions.start_plan(WS, &id, &[choice(2, vec![])]).unwrap();
    assert_eq!(titles(&missions), ["Git"], "the frozen choice, the same agent");
}

#[test]
fn what_cannot_start_leaves_the_plan_waiting_and_nothing_started() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = three(&missions, &fake);
    let mut unknown = choice(0, vec![]);
    unknown.model = Some("nobody/none".into());
    let mut stranger = choice(0, vec![]);
    stranger.agent = Some("agent_of_another_project".into());
    for (choices, code) in [
        (vec![choice(0, vec![After::Part(1)]), choice(1, vec![After::Part(0)])], "dependency_cycle"),
        (vec![choice(1, vec![After::Part(0)])], "dependency_invalid"),
        (vec![choice(0, vec![After::Agent("agent_of_another_project".into())])], "dependency_invalid"),
        (vec![unknown], "missions_plan_cannot_start"),
        (vec![stranger], "missions_plan_agent_gone"),
        (vec![choice(0, vec![]), choice(0, vec![])], "missions_plan_invalid"),
        (vec![choice(9, vec![])], "missions_plan_invalid"),
        (vec![], "missions_plan_invalid"),
    ] {
        assert_eq!(missions.start_plan(WS, &id, &choices).unwrap_err().code, code);
        assert_eq!((titles(&missions).len(), missions.plan_view(WS).unwrap()["state"].as_str()), (0, Some("open")));
    }
    // The card says which part and why from these, so the second item checked is still the part it was in the plan.
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    let mut gone = choice(2, vec![]);
    gone.model = Some("nobody/none".into());
    let mut hard = choice(2, vec![]);
    hard.model = Some("claude:claude-sonnet-5-5".into());
    hard.effort = Some("beyond".into());
    for (refused, why) in [(gone, "model"), (hard, "effort")] {
        let error = missions.start_plan(WS, &id, &[choice(1, vec![]), refused]).unwrap_err();
        assert_eq!((error.code, error.current), ("missions_plan_cannot_start", Some(json!({"part": 2, "why": why}))));
    }
    missions.cancel_plan(WS, &id).unwrap();
    missions.cancel_plan(WS, &id).unwrap();
    assert_eq!((missions.plan_view(WS).unwrap(), told(&missions, "dropped the plan")), (Value::Null, 1));
}

#[test]
fn a_part_can_go_to_an_agent_that_exists_and_is_given_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c0", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    fake.finish(old.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    let id = propose(&missions, "p1", vec![part("Git", &[]), part("Screen", &["Git"])])["planId"].as_str().unwrap().to_owned();
    assert_eq!(missions.plan_options(WS).unwrap()["agents"][0]["agentId"], json!(old.agent_id));
    let mut git = choice(0, vec![]);
    git.agent = Some(old.agent_id.clone());
    missions.start_plan(WS, &id, &[git, choice(1, vec![After::Part(0)])]).unwrap();
    assert_eq!(titles(&missions).len(), 2, "one new agent, not two");
    let screen = missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == "Screen").unwrap();
    assert_eq!(missions.store.dependencies(WS, &screen.agent_id).unwrap()[0].depends_on, old.agent_id);
    assert_eq!(fake.prompts().iter().filter(|p| p.contains("Do Git.")).count(), 1);
}

#[test]
fn a_plan_needs_a_result_and_a_check_and_a_newer_one_takes_its_place() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let bare = propose(&missions, "p0", vec![json!({"title": "Git", "instructions": "Do it."})]);
    assert!(bare["ok"] == false && bare["error"].as_str().unwrap().contains("needs result and check"), "{bare}");
    let first = three(&missions, &fake);
    let second = propose(&missions, "p2", vec![part("Only this", &[])])["planId"].as_str().unwrap().to_owned();
    assert_ne!(first, second);
    assert_eq!(missions.start_plan(WS, &first, &[choice(0, vec![])]).unwrap_err().code, "missions_plan_changed");
    assert_eq!(missions.plan_view(WS).unwrap()["planId"], json!(second));
}

/// A plan of `parts` made in the coordinator's turn `run_coord_1`.
fn planned(missions: &Missions, parts: Vec<Value>) -> String {
    let answer = tools::call_in_run(missions, WS, Some("run_coord_1"), "p1", "missions_start_agents", &args(json!({"agents": parts, "proposal": true})));
    assert_eq!(answer["ok"], true, "{answer}");
    answer["planId"].as_str().unwrap().to_owned()
}

#[test]
fn a_part_given_to_an_agent_joins_the_plans_request_and_the_choices_are_shown_until_all_is_out() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c0", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    fake.finish(old.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    missions.store.set_request_of(WS, &old.agent_id, Some("run_before")).unwrap();
    let id = planned(&missions, vec![part("Git", &[]), part("Screen", &[]), part("Notes", &[])]);
    let mut git = choice(0, vec![]);
    git.agent = Some(old.agent_id.clone());
    missions.start_plan(WS, &id, &[git, choice(1, vec![])]).unwrap();
    assert_eq!(missions.store.requests_by_agent(WS).unwrap()[&old.agent_id], "run_coord_1");
    // As if the app had closed before its record: a window opened now shows what was chosen.
    let raw = missions.store.watch_value(WS, "start-plan").unwrap().unwrap().replace("\"started\"", "\"starting\"");
    missions.store.set_watch_value(WS, "start-plan", &raw).unwrap();
    let view = missions.plan_view(WS).unwrap();
    assert_eq!((view["chosen"].as_array().map(Vec::len), &view["chosen"][0]["agent"], &view["chosen"][1]["part"]), (Some(2), &json!(old.agent_id), &json!(1)), "{view}");
}

#[test]
fn a_plan_with_a_part_out_ends_with_the_refused_ones_named_and_never_opens_again() {
    for given in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        crate::engine_tests::n10_d2_tests::with_models(&fake);
        start(&missions, "c0", 1);
        let old = missions.store.agents(WS).unwrap().remove(0);
        fake.finish(old.run_id.as_deref().unwrap());
        missions.tick(WS).unwrap();
        let mut screen = part("Screen", &[]);
        screen["model"] = json!("claude:claude-sonnet-5-5");
        let id = planned(&missions, vec![part("Git", &[]), screen]);
        let mut git = choice(0, vec![]);
        git.agent = given.then(|| old.agent_id.clone());
        let mut second = choice(1, vec![]);
        second.model = Some("claude:claude-sonnet-5-5".into());
        if given {
            // The model goes away between the owner's press and the start of the new agent.
            let gate = Gate::after(0);
            fake.w().gate = Some((WS.into(), gate.clone()));
            std::thread::scope(|scope| {
                let starting = scope.spawn(|| missions.start_plan(WS, &id, &[git, second]));
                gate.held();
                fake.w().models.clear();
                gate.open();
                let started = starting.join().unwrap().unwrap();
                assert_eq!(started["refused"][0]["title"], "Screen", "{started}");
            });
            assert_eq!(titles(&missions).len(), 1);
        } else {
            missions.start_plan(WS, &id, &[git, second]).unwrap();
            // Cut before its record, and now neither can start: both are there already.
            let raw = missions.store.watch_value(WS, "start-plan").unwrap().unwrap().replace("\"started\"", "\"starting\"");
            missions.store.set_watch_value(WS, "start-plan", &raw).unwrap();
            fake.w().models.clear();
            missions.start_plan(WS, &id, &[choice(0, vec![])]).unwrap();
            assert_eq!(titles(&missions).len(), 3);
        }
        assert_eq!(missions.plan_view(WS).unwrap(), Value::Null, "it ended");
        assert_eq!(told(&missions, "\"Screen\" did not start"), usize::from(given));
    }
}

/// 23 Dec 2026: a window already open follows the project's version only; the plan did not move it.
#[test]
fn every_change_of_a_plan_a_pause_or_a_takeover_reaches_the_windows_already_open() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let version = || crate::views::revision(&missions.store.project(WS).unwrap().unwrap(), &missions.store.agents(WS).unwrap());
    let mut last = version();
    let mut moved = |what: &str| { let now = version(); assert!(now > last, "{what}: {last} -> {now}"); last = now; };
    let first = planned(&missions, vec![part("Git", &[])]);
    moved("a plan is shown");
    missions.cancel_plan(WS, &first).unwrap();
    moved("it is dropped");
    missions.pause_project(WS).unwrap();
    moved("the project is on pause");
    missions.resume_project(WS, &[]).unwrap();
    moved("it goes on");
    start(&missions, "c0", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    moved("an agent starts");
    missions.take_over(WS, &agent.agent_id, None, None, None).unwrap();
    moved("another takes over");
}

/// One part went to an agent that exists; `then` changes the project before the new agent of the other part starts.
fn half_out(then: impl FnOnce(&Missions, &str)) -> (tempfile::TempDir, Missions, String, Result<Value, crate::MissionsError>) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c0", 2);
    let old = missions.store.agents(WS).unwrap();
    for agent in &old {
        fake.finish(agent.run_id.as_deref().unwrap());
    }
    missions.tick(WS).unwrap();
    let id = planned(&missions, vec![part("Git", &[]), part("Screen", &[])]);
    let mut git = choice(0, vec![]);
    git.agent = Some(old[0].agent_id.clone());
    let choices = [git, choice(1, vec![After::Agent(old[1].agent_id.clone())])];
    let gate = Gate::after(0);
    fake.w().gate = Some((WS.into(), gate.clone()));
    let started = std::thread::scope(|scope| {
        let starting = scope.spawn(|| missions.start_plan(WS, &id, &choices));
        gate.held();
        then(&missions, &old[1].agent_id);
        gate.open();
        starting.join().unwrap()
    });
    fake.w().gate = None;
    (dir, missions, id, started)
}

fn archived(missions: &Missions, archived: bool) {
    missions.store.update_project(WS, move |p| {
        p.lifecycle = if archived { crate::Lifecycle::Archived } else { crate::Lifecycle::Active };
        Ok(())
    }).unwrap();
}

/// 23 Dec 2026 (F02): the call of the new agents refused as a whole left the plan at "starting" for good.
#[test]
fn a_plan_half_out_whose_rest_is_refused_as_a_whole_ends_with_it_named() {
    let (_dir, missions, id, started) = half_out(|missions, other| {
        let other = other.to_owned();
        missions.store.update_project(WS, move |p| { p.settings.verifiers.insert(other, json!({"of": "agent_x"})); Ok(()) }).unwrap();
    });
    let started = started.unwrap();
    assert_eq!(started["refused"][0]["title"], "Screen", "{started}");
    assert!(started["refused"][0]["error"].as_str().unwrap().contains("verifier"), "{started}");
    assert_eq!((missions.plan_view(WS).unwrap(), told(&missions, "\"Screen\" did not start")), (Value::Null, 1));
    assert_eq!(missions.cancel_plan(WS, &id).unwrap_err().code, "missions_plan_changed");
}

#[test]
fn a_start_that_fails_for_now_goes_on_later_or_the_owner_drops_the_rest_with_what_is_out_said() {
    for drop_it in [false, true] {
        let (_dir, missions, id, started) = half_out(|missions, _| archived(missions, true));
        assert!(started.is_err(), "{started:?}");
        assert_eq!(missions.plan_view(WS).unwrap()["state"], "starting");
        archived(&missions, false);
        if drop_it {
            missions.cancel_plan(WS, &id).unwrap();
            missions.cancel_plan(WS, &id).unwrap();
            assert_eq!(told(&missions, "dropped the rest of the plan"), 1);
            assert_eq!((told(&missions, "Already out, and it goes on: \"Git\" (a message to the agent"), told(&missions, "Not started: \"Screen\"")), (1, 1));
            assert_eq!(missions.start_plan(WS, &id, &[choice(1, vec![])]).unwrap_err().code, "missions_plan_changed");
        } else {
            missions.start_plan(WS, &id, &[choice(0, vec![])]).unwrap();
        }
        assert_eq!(titles(&missions).iter().filter(|t| *t == "Screen").count(), usize::from(!drop_it));
        assert_eq!(missions.plan_view(WS).unwrap(), Value::Null);
        assert_eq!(planned(&missions, vec![part("Other", &[])]).len(), 32, "a newer plan can be shown");
    }
}

/// 23 Dec 2026 (F02): the steps, the files and the owner's words reach an agent that exists too, beside what it has.
#[test]
fn parts_given_to_an_agent_keep_its_steps_and_files_and_one_too_long_is_refused_before_anything_is_sent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner = Some(crate::engine::OwnerMessage { text: "CUVINTELE-MELE".into(), at_ms: None, replies_since: 0 });
    start(&missions, "c0", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    let strings = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    missions.set_agent_steps(WS, &old.agent_id, &strings(&["old one", "old two"])).unwrap();
    missions.agent_step_done(WS, &old.conversation_id, 1, true).unwrap();
    missions.attach_files(WS, &old.agent_id, &strings(&["old.md"])).unwrap();
    fake.finish(old.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();

    let (mut git, mut api) = (part("Git", &[]), part("Api", &[]));
    git["steps"] = json!(["old one", "branch"]);
    git["files"] = json!(["new.md", "old.md"]);
    api["steps"] = json!(["route"]);
    let mut long = part("Long", &[]);
    long["instructions"] = json!("x".repeat(crate::engine::MESSAGE_MAX - 200));
    let mut many = part("Many", &[]);
    many["steps"] = json!((0..12).map(|i| format!("s{i}")).collect::<Vec<_>>());
    let to_old = |index: usize| PartChosen { agent: Some(old.agent_id.clone()), ..choice(index, vec![]) };
    let answer = tools::call(&missions, WS, "p1", "missions_start_agents", &args(json!({"agents": [git, api, many], "proposal": true, "attach_owner_message": true})));
    let id = answer["planId"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned();
    let sent = fake.prompts().len();
    let refused = missions.start_plan(WS, &id, &[to_old(0), to_old(2)]).unwrap_err();
    assert!(refused.code == "missions_plan_cannot_start" && refused.message.contains("\"Many\""), "{refused:?}");
    assert_eq!(refused.current, Some(json!({"part": 2, "why": "too_many_steps"})));
    assert_eq!((fake.prompts().len(), missions.plan_view(WS).unwrap()["state"].clone()), (sent, json!("open")));
    missions.start_plan(WS, &id, &[to_old(0), to_old(1)]).unwrap();
    // Cut before its record: the same start again adds nothing twice.
    let raw = missions.store.watch_value(WS, "start-plan").unwrap().unwrap().replace("\"started\"", "\"starting\"");
    missions.store.set_watch_value(WS, "start-plan", &raw).unwrap();
    missions.start_plan(WS, &id, &[to_old(0)]).unwrap();
    let steps = missions.store.project(WS).unwrap().unwrap().settings.agent_steps[&old.agent_id].clone();
    let shown: Vec<_> = steps.as_array().unwrap().iter().map(|s| (s["text"].as_str().unwrap(), s["done"] == true)).collect();
    assert_eq!(shown, [("old one", true), ("old two", false), ("old one", false), ("branch", false), ("route", false)]);
    assert_eq!(missions.attached_files(WS, &old.agent_id), ["new.md", "old.md"]);
    let words = fake.prompts()[sent..].join("\n") + &missions.store.pending_inbox(WS, &old.agent_id).unwrap().iter().map(|i| i.body.clone()).collect::<String>();
    for said in ["\n3. old one\n4. branch", "\n5. route", "Files attached to the task: new.md, old.md", "CUVINTELE-MELE", "Expected result: Git works"] {
        assert!(words.contains(said), "{said}: {words}");
    }

    // The owner's attached words take it over the limit of a message.
    fake.w().owner = Some(crate::engine::OwnerMessage { text: "o".repeat(1_000), at_ms: None, replies_since: 0 });
    let shown = tools::call(&missions, WS, "p2", "missions_start_agents", &args(json!({"agents": [long], "proposal": true, "attach_owner_message": true})));
    assert!(shown["ok"] == false && shown["error"].as_str().unwrap().contains("shorten the instructions"), "{shown}");
    // A plan kept by a version that did not measure it: refused at Start, with nothing sent.
    let id = planned(&missions, vec![part("Kept", &[])]);
    let raw = missions.store.watch_value(WS, "start-plan").unwrap().unwrap().replace("Do Kept.", &"x".repeat(crate::engine::MESSAGE_MAX));
    missions.store.set_watch_value(WS, "start-plan", &raw).unwrap();
    let sent = fake.prompts().len();
    let refused = missions.start_plan(WS, &id, &[to_old(0)]).unwrap_err();
    assert!(refused.code == "missions_plan_cannot_start" && refused.message.contains("shorten the instructions"), "{refused:?}");
    assert_eq!(refused.current, Some(json!({"part": 0, "why": "too_long"})));
    assert_eq!((fake.prompts().len(), missions.store.pending_inbox(WS, &old.agent_id).unwrap().iter().filter(|i| i.body.contains("xxx")).count()), (sent, 0));
}

/// 23 Dec 2026 (F02): the message and the request it belongs to are written together, whatever comes right after.
#[test]
fn a_part_that_reached_an_agent_never_leaves_it_under_its_old_request() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c0", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    fake.finish(old.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    missions.store.set_request_of(WS, &old.agent_id, Some("run_before")).unwrap();
    let id = planned(&missions, vec![part("Cut right after", &[])]);
    let body = "Do Cut right after.\n\nExpected result: Cut right after works\n\nHow it will be checked: npm test";
    *crate::store::CRASH_AFTER_MESSAGE_KEPT.lock().unwrap() = Some(body.into());
    let mut given = choice(0, vec![]);
    given.agent = Some(old.agent_id.clone());
    let _ = missions.start_plan(WS, &id, &[given]);
    *crate::store::CRASH_AFTER_MESSAGE_KEPT.lock().unwrap() = None;
    assert_eq!(missions.store.pending_inbox(WS, &old.agent_id).unwrap().len(), 1, "it reached the agent");
    assert_eq!(missions.store.requests_by_agent(WS).unwrap()[&old.agent_id], "run_coord_1");
}
