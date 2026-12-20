//! Plan fundație N10: the "Action × Phase" matrix. Every action the owner or
//! the coordinator can take on an agent or its mission, against every phase
//! of the agent's turn, over the fake runtime of `engine_tests`. For each
//! cell: the call returns (each cell runs on its own thread, waited on with a
//! deadline), its answer is defined (Ok, or a known refusal code), it has at
//! most one effect (one run started, one row posted), the agent's state then
//! agrees with what the runtime says, and the mission never reads Archived
//! while anything of it still runs.

use std::sync::mpsc;
use std::time::Duration;

use serde_json::{json, Map};

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ph {
    NotStarted,
    Starting,
    Running,
    Waiting,
    FinishedUnverified,
    Failed,
    Cancelled,
    Unreadable,
}

const PHASES: [Ph; 8] = [
    Ph::NotStarted,
    Ph::Starting,
    Ph::Running,
    Ph::Waiting,
    Ph::FinishedUnverified,
    Ph::Failed,
    Ph::Cancelled,
    Ph::Unreadable,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Act {
    /// The owner's message (or the coordinator's queued words).
    Send,
    /// Stop on the agent's card.
    Stop,
    /// Archive the mission.
    Archive,
    /// The owner's Reopen on the card.
    Reopen,
    /// The coordinator's `missions_reopen_agent`.
    ReopenTool,
    /// An answer to the agent's open request.
    Approve,
    /// The coordinator's correction steered into the running turn.
    Steer,
}

const ACTIONS: [Act; 7] = [Act::Send, Act::Stop, Act::Archive, Act::Reopen, Act::ReopenTool, Act::Approve, Act::Steer];

/// Refusals a cell may answer with; anything else is undefined.
const KNOWN_CODES: [&str; 3] = ["projects_archive_unconfirmed", "missions_tool_invalid", "projects_task_stop_required"];

const WORDS: &str = "matrix words";

/// The mission with one agent, "Task 0", in `phase`.
fn at_phase(phase: Ph) -> (tempfile::TempDir, Missions, Fake, String) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.set_launch_on_poll(matches!(phase, Ph::NotStarted | Ph::Starting));
    assert_eq!(start(&missions, "matrix", 1)["ok"], true);
    missions.set_launch_on_poll(false);
    let id = missions.store.agents(WS).unwrap().remove(0).agent_id;
    match phase {
        Ph::NotStarted | Ph::Running => {}
        Ph::Starting => {
            // The app wrote "starting" and stopped before the runtime answered.
            missions.store.update_agent(&id, None, |a| {
                a.state = AgentState::Starting;
                Ok(())
            }).unwrap();
        }
        Ph::Waiting => {
            fake.set("run_1", Phase::Waiting, "", 2);
            fake.w().requests.insert("run_1".into(), json!({"kind": "question", "requestId": "q1"}));
            missions.tick(WS).unwrap();
        }
        Ph::FinishedUnverified => {
            fake.finish("run_1");
            missions.tick(WS).unwrap();
        }
        Ph::Failed => {
            fake.set("run_1", Phase::Failed, "", 2);
            missions.tick(WS).unwrap();
        }
        Ph::Cancelled => {
            missions.stop_agent(WS, &id, true).unwrap();
        }
        Ph::Unreadable => {
            // The run still runs, but the runtime cannot say so now.
            fake.w().runs.remove("run_1");
            fake.w().unreadable.push("run_1".into());
        }
    }
    let expected = match phase {
        Ph::NotStarted => AgentState::Queued,
        Ph::Starting => AgentState::Starting,
        Ph::Running | Ph::Unreadable => AgentState::Working,
        Ph::Waiting => AgentState::Waiting,
        Ph::FinishedUnverified => AgentState::Idle,
        Ph::Failed => AgentState::Failed,
        Ph::Cancelled => AgentState::Cancelled,
    };
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, expected, "setup of {phase:?}");
    (dir, missions, fake, id)
}

fn act(missions: &Missions, id: &str, action: Act) -> Result<String, MissionsError> {
    match action {
        Act::Send => missions.message_agent(WS, id, WORDS, false).map(|(_, d)| format!("{d:?}")),
        Act::Stop => missions.task_action(WS, id, None, "stop", None).map(|a| format!("{:?}", a.state)),
        Act::Archive => missions.archive(WS).map(|p| format!("{:?}", p.lifecycle)),
        Act::Reopen => missions.task_action(WS, id, None, "reopen", Some(WORDS)).map(|a| format!("{:?}", a.state)),
        Act::ReopenTool => missions.reopen_agent(WS, id, Some(WORDS), None).map(|(_, d)| format!("{d:?}")),
        Act::Approve => {
            let mut answers = Map::new();
            answers.insert("q1".into(), json!({"options": ["yes"]}));
            missions.answer_agent(WS, id, &answers).map(|r| match r {
                Ok(_) => "answered".to_owned(),
                Err(_) => "refused".to_owned(),
            })
        }
        Act::Steer => missions.message_agent_identified(WS, id, WORDS, true, Some("call-steer")).map(|(_, d)| format!("{d:?}")),
    }
}

fn active(phase: Phase) -> bool {
    matches!(phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused)
}

