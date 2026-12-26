//! Round 3 of the Coordinator's tools (live on 1.1.69.7, 16 Nov 2026):
//! H5 "how much context is used, of how much", tokens per turn, and
//! lessons.md receiving the Coordinator's check note as if it were a lesson.

use crate::engine::Phase;
use crate::engine_tests::{args, setup, start, WS};
use crate::turns::{TurnEnd, TurnOrigin};
use crate::*;
use serde_json::{json, Value};

fn stdout(ts: &str, line: Value) -> Value {
    json!({"kind": "tool.stdout", "ts": ts, "payload": {"chunk": line.to_string()}})
}

fn claude_stream(ts: &str, line: Value) -> Value {
    json!({"kind": "evidence.added", "ts": ts, "payload": {"kind": "stream_json", "capabilityId": "external_agent.run", "content": line.to_string()}})
}

/// A Claude Code turn as its journal holds it: the adapter's per-request
/// context line (no window yet), then the turn's result naming the window.
fn claude_turn(used: u64, window: u64) -> Vec<Value> {
    vec![
        stdout("2026-11-16T10:00:01.000Z", json!({"format": "codevalanche.harness_context.v1", "source": "claude_cli", "activeContextTokens": used, "effectiveWindowTokens": null})),
        claude_stream("2026-11-16T10:00:02.000Z", json!({"type": "assistant", "parent_tool_use_id": null, "message": {"model": "claude-opus-5-5", "usage": {"input_tokens": 10, "cache_read_input_tokens": used - 10, "cache_creation_input_tokens": 0}}})),
        claude_stream("2026-11-16T10:00:03.000Z", json!({"type": "result", "parent_tool_use_id": null, "num_turns": 1, "usage": {"input_tokens": 10, "cache_read_input_tokens": used - 10, "cache_creation_input_tokens": 0},
            "modelUsage": {"claude-opus-5-5": {"contextWindow": window}}})),
    ]
}

fn codex_usage(ts: &str, total: u64, window: Value) -> Value {
    stdout(ts, json!({"schema": "codevalanche.harness_semantic_event.v1", "harnessId": "codex", "eventType": "thread/tokenUsage/updated",
        "raw": {"type": "thread/tokenUsage/updated", "tokenUsage": {"last": {"totalTokens": total}, "modelContextWindow": window}}}))
}

fn usage(run: &str, conversation: &str, input: u64, output: u64, at: i64) -> UsageRecord {
    UsageRecord {
        run_id: run.into(),
        workspace_id: WS.into(),
        conversation_id: conversation.into(),
        model_id: Some("anthropic-cli:claude-opus-5-5".into()),
        input: Some(input),
        output: Some(output),
        cache_read: Some(input / 2),
        cache_write: Some(0),
        total: input + output,
        recorded_at_ms: at,
    }
}

fn read(missions: &Missions, agent: &str) -> Value {
    let answer = tools::call(missions, WS, "read", "missions_read_agent", &args(json!({"agent": agent})));
    assert_eq!(answer["ok"], true, "{answer}");
    answer
}

// ---------------------------------------------- 1. context used, of how much

/// H5: the owner asked the Coordinator how much of an agent's context is
/// used. No tool said it. Now the agent's row and its read carry the
/// reading the meter on screen shows: tokens used, the window, the model,
/// when it was measured and where it came from.
#[test]
fn n10_r3_t1_an_agent_row_and_its_read_carry_the_context_reading_the_screen_shows() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.w().run_events.insert("run_1".into(), claude_turn(42_000, 200_000));
    fake.w().run_models.insert("run_1".into(), "anthropic-cli:claude-opus-5-5".into());
    let listed = tools::call(&missions, WS, "list", "missions_list_agents", &args(json!({})));
    let rows = listed["agents"].as_array().unwrap();
    let first = rows.iter().find(|r| r["title"] == "Task 0").unwrap();
    assert_eq!(first["context"], json!({"status": "measured", "usedTokens": 42_000, "windowTokens": 200_000, "percentUsed": 21.0,
        "model": "anthropic-cli:claude-opus-5-5", "measuredAt": "2026-11-16T10:00:03.000Z", "runId": "run_1", "source": "provider_reported"}));
    // The other agent's run reported nothing: unknown, never a guess.
    let second = rows.iter().find(|r| r["title"] == "Task 1").unwrap();
    assert_eq!(second["context"]["status"], "unknown", "{second}");
    assert!(second["context"].get("usedTokens").is_none() && second["context"].get("windowTokens").is_none());
    let agent = first["id"].as_str().unwrap();
    assert_eq!(read(&missions, agent)["context"], first["context"]);
}

