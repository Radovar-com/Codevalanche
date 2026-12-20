//! n10 level-2 probe scenarios p05 and p13, ported unchanged from T0
//! (claude/n10-T0 @ 1129919d4, `tests/n10_l2_probes.rs`) onto the candidate
//! for the final gate (poarta finala, integrator 15 Nov 2026 12:40Z).
//!
//! Probes 5 and 13 of table 10.2 need more than the fake ports of the
//! Missions crate: real journal files, the real runs service. They are scored
//! from here. Probe 2 (push) and probe 3 (Stop) are not here: the native rule
//! replaced their old criteria (CONFLICTE-REGULA-NATIVA.md A and D); probe 12
//! is scored from `sol_g_p12` on a fake clock. Only the T0 scenarios' bodies
//! are kept; no assertion changed. Compiled only with the crate feature
//! `n10-probes`, run by the gate:
//! `cargo test -p codevalanche-agent-runtime --features n10-probes --test n10_l2_probes`.
//!
//! Needs `FN3_TEST_ROOT` (a writable folder), as every runtime fixture does.
#![allow(dead_code)]

#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}

use codevalanche_agent_runtime::{
    http::{
        response::AgentResponse,
        runs::service::RunsService,
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
    time::{Duration, Instant},
};

#[track_caller]
fn red(problem: &str, package: &str, what: &str) -> ! {
    panic!("n10 red: {problem} ({package}) - {what}")
}

#[track_caller]
fn probe(ok: bool, problem: &str, package: &str, what: &str) {
    if !ok {
        red(problem, package, what);
    }
}

/// The 95th percentile of `samples` (nearest rank).
fn p95(samples: &[Duration]) -> Duration {
    let mut sorted = samples.to_vec();
    sorted.sort();
    let rank = ((sorted.len() as f64) * 0.95).ceil() as usize;
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn get(path: &str) -> AgentRequest {
    AgentRequest {
        method: "GET".into(),
        path: path.into(),
        query: BTreeMap::new(),
        query_pairs: vec![],
        headers: BTreeMap::new(),
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

fn body(response: &AgentResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

/// Writes `count` finished runs into the runtime's real journal, each with
/// `tools` tool calls (requested + resolved), in the fixture's workspace root:
/// the shape a day of agent work leaves.
fn journal_runs(runtime: &codevalanche_agent_runtime::runtime::NativeRuntime, root: &str, count: usize, tools: usize) {
    for i in 0..count {
        let run = format!("run_n10_{i:04}");
        let ts = format!("2026-10-29T{:02}:{:02}:{:02}.000Z", 8 + i / 3600 % 10, i / 60 % 60, i % 60);
        let start = json!({
            "correlationId": format!("correlation_{i}"), "parentRunId": null,
            "actor": {"id": "fixture-user", "kind": "local_user"},
            "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{root}"), "conversationId": format!("conversation_{i}")},
            "goal": format!("Task {i}: read the files and change one"), "permissionMode": "ask", "permissionSnapshot": [],
            "fullAccessAuthority": null, "retryOfRunId": null
        });
        runtime.store.append(&run, "run.started", &start, &ts).unwrap();
        for t in 0..tools {
            let call = format!("tool_{i}_{t}");
            runtime.store.append(&run, "tool.requested", &json!({"toolCallId": call, "capabilityId": "external_agent.run", "providerId": "external-agent", "input": {"prompt": "Change a file ".repeat(8)}, "cancelPolicy": "boundary_only"}), &ts).unwrap();
            runtime.store.append(&run, "tool.resolved", &json!({"toolCallId": call, "capabilityId": "external_agent.run", "providerId": "external-agent", "output": {"summary": "done ".repeat(16)}}), &ts).unwrap();
        }
        runtime.store.append(&run, "run.finished", &json!({"reason": "completed"}), &ts).unwrap();
    }
}

/// Probe 13 [2]: the runs list answers in <= 300 ms with 200 runs (V1, #41).
/// The first answer (nothing cached yet) and the p95 of 20 answers both count.
#[cfg(feature = "n10-probes")]
#[test]
fn n10_l2_p13_runs_list_200_runs_under_300ms() {
    let (temp, runtime, ctx, _run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let root = temp.path().to_str().unwrap().to_owned();
    journal_runs(&runtime, &root, 200, 12);
    let service = RunsService::new(runtime.clone());
    let mut samples = Vec::new();
    let mut listed = 0;
    for _ in 0..20 {
        let began = Instant::now();
        let response = service.dispatch(&ctx, &get(RUNS), &Lease).expect("the runs list answers natively");
        samples.push(began.elapsed());
        assert_eq!(response.status, 200);
        listed = body(&response)["runs"].as_array().map_or(0, |r| r.len());
    }
    eprintln!("n10_l2_p13: first {:?}, p95 {:?}, listed {listed}", samples[0], p95(&samples));
    probe(listed >= 200, "#41", "V1", &format!("only {listed} of 200 runs listed"));
    probe(samples[0] <= Duration::from_millis(300), "#41", "V1", &format!("first answer took {:?} (> 300 ms) with 200 runs", samples[0]));
    probe(p95(&samples) <= Duration::from_millis(300), "#41", "V1", &format!("p95 {:?} (> 300 ms) with 200 runs", p95(&samples)));
}

// ---------------------------------------------------------------------------
// Probe 12: announcement latency over the real engine, store and poll beat.
// ---------------------------------------------------------------------------

use codevalanche_missions::{
    tools, CoordinatorTurn, Missions, MissionsResult, MissionsStore, Observation, Phase, Ports, Project, Role, RunStart,
};
use std::sync::Mutex;

/// The shell's poll beat (`T/missions.rs` `POLL_INTERVAL`, 2 s at 87376c610).
/// The scenario polls exactly as the shell's `missions-poll` thread does.
const SHELL_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Real wall clock, runs held in memory, every chat row and every started
/// run stamped with the instant it happened.
#[derive(Default)]
struct Clocked {
    runs: Mutex<std::collections::HashMap<String, Observation>>,
    started: Mutex<Vec<(String, Role, Instant)>>,
    posts: Mutex<Vec<(String, String, Instant)>>,
    conversations: Mutex<usize>,
}

impl Clocked {
    fn set(&self, run: &str, phase: Phase, answer: &str) {
        let mut runs = self.runs.lock().unwrap();
        let seq = runs.get(run).map_or(1, |o| o.seq + 1);
        runs.insert(run.into(), Observation { phase, answer: answer.into(), error: None, seq });
    }
    fn started_runs(&self) -> Vec<(String, Role, Instant)> {
        self.started.lock().unwrap().clone()
    }
}

impl Ports for Clocked {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
    }
    fn create_conversation(&self, _: &Project, _: &str, key: &str) -> MissionsResult<String> {
        let mut n = self.conversations.lock().unwrap();
        *n += 1;
        Ok(format!("cwc_{}_{key}", *n))
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        unreachable!("agents work in the project folder")
    }
    fn start_run(&self, _: &Project, start: &RunStart) -> MissionsResult<String> {
        let mut started = self.started.lock().unwrap();
        let run = format!("run_{}", started.len() + 1);
        started.push((run.clone(), start.role, Instant::now()));
        drop(started);
        self.set(&run, Phase::Running, "");
        Ok(run)
    }
    fn observe(&self, run_id: &str) -> Option<Observation> {
        self.runs.lock().unwrap().get(run_id).cloned()
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        false
    }
    fn cancel(&self, run_id: &str) {
        self.set(run_id, Phase::Cancelled, "");
    }
    fn post(&self, _: &Project, message_id: &str, body: &str) -> MissionsResult<()> {
        let mut posts = self.posts.lock().unwrap();
        if !posts.iter().any(|(id, _, _)| id == message_id) {
            posts.push((message_id.into(), body.into(), Instant::now()));
        }
        Ok(())
    }
    fn append_memory(&self, _: &Project, file: &str, _: &str) -> MissionsResult<String> {
        Ok(format!("docs/project-memory/{file}"))
    }
}

// ---------------------------------------------------------------------------
// Probe 5: an agent that goes on by itself after a wait (A1, #17).
// ---------------------------------------------------------------------------

/// Probe 5 [2]: an agent ends its turn waiting on background work; later its
/// CLI starts a turn by itself. The run arrives with the input the runtime
/// gives such a turn (`harness_turns`), is classified as the shell does
/// (`T/missions.rs` `prepare`), and ends with the final answer. Passes when:
/// the final answer is taken (its row reaches the coordinator chat and the
/// wake), it is turn N+1 with origin `harness` in the coordinator's tools, and
/// nothing says the owner wrote.
#[cfg(feature = "n10-probes")]
#[test]
fn n10_l2_p05_resumed_after_wait_is_turn_n_plus_1_from_harness() {
    use codevalanche_agent_runtime::runtime::harness_turns;
    const WS: &str = "ws_n10_p05";
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let temp = tempfile::tempdir_in(root).unwrap();
    let (database, _) = codevalanche_store::Store::open(
        temp.path().join("missions.sqlite"),
        codevalanche_store::StoreOptions { backup_interval: None, ..Default::default() },
    )
    .unwrap();
    let ports = Arc::new(Clocked::default());
    let missions = Missions::new(MissionsStore::new(Arc::new(database)), ports.clone());
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_coord_0".into(),
            model_id: Some("anthropic/claude".into()),
            words: "Run the long build and tell me how it went.".into(),
            by_missions: false,
        })
        .unwrap();
    let started = tools::call(&missions, WS, "call_1", "missions_start_agents",
        json!({"agents": [{"title": "Build", "instructions": "Run the build in the background and report."}]}).as_object().unwrap());
    assert_eq!(started["ok"], true, "{started}");
    let agent_id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let first_run = ports.started_runs().into_iter().find(|(_, r, _)| *r == Role::Agent).expect("turn 1 started").0;
    ports.set("run_coord_0", Phase::Finished, "ok");

    // Turn 1 ends while the build keeps running in the background.
    ports.set(&first_run, Phase::Finished, "The build runs in the background; I will report when it ends.");
    missions.tick(WS).unwrap();
    for (wake, role, _) in ports.started_runs() {
        if role == Role::Coordinator {
            ports.set(&wake, Phase::Finished, "ok");
        }
    }
    missions.tick(WS).unwrap();

    // The CLI starts turn 2 by itself when the background wait ends.
    let notices = json!([{"summary": "Background command \"cargo build\" completed (exit code 0)"}]);
    let input = json!({"harnessTurn": true, "prompt": harness_turns::harness_turn_prompt(&notices)});
    let agent = missions.list_agents(WS).unwrap().into_iter().find(|a| a.agent_id == agent_id).unwrap();
    let self_run = "run_harness_turn_2";
    ports.set(self_run, Phase::Running, "");
    if harness_turns::is_harness_turn_input(&input) {
        missions.on_agent_self_turn(WS, &agent.conversation_id, self_run).unwrap();
    } else {
        missions.on_direct_agent_turn(WS, &agent.conversation_id, self_run).unwrap();
    }
    let final_answer = "Final: the build passed, 214 tests green.";
    ports.set(self_run, Phase::Finished, final_answer);
    let wakes_before = ports.started_runs().iter().filter(|(_, r, _)| *r == Role::Coordinator).count();
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();

    let posts: Vec<String> = ports.posts.lock().unwrap().iter().map(|(_, body, _)| body.clone()).collect();
    let new_wake_started = ports.started_runs().iter().filter(|(_, r, _)| *r == Role::Coordinator).count() > wakes_before;
    let read = tools::call(&missions, WS, "call_read", "missions_read_agent", json!({"agent": agent_id}).as_object().unwrap());
    let said_owner = posts.iter().any(|p| {
        let p = p.to_lowercase();
        p.contains("owner wrote") || p.contains("the owner wrote") || p.contains("ownerul a scris")
    });
    eprintln!("n10_l2_p05: rows {posts:?}\nread_agent {read}");
    probe(posts.iter().any(|p| p.contains(final_answer)), "#17", "A1", "the final answer of the self-started turn never reached the coordinator chat");
    probe(new_wake_started, "#17", "A1", "the final answer did not wake the idle coordinator");
    probe(!said_owner, "#17", "A1", "a row says the owner wrote, for a turn the CLI started by itself");
    // K1.6: the tool answer carries `turn`, `runId`, `turnOrigin`, `turnEndedAt`.
    let (turn, origin, run) = (read["turn"].as_u64(), read["turnOrigin"].as_str(), read["runId"].as_str());
    probe(turn == Some(2) && origin == Some("harness") && run == Some(self_run), "#17", "A1",
        &format!("missions_read_agent does not show turn N+1 from the harness (turn {turn:?}, turnOrigin {origin:?}, runId {run:?})"));
}