/// What is wrong with the mission now, as sentences for the cell's report.
fn broken(missions: &Missions, fake: &Fake, id: &str, when: &str) -> Vec<String> {
    let mut out = vec![];
    let agent = missions.store.agent(id).unwrap().unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let w = fake.w();
    let conversation_runs: Vec<&String> = w
        .started
        .iter()
        .filter(|(_, s)| s.conversation_id == agent.conversation_id)
        .map(|(run, _)| run)
        .collect();
    let live = conversation_runs.iter().filter(|run| w.runs.get(run.as_str()).is_some_and(|o| active(o.phase))).count();
    if live > 1 {
        out.push(format!("{when}: {live} runs live in the agent's conversation"));
    }
    let unknown = agent.run_id.as_ref().is_some_and(|run| w.unreadable.contains(run));
    let run_live = agent.run_id.as_ref().is_some_and(|run| w.runs.get(run).is_some_and(|o| active(o.phase)));
    if !unknown {
        match agent.state {
            AgentState::Working | AgentState::Waiting if !run_live => {
                out.push(format!("{when}: agent {:?} but its run {:?} is not live", agent.state, agent.run_id))
            }
            AgentState::Idle | AgentState::Done | AgentState::Failed | AgentState::Cancelled
                if run_live && agent.waiting_reason.as_deref() != Some(STOPPING) =>
            {
                out.push(format!("{when}: agent {:?} ({:?}) while its run still runs", agent.state, agent.waiting_reason))
            }
            _ => {}
        }
    }
    if project.lifecycle == Lifecycle::Archived {
        let running: Vec<&String> = w.runs.iter().filter(|(_, o)| active(o.phase)).map(|(r, _)| r).collect();
        if !running.is_empty() || !w.unreadable.is_empty() {
            out.push(format!("{when}: archived while {running:?} run and {:?} cannot be read", w.unreadable));
        }
    }
    out
}

/// One cell: Ok(the answer, for the table) or Err(what is red).
fn cell(phase: Ph, action: Act) -> Result<String, String> {
    let (_dir, missions, fake, id) = at_phase(phase);
    let conversation = missions.store.agent(&id).unwrap().unwrap().conversation_id;
    let (starts_before, posts_before) = {
        let w = fake.w();
        (
            w.started.iter().filter(|(_, s)| s.conversation_id == conversation).count(),
            w.posts.len(),
        )
    };
    let answer = act(&missions, &id, action);
    let mut red = vec![];
    let shown = match &answer {
        Ok(text) => text.clone(),
        Err(e) if KNOWN_CODES.contains(&e.code) => format!("refused {}", e.code),
        Err(e) => {
            red.push(format!("undefined answer {} {}", e.code, e.message));
            format!("error {}", e.code)
        }
    };
    red.extend(broken(&missions, &fake, &id, "after the action"));
    // A double press: the same answer kind, and no second effect.
    if matches!(action, Act::Stop | Act::Archive | Act::Approve) {
        match act(&missions, &id, action) {
            Err(e) if !KNOWN_CODES.contains(&e.code) => red.push(format!("second press: undefined answer {} {}", e.code, e.message)),
            _ => {}
        }
        red.extend(broken(&missions, &fake, &id, "after the second press"));
    }
    let mut ticks = |red: &mut Vec<String>, label: &str| {
        for n in 0..2 {
            if let Err(e) = missions.tick(WS) {
                red.push(format!("{label} tick {n} failed: {} {}", e.code, e.message));
            }
            red.extend(broken(&missions, &fake, &id, &format!("{label} tick {n}")));
        }
    };
    ticks(&mut red, "after");
    if phase == Ph::Unreadable {
        // The runtime can be read again: the run ended if a stop reached it, else it still runs.
        {
            let mut w = fake.w();
            let stopped = w.cancels.iter().any(|r| r == "run_1");
            w.unreadable.clear();
            let phase = if stopped { Phase::Cancelled } else { Phase::Running };
            w.runs.insert("run_1".into(), Observation { phase, answer: String::new(), error: None, seq: 5 });
        }
        ticks(&mut red, "readable again,");
    }
    if action == Act::Approve && fake.w().answered.len() > 1 {
        red.push(format!("answered {} times", fake.w().answered.len()));
    }
    let w = fake.w();
    let starts = w.started.iter().filter(|(_, s)| s.conversation_id == conversation).count() - starts_before;
    if starts > 1 {
        red.push(format!("{starts} runs started in the agent's conversation"));
    }
    let echoed = w.agent_posts.iter().filter(|(c, _, body)| *c == conversation && body == WORDS).count();
    if echoed > 1 {
        red.push(format!("the words were posted {echoed} times in the agent's chat"));
    }
    let new_posts: Vec<&String> = w.posts[posts_before..].iter().map(|(_, b)| b).collect();
    for (i, body) in new_posts.iter().enumerate() {
        if new_posts[..i].contains(body) {
            red.push(format!("posted twice in the coordinator chat: {body}"));
        }
    }
    if red.is_empty() { Ok(shown) } else { Err(format!("{shown}: {}", red.join("; "))) }
}

#[test]
fn n10_matrix_every_action_in_every_phase_returns_once_and_stays_consistent() {
    let mut reds = vec![];
    let mut table = vec![];
    for phase in PHASES {
        for action in ACTIONS {
            let (tx, rx) = mpsc::channel();
            let worker = std::thread::spawn(move || {
                let _ = tx.send(cell(phase, action));
            });
            let result = match rx.recv_timeout(Duration::from_secs(120)) {
                Ok(result) => {
                    let _ = worker.join();
                    result
                }
                Err(mpsc::RecvTimeoutError::Timeout) => Err("did not return".to_owned()),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let payload = worker.join().err();
                    let why = payload
                        .as_ref()
                        .and_then(|p| p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string())))
                        .unwrap_or_default();
                    Err(format!("panicked: {why}"))
                }
            };
            match result {
                Ok(shown) => table.push(format!("{phase:?} x {action:?}: {shown}")),
                Err(why) => reds.push(format!("{phase:?} x {action:?}: {why}")),
            }
        }
    }
    eprintln!("{}", table.join("\n"));
    assert!(reds.is_empty(), "red cells:\n{}", reds.join("\n"));
}