/// H5: a window the provider did not report is null with no percentage,
/// and a compaction after the last reading makes it unknown, as the meter.
#[test]
fn n10_r3_t2_no_reported_window_is_null_and_a_compaction_clears_the_reading() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.w().run_events.insert("run_1".into(), vec![codex_usage("2026-11-16T10:00:01.000Z", 9_000, Value::Null)]);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let context = read(&missions, &agent.agent_id)["context"].clone();
    assert_eq!((context["usedTokens"].clone(), context["windowTokens"].clone(), context["percentUsed"].clone()), (json!(9_000), Value::Null, Value::Null), "{context}");
    assert!(context["model"].is_null(), "no model is named when the run reported none: {context}");
    fake.w().run_events.get_mut("run_1").unwrap().push(stdout("2026-11-16T10:00:05.000Z", json!({"schema": "codevalanche.harness_semantic_event.v1",
        "harnessId": "codex", "eventType": "item/completed", "raw": {"item": {"type": "contextCompaction"}}})));
    let context = read(&missions, &agent.agent_id)["context"].clone();
    assert_eq!(context["status"], "unknown", "{context}");
    assert_eq!(context["reason"], "compacted");
}

/// H5: a new turn that has reported nothing yet shows the reading of the
/// conversation's newest earlier run, as the meter fills an empty ring
/// from the newest finished run (L7).
#[test]
fn n10_r3_t3_a_fresh_turn_without_a_reading_shows_the_previous_runs_reading() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().run_events.insert("run_1".into(), claude_turn(30_000, 1_000_000));
    fake.finish("run_1");
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    missions.message_agent(WS, &agent.agent_id, "Go on with part 2.", false).unwrap();
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let now = agent.run_id.clone().unwrap();
    assert_ne!(now, "run_1", "a new run is the agent's current one");
    let context = read(&missions, &agent.agent_id)["context"].clone();
    assert_eq!((context["usedTokens"].clone(), context["runId"].clone()), (json!(30_000), json!("run_1")), "{context}");
    // The owner's own view of the thread says the same; the Coordinator's and an unreported one say nothing.
    let shown = missions.turns_view(WS, &agent.agent_id).unwrap()["context"].clone();
    assert_eq!((shown["used"].clone(), shown["window"].clone(), shown["percent"].clone()), (json!(30_000), json!(1_000_000), json!(3.0)));
    assert!(missions.turns_view(WS, crate::model::COORDINATOR).unwrap().get("context").is_none());
    fake.w().run_events.clear();
    assert!(missions.turns_view(WS, &agent.agent_id).unwrap().get("context").is_none());
}

/// H5: the Coordinator's own reading, from its own run, in the usage read
/// and beside the agents' list.
#[test]
fn n10_r3_t4_the_coordinators_own_context_is_read_from_its_run() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().run_events.insert("run_coord_1".into(), vec![codex_usage("2026-11-16T09:00:00.000Z", 64_000, json!(258_400))]);
    fake.w().run_models.insert("run_coord_1".into(), "codex:gpt-5.5".into());
    let usage = tools::call(&missions, WS, "u", "missions_get_usage", &args(json!({})));
    let context = usage["coordinator"]["context"].clone();
    assert_eq!((context["usedTokens"].clone(), context["windowTokens"].clone(), context["model"].clone()), (json!(64_000), json!(258_400), json!("codex:gpt-5.5")), "{usage}");
    assert_eq!(context["percentUsed"], 24.8);
    let listed = tools::call(&missions, WS, "list", "missions_list_agents", &args(json!({})));
    assert_eq!(listed["coordinatorContext"], context);
}

