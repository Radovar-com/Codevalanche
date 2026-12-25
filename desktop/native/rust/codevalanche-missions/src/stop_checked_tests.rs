//! Independent checks of Stop, pause and takeover.
use serde_json::{json, Value};
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::plan::PartChosen;
use crate::{tools, Agent, AgentState, Missions, Phase};

fn agents(m: &Missions) -> Vec<Agent> { m.store.agents(WS).unwrap() }
fn part(title: &str) -> Value { json!({"title": title, "instructions": format!("Do {title}."), "result": "ok", "check": "npm test", "after": []}) }
fn propose(m: &Missions, call: &str, parts: Vec<Value>) -> Value {
    tools::call_in_run(m, WS, Some("run_coord_1"), call, "missions_start_agents", &args(json!({"agents": parts, "proposal": true})))
}
fn choice(part: usize) -> PartChosen { PartChosen { part, model: None, effort: None, agent: None, after: vec![] } }
fn minutes(m: &Missions, fake: &Fake, n: usize) { for _ in 0..n { fake.advance_for_tests(60_000); m.tick(WS).unwrap(); } }

/// d3 as it can happen now: the too long plan is refused at the proposal, and nothing is stuck after it.
#[test]
fn d3_a_too_long_plan_is_refused_by_name_and_a_new_one_can_be_shown() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _) = setup(&dir);
    let mut long = part("Screen");
    long["instructions"] = json!("x".repeat(19_990));
    let shown = propose(&m, "p1", vec![part("Git"), long]);
    assert_ne!(shown["ok"], true, "{shown}");
    assert!(shown.to_string().contains("Screen"), "named: {shown}");
    assert_eq!(m.plan_view(WS).unwrap(), Value::Null);
    let next = propose(&m, "p2", vec![part("Other")]);
    assert_eq!(next["ok"], true, "{next}");
}

/// d3's real precondition, as 1.1.90.x left it on disk: `starting`, one message out, the rest too long.
#[test]
fn d3_a_plan_left_starting_by_an_older_version_has_a_way_out() {
    for drop_it in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        start(&m, "c0", 1);
        let old = agents(&m).remove(0);
        fake.finish(old.run_id.as_deref().unwrap());
        m.tick(WS).unwrap();
        let shown = propose(&m, "p1", vec![part("Git"), part("Screen")]);
        let id = shown["planId"].as_str().unwrap().to_owned();
        let mut raw: Value = serde_json::from_str(&m.store.watch_value(WS, "start-plan").unwrap().unwrap()).unwrap();
        let mut long = part("Screen");
        long["instructions"] = json!("x".repeat(19_990));
        raw["state"] = json!("starting");
        raw["frozen"] = json!({"items": [long], "handed": [{"agent": old.agent_id, "message": "Do Git.", "sent": true}], "choices": []});
        m.store.set_watch_value(WS, "start-plan", &raw.to_string()).unwrap();
        let first = if drop_it { m.cancel_plan(WS, &id).map(|_| Value::Null) } else { m.start_plan(WS, &id, &[choice(0)]) };
        let after = m.plan_view(WS).unwrap();
        assert_eq!(after, Value::Null, "drop={drop_it} {first:?}");
        assert_eq!(propose(&m, "p2", vec![part("Other")])["ok"], true);
    }
}

/// The stop is never confirmed for a long time, over an app restart too: no second author, one after it ends.
#[test]
fn a_takeover_waits_as_long_as_the_old_run_and_starts_once() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let old = agents(&m).remove(0);
    let run = old.run_id.clone().unwrap();
    fake.w().slow_cancel = true;
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    fake.set(&run, Phase::Running, "", 5);
    minutes(&m, &fake, 30);
    assert_eq!(agents(&m).len(), 1, "a second author beside a run not ended");
    // The app closes in the middle and starts again.
    drop(m);
    let m = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    minutes(&m, &fake, 3);
    assert_eq!(agents(&m).len(), 1, "a second author after a restart");
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    assert_eq!(agents(&m).len(), 1);
    fake.set(&run, Phase::Cancelled, "", 6);
    minutes(&m, &fake, 3);
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    minutes(&m, &fake, 3);
    let all = agents(&m);
    assert_eq!(all.len(), 2);
    assert_eq!(all.iter().filter(|a| a.state == AgentState::Working).count(), 1);
    assert_eq!(fake.w().runs[&run].phase, Phase::Cancelled);
    assert!(!all.iter().any(|a| a.stopping()));
}

/// The owner writes in the old conversation while the takeover waits: the old one works, no new author.
#[test]
fn owner_turn_in_the_old_chat_while_it_waits_drops_the_takeover() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let old = agents(&m).remove(0);
    let run = old.run_id.clone().unwrap();
    fake.w().slow_cancel = true;
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    fake.set(&run, Phase::Running, "", 5);
    m.tick(WS).unwrap();
    fake.set("run_owner", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &old.conversation_id, "run_owner", crate::turns::TurnOrigin::Owner, None).unwrap();
    fake.set(&run, Phase::Cancelled, "", 6);
    minutes(&m, &fake, 3);
    assert_eq!(agents(&m).len(), 1, "two authors");
    assert_eq!(fake.w().runs["run_owner"].phase, Phase::Running, "the owner's own turn is not stopped");
}