// ---------------------------------------------- 2. tokens per turn

/// The owner could not check usage against turns: no tool gave an agent's
/// tokens per turn. missions_read_agent now lists its newest turns with
/// the tokens each reported (null: not reported, never 0), bounded.
#[test]
fn n10_r3_t5_read_agent_gives_the_tokens_of_each_turn_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let agent = missions
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "r3-agent".into(),
            workspace_id: WS.into(),
            conversation_id: "r3-conversation".into(),
            title: "Synthetic task".into(),
            instructions: "Synthetic task".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    for i in 1..=23u64 {
        let run = format!("r3-run-{i}");
        missions.on_agent_turn_started(WS, &agent.conversation_id, &run, TurnOrigin::Coordinator, None).unwrap();
        fake.advance_for_tests(1_000);
        missions.on_agent_turn_finished(WS, &agent.conversation_id, &run, TurnEnd::Finished, "done", None, None, None, json!({})).unwrap();
        if i != 22 {
            missions.store.record_usage(&usage(&run, &agent.conversation_id, 1_000 * i, 100, 1_000 * i as i64)).unwrap();
        }
    }
    let answer = read(&missions, "r3-agent");
    let turns = answer["turnTokens"].as_array().unwrap();
    assert_eq!(turns.len(), context_use::TURN_TOKENS_MAX, "{answer}");
    assert_eq!(answer["turnTokensOmitted"], 3, "the older turns are counted, not listed");
    let last = turns.last().unwrap();
    assert_eq!((last["turn"].clone(), last["runId"].clone(), last["origin"].clone()), (json!(23), json!("r3-run-23"), json!("coordinator")));
    assert_eq!(last["tokens"], json!({"reported": true, "model": "anthropic-cli:claude-opus-5-5", "inputNewTokens": 11_500, "cacheReadTokens": 11_500,
        "cacheWriteTokens": 0, "outputTokens": 100, "totalTokens": 23_100, "newTokens": 11_600}));
    let unreported = turns.iter().find(|t| t["turn"] == 22).unwrap();
    assert_eq!(unreported["tokens"], json!({"reported": false}));
    assert_eq!(turns[0]["turn"], 4);
}

/// Round 4 (P3b): a Codex turn stopped before its first answer has no tokens
/// reported, as in its CLI; the read says why, never 0.
#[test]
fn n10_r4_09_a_turn_stopped_before_any_report_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let agent = missions
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "r4-agent".into(),
            workspace_id: WS.into(),
            conversation_id: "r4-conversation".into(),
            title: "Codex task".into(),
            instructions: "Codex task".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    missions.on_agent_turn_started(WS, &agent.conversation_id, "r4-run-1", TurnOrigin::Coordinator, None).unwrap();
    missions.on_agent_turn_finished(WS, &agent.conversation_id, "r4-run-1", TurnEnd::Stopped, "", None, None, None, json!({})).unwrap();
    let answer = read(&missions, "r4-agent");
    assert_eq!(answer["turnTokens"][0]["tokens"], json!({"reported": false, "reason": "stopped_before_the_provider_reported"}), "{answer}");
}

/// The Coordinator's own turns, with their tokens, in the usage read.
#[test]
fn n10_r3_t6_the_coordinators_turns_with_their_tokens_are_in_the_usage_read() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    missions.store.record_usage(&usage("run_coord_1", "cwc_coord", 5_000, 300, 1_000)).unwrap();
    missions.store.record_usage(&usage("run_coord_2", "cwc_coord", 7_000, 200, 2_000)).unwrap();
    let answer = tools::call(&missions, WS, "u", "missions_get_usage", &args(json!({})));
    let turns = answer["coordinator"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2, "{answer}");
    assert_eq!(turns[1]["runId"], "run_coord_2");
    assert_eq!(turns[1]["tokens"]["outputTokens"], 200);
    assert!(turns[1]["at"].as_str().is_some());
}

// ---------------------------------------------- 3. lessons.md holds lessons

/// lessons.md received the Coordinator's verification note word for word,
/// as an `app_fact` line that reads as a lesson. A failed check is now the
/// app's record in checks.md, in a shape that says it is one; lessons.md
/// takes only lessons, and the answer tells the Coordinator it may write
/// the lesson in its own words.
#[test]
fn n10_r3_t7_a_failed_check_is_a_check_record_not_a_lesson_and_the_coordinator_is_told() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.finish("run_1");
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let note = "Verificare: testul 3 pică, butonul nu salvează.";
    let answer = tools::call(&missions, WS, "v", "missions_verify_agent", &args(json!({"agent": agent.agent_id, "outcome": "failed", "note": note})));
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(answer["lesson"].as_str().is_some_and(|l| l.contains("missions_remember") && l.contains("lesson")), "{answer}");
    let memory = fake.w().memory.clone();
    assert!(memory.iter().all(|(file, _)| file != "lessons.md"), "no check note in lessons.md: {memory:?}");
    let checks: Vec<&(String, String)> = memory.iter().filter(|(file, _)| file == "checks.md").collect();
    assert_eq!(checks.len(), 1, "{memory:?}");
    let record: Value = serde_json::from_str(checks[0].1.strip_prefix("- ").unwrap()).unwrap();
    assert_eq!(record["kind"], "app_fact");
    assert_eq!(record["record"], "failed_check");
    assert_eq!(record["checkNote"], note);
    assert!(record.get("coordinatorQuote").is_none() && record.get("quote").is_none(), "nothing a lesson reader takes as a lesson");
    // The Coordinator's own lesson still goes to lessons.md.
    let kept = tools::call_in_run(&missions, WS, Some("run_coord_2"), "call_l", "missions_remember", &args(json!({"kind": "lesson", "note": "Check the save button before calling a form done."})));
    assert_eq!(kept["ok"], true, "{kept}");
    assert_eq!(fake.w().memory.iter().filter(|(file, _)| file == "lessons.md").count(), 1);
}

/// A replayed failed-check record is written once (the shell's dedupe).
#[test]
fn n10_r3_t8_a_check_record_is_written_once_in_the_memory_folder() {
    let dir = tempfile::tempdir().unwrap();
    let line = r#"- {"kind":"app_fact","record":"failed_check","source":{"checkId":1},"checkNote":"Synthetic mismatch"}"#;
    for _ in 0..2 {
        crate::memory::append_line_in(dir.path(), "checks.md", line, 1_000).unwrap();
    }
    let saved = std::fs::read_to_string(dir.path().join("checks.md")).unwrap();
    assert_eq!(saved.lines().filter(|l| l.contains("Synthetic mismatch")).count(), 1, "{saved}");
}

/// Round 4 (P3b): the Coordinator read its own context mid-turn: tokens but
/// no percentage, because Claude Code names the window only when a turn ends.
/// Its previous turn on the same model reported the window.
#[test]
fn n10_r4_10_a_running_turn_takes_the_window_its_previous_turn_reported() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let running = claude_turn(93_132, 1_000_000)[..2].to_vec();
    fake.w().run_events.insert("run_coord_1".into(), running);
    fake.w().run_events.insert("run_coord_0".into(), claude_turn(40_000, 1_000_000));
    for run in ["run_coord_0", "run_coord_1"] {
        fake.w().run_models.insert(run.into(), "anthropic-cli:claude-opus-5-5".into());
    }
    missions.store.record_usage(&usage("run_coord_0", "cwc_coord", 5_000, 300, 1_000)).unwrap();
    let usage = tools::call(&missions, WS, "u", "missions_get_usage", &args(json!({})));
    let context = usage["coordinator"]["context"].clone();
    assert_eq!((context["usedTokens"].clone(), context["windowTokens"].clone(), context["percentUsed"].clone()), (json!(93_132), json!(1_000_000), json!(9.3)), "{context}");
    assert_eq!(context["windowSource"], "previous_turn");
    // Another model's earlier window is never taken.
    fake.w().run_models.insert("run_coord_0".into(), "codex:gpt-5.5".into());
    let usage = tools::call(&missions, WS, "u2", "missions_get_usage", &args(json!({})));
    assert!(usage["coordinator"]["context"]["windowTokens"].is_null(), "{usage}");
}
