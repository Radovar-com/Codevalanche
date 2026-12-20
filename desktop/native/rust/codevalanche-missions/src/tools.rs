//! The coordinator's tools: arguments in, `{ok:true,...}` or
//! `{ok:false,error:"<plain sentence>"}` out. A failure is always a sentence
//! the model can act on; nothing has to be echoed back but an agent's id.

use serde_json::{json, Map, Value};

use crate::engine::{Delivery, Missions};
use crate::model::Agent;
use crate::text;

/// The tool names, in the catalog's order.
pub const NAMES: [&str; 28] = [
    "missions_start_agents",
    "missions_message_agent",
    "missions_list_agents",
    "missions_read_agent",
    "missions_stop_agent",
    "missions_remember",
    "missions_close_agents",
    "missions_reopen_agent",
    "missions_rename_agent",
    "missions_finish",
    "missions_watch",
    "missions_list_models",
    "missions_verify_agent",
    "missions_correct",
    "missions_get_usage",
    // n10 E2: a decision on a card, and waiting for an agent without polling.
    "missions_ask_owner",
    "missions_wait_agent",
    "missions_read_owner",
    "missions_start_verifier",
    // n10-G2b: one file back to before an agent's turn.
    "missions_restore_file",
    // G4: a draft PR asked of the agent itself, and its checks read once.
    "missions_open_pr",
    "missions_pr_status",
    // n10 I3: a routine the owner approves on the Da/Nu card, and the list of them.
    "missions_propose_routine",
    "missions_list_routines",
    "missions_save_result",
    "missions_list_results",
    "missions_read_result",
    // f26: a helper's question answered by the coordinator itself.
    "missions_answer_agent",
];

pub fn is_tool(name: &str) -> bool {
    NAMES.contains(&name)
}

fn preview(answer: Option<&str>) -> Value {
    match answer.map(str::trim).filter(|a| !a.is_empty()) {
        Some(a) if a.chars().count() > 300 => json!(format!("{}…", a.chars().take(300).collect::<String>())),
        Some(a) => json!(a),
        None => Value::Null,
    }
}

pub fn agent_json(agent: &Agent) -> Value {
    json!({
        "id": agent.agent_id,
        "title": agent.title,
        "state": agent.state.as_str(),
        "link": text::link(&agent.conversation_id),
        "mention": text::mention(&agent.title, &agent.conversation_id),
        "conversationId": agent.conversation_id,
        "updatedAt": agent.updated_at_ms,
        "waitingReason": agent.waiting_reason,
        "lastAnswer": preview(agent.last_answer.as_deref()),
    })
}

/// `missions_list_agents`: every agent with its owner-facing group, and the
/// groups in one place, so "what is left for me, what can be closed?" is one
/// call (Maintainer, 13 Nov 2026). Agents whose conversation the owner deleted are
/// counted but not listed: there is nothing left to say about them.
pub fn list_answer(project: &crate::model::Project, agents: &[Agent]) -> Value {
    let mut groups: Map<String, Value> = ["needs_owner", "working", "to_check", "can_close", "closed"]
        .iter()
        .map(|g| (g.to_string(), json!([])))
        .collect();
    let mut rows = vec![];
    let mut deleted = 0;
    for agent in agents {
        let status = crate::views::owner_status_json(project, agent);
        let group = status["group"].as_str().unwrap_or_default().to_owned();
        if group == "deleted" {
            deleted += 1;
            continue;
        }
        if let Some(Value::Array(ids)) = groups.get_mut(&group) {
            ids.push(json!(agent.agent_id));
        }
        let mut row = agent_json(agent);
        if let Some(remote) = project.settings.agent_merges.get(&agent.agent_id).and_then(|m| m.get("remote")) {
            row["remote"] = remote.clone();
        }
        if let (Some(row), Value::Object(extra)) = (row.as_object_mut(), status) {
            row.extend(extra);
        }
        // n10 D2: a verifier says whose.
        if let Some(of) = crate::cross::verifier_of(project, &agent.agent_id) {
            row["verifierOf"] = of["of"].clone();
        }
        if let Some(zone) = project.settings.agent_zones.get(&agent.agent_id) {
            row["zone"] = json!(zone);
        }
        if let Some(repo) = project.settings.agent_repos.get(&agent.agent_id) {
            row["repo"] = json!(repo);
        }
        rows.push(row);
    }
    let mut answer = json!({"ok": true, "agents": rows, "groups": groups, "deletedByOwner": deleted});
    if let Some(delivery) = delivery_by_repo(project, agents) {
        answer["delivery"] = json!(delivery);
    }
    answer
}

/// n10-G1b.4: where each repository's delivery stands, when the agents
/// deliver into more than one ("delivered in A; waiting in B"). Each
/// repository goes on its own: one that waits or failed takes nothing back
/// from another.
fn delivery_by_repo(project: &crate::model::Project, agents: &[Agent]) -> Option<String> {
    let mut entries: Vec<(String, String)> = vec![];
    for agent in agents {
        let (Some(repo), Some(state)) = (
            project.settings.agent_repos.get(&agent.agent_id),
            project.settings.agent_merges.get(&agent.agent_id).and_then(|merge| merge["state"].as_str()),
        ) else {
            continue;
        };
        let entry = (state.to_owned(), repo.clone());
        if !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    let repos: std::collections::BTreeSet<&String> = entries.iter().map(|(_, repo)| repo).collect();
    (repos.len() > 1).then(|| {
        let said: Vec<String> = entries.iter().map(|(state, repo)| format!("{state} in {repo}")).collect();
        format!("Delivery per repository: {}. Each repository goes on its own; one that waits or failed takes nothing back from another.", said.join("; "))
    })
}

fn worktree_source(missions: &Missions, agent: &Agent, row: &mut Value) {
    if let Some(source) = agent.worktree_path.as_deref().and_then(|path| missions.ports.worktree_source(path)) {
        row["worktreeSource"] = source;
    }
}

/// n10 E1 (E1.4): a working agent's step in flight and how long it has
/// been running (`lastStep`, `stepRunningMs`), read by the app from the run,
/// never by a model turn. Both `null` between steps or when not working.
fn step_fields(missions: &Missions, agent: &Agent, row: &mut Value) {
    use crate::model::AgentState;
    let live = matches!(agent.state, AgentState::Working | AgentState::Waiting | AgentState::Starting);
    let step = agent.run_id.as_deref().filter(|_| live).and_then(|run| missions.ports.step_now(run));
    row["lastStep"] = json!(step.as_ref().and_then(|s| s.label.clone()));
    row["stepRunningMs"] = json!(step.map(|s| s.running_ms));
}

impl Missions {
    /// n10 E1 (E1.4): the agent cards of the Overview carry `lastStep` and
    /// `stepRunningMs`, read from each run without a model turn.
    pub fn mark_steps(&self, agents: &[Agent], view: &mut Value) {
        let Some(tasks) = view["tasks"].as_array_mut() else { return };
        for task in tasks {
            if let Some(agent) = agents.iter().find(|a| task["assignmentId"] == a.agent_id.as_str()) {
                worktree_source(self, agent, task);
                step_fields(self, agent, task);
            }
        }
    }
}
/// n10 D1 (D1.6): the most characters of an answer one read gives.
pub const ANSWER_PAGE: usize = 16_000;

fn failure(message: impl Into<String>) -> Value {
    json!({"ok": false, "error": message.into()})
}

/// A failure the Coordinator can tell apart by its `code` (n10-G1b, G2b).
fn coded(error: crate::MissionsError) -> Value {
    json!({"ok": false, "error": error.message, "code": error.code})
}

fn string<'a>(arguments: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    arguments.get(key).and_then(Value::as_str)
}

/// `attach_owner_message: true` → the owner's latest words, marked; `false`
/// or absent → none; anything else is refused.
fn attached_owner_words(missions: &Missions, workspace_id: &str, arguments: &Map<String, Value>) -> Result<Option<String>, String> {
    match arguments.get("attach_owner_message") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => Ok(None),
        Some(Value::Bool(true)) => missions.owner_words(workspace_id).map(Some).map_err(|e| e.message),
        Some(_) => Err("attach_owner_message must be true or false.".into()),
    }
}

/// The owner's words reach the agent as context for the Coordinator's brief,
/// never as a second task: on 24 Nov 2026 (drum 10) a Haiku agent briefed
/// "Reply exactly PARALEL_B" read the attached request "start two agents" as
/// its own, started two subagents and reported like the Coordinator.
pub(crate) const OWNER_WORDS_ARE_CONTEXT: &str = "For context only: below is the owner's message to the Coordinator. \
What you are asked to do is the text above. The Coordinator handles the rest of the owner's message, so do not start agents \
for it or do its other parts.";

fn with_owner_words(text: impl Into<String>, owner: Option<&str>) -> String {
    let mut text = text.into();
    if let Some(owner) = owner {
        text.push_str("\n\n");
        text.push_str(OWNER_WORDS_ARE_CONTEXT);
        text.push_str("\n\n");
        text.push_str(owner);
    }
    text
}

/// One call of a missions tool by the coordinator's run in `workspace_id`.
/// `call_id` is the provider's call id (start is idempotent per call).
pub fn call(missions: &Missions, workspace_id: &str, call_id: &str, tool: &str, arguments: &Map<String, Value>) -> Value {
    call_in_run(missions, workspace_id, None, call_id, tool, arguments)
}

/// The tools that only read: they never get a once-only key (K8.11).
pub const READ_ONLY_TOOLS: [&str; 9] = [
    "missions_list_models",
    "missions_list_agents",
    "missions_read_agent",
    "missions_get_usage",
    "missions_wait_agent",
    "missions_read_owner",
    "missions_list_routines",
    "missions_list_results",
    "missions_read_result",
];

/// The tools that write a verdict about work as it is now: they always run
/// again, never come back from a saved result (K8.11, RV1 A3-R1): a
/// `passed` saved by an earlier run must not hide a check that went stale.
pub const NEVER_REPLAYED_TOOLS: [&str; 2] = ["missions_verify_agent", "missions_pr_status"];

/// `call` from the coordinator turn `run_id` (agents it starts remember it).
/// n10 A3 (K8.11): a turn a wake group started is looked up by its run (the
/// runtime's trusted context, never anything the model wrote), and its
/// state-changing calls go through [`call_in_batch`].
pub fn call_in_run(
    missions: &Missions,
    workspace_id: &str,
    run_id: Option<&str>,
    call_id: &str,
    tool: &str,
    arguments: &Map<String, Value>,
) -> Value {
    if let Some(run) = run_id {
        if let Ok(Some(batch)) = missions.wake_batch_of_run(workspace_id, run) {
            return call_in_batch(missions, workspace_id, &batch.id, run, call_id, tool, arguments);
        }
    }
    if let Err(error) = crate::cross::check_verifier_route(tool, arguments) {
        return coded(error);
    }
    start_outcome::receipt(tool, dispatch(missions, workspace_id, run_id, call_id, tool, arguments))
}

/// K8.11: a state-changing call of a turn of wake group `batch_id`. When
/// another run of the same family (the same batch, or a later batch that
/// re-sends the events of a failed one) already made the same call (same
/// tool, same arguments), its saved result comes back with `replayed: true`
/// and nothing is done again. Within one run a confirmed call can be
/// repeated deliberately, but an unfinished launch must be reconciled.
/// Verdict tools ([`NEVER_REPLAYED_TOOLS`]) always run. Keys are kept 7 days.
pub fn call_in_batch(
    missions: &Missions,
    workspace_id: &str,
    batch_id: &str,
    run_id: &str,
    call_id: &str,
    tool: &str,
    arguments: &Map<String, Value>,
) -> Value {
    if let Err(error) = crate::cross::check_verifier_route(tool, arguments) {
        return coded(error);
    }
    if READ_ONLY_TOOLS.contains(&tool) || NEVER_REPLAYED_TOOLS.contains(&tool) {
        return dispatch(missions, workspace_id, Some(run_id), call_id, tool, arguments);
    }
    // The families: the batches these events were in before (a batch that
    // re-sends a failed batch's events inherits them, RV1 F2: all of them).
    let batch = match missions.store.wake_batch(batch_id) {
        Ok(batch) => batch,
        Err(error) => return failure(error.message),
    };
    let families = batch.as_ref().map(|b| b.families()).unwrap_or_else(|| vec![batch_id.to_owned()]);
    let args = Value::Object(arguments.clone());
    let keys: Vec<String> = families.iter().map(|family| crate::wake_batches::tool_call_key(family, tool, &args)).collect();
    // RV2 N2: the key is claimed BEFORE the call runs; a crash in between
    // leaves a claim with no result, never a call that runs twice.
    let (key, earlier) = match missions.store.claim_tool_call(workspace_id, batch_id, run_id, tool, &keys) {
        Ok(crate::wake_batches::ToolClaim::Mine) => (keys[0].clone(), Vec::new()),
        Ok(crate::wake_batches::ToolClaim::TakeOver { key, agents }) => (key, agents),
        Ok(crate::wake_batches::ToolClaim::Done(mut saved)) => {
            saved["replayed"] = json!(true);
            saved["note"] = json!(text::TOOL_ALREADY_DONE);
            return start_outcome::replay(missions, workspace_id, tool, saved);
        }
        Ok(crate::wake_batches::ToolClaim::Unknown) => return json!({"ok": false, "replayed": true, "error": text::TOOL_OUTCOME_UNKNOWN}),
        Err(error) => return failure(error.message),
    };
    // RV2b K6c: a takeover writes its outcome to the record it took over.
    let key = &key;
    let mut started = Vec::new();
    let known = if tool == "missions_start_agents" {
        let inherited = batch.as_ref().is_some_and(|b| b.inherited());
        match before_start(missions, workspace_id, &families, inherited, key, arguments, &mut started) {
            Ok(ids) => Some(ids),
            Err(answer) => {
                // Nothing was dispatched. Drop only this new reservation.
                let _ = missions.store.finish_tool_call(key, run_id, None);
                return answer;
            }
        }
    } else {
        None
    };
    // RV2b K6c: the agents of the record taken over are never started again.
    for row in &earlier {
        if let Some(title) = row["title"].as_str().map(normal_title) {
            if !started.iter().any(|(t, _)| *t == title) {
                started.push((title, row.clone()));
            }
        }
    }
    let (answer, skipped) = if started.is_empty() {
        (dispatch(missions, workspace_id, Some(run_id), call_id, tool, arguments), Vec::new())
    } else {
        start_outcome::start_new_agents_only(missions, workspace_id, run_id, call_id, arguments, &started)
    };
    let mut answer = answer;
    if !skipped.is_empty() {
        answer["note"] = json!(text::agents_already_started(&skipped));
    }
    // RV2b K6b: a start that failed after it made some agents did not do
    // nothing: those agents are in its answer and in the saved result, so
    // the family knows them and a later attempt never starts them again.
    if answer["ok"] != true {
        if let Some(known) = &known {
            let made: Vec<Value> = missions.store.agents(workspace_id).unwrap_or_default().iter().filter(|a| !known.contains(&a.agent_id)).map(agent_json).collect();
            if !made.is_empty() {
                answer["agentsStarted"] = json!(made);
                // RV2b K6c: the agents an earlier halfway attempt started
                // stay in the record, or a later attempt starts them again.
                let mut agents = earlier;
                for row in made {
                    if !agents.iter().any(|a| a["id"] == row["id"]) {
                        agents.push(row);
                    }
                }
                let saved = json!({"ok": false, "partial": true, "error": answer["error"].clone(), "agents": agents});
                let _ = missions.store.finish_tool_call(key, run_id, Some(&saved));
                return answer;
            }
        }
    }
    // A failed call did nothing: its claim is dropped so it may run again. A
    // result that cannot be written leaves the claim: a later attempt is told
    // the outcome is unknown, never runs it twice.
    // A completed dispatch can include a failed agent. Keep that receipt
    // even when its coordinator-facing result is an error.
    let recorded = answer["ok"] == true;
    let answer = start_outcome::receipt(tool, answer);
    let _ = missions.store.finish_tool_call(key, run_id, recorded.then_some(&answer));
    answer
}

/// RV2 K6: what an earlier attempt's once-only call did, as lines for the
/// head of the wake that re-sends its updates.
pub(crate) fn done_lines(tool: &str, result: &Value) -> Vec<String> {
    if result.is_null() {
        return vec![format!("{tool}: started, cut off before it finished (its outcome is not known)")];
    }
    match tool {
        "missions_start_agents" => result["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .map(start_outcome::history_line)
            .collect(),
        "missions_message_agent" => vec![format!("missions_message_agent: messaged agent \"{}\"", result["agent"]["title"].as_str().unwrap_or_default())],
        "missions_answer_agent" => vec![format!("missions_answer_agent: answered agent \"{}\"", result["agent"]["title"].as_str().unwrap_or_default())],
        _ => vec![format!("{tool}: done")],
    }
}

/// Recover the family's launches and keep the pre-dispatch ids for partial
/// failures (K6b). An empty claim alone is never evidence of admission.
fn before_start(
    missions: &Missions,
    workspace_id: &str,
    families: &[String],
    inherited: bool,
    key: &str,
    arguments: &Map<String, Value>,
    started: &mut Vec<(String, Value)>,
) -> Result<std::collections::HashSet<String>, Value> {
    let fail = |e: crate::MissionsError| failure(e.message);
    let mut unfinished = missions.store.unfinished_start_ids(workspace_id, families, key).map_err(fail)?;
    let agents = missions.store.agents(workspace_id).map_err(fail)?;
    if inherited || !unfinished.is_empty() || agents.iter().any(|a| a.state == crate::AgentState::Failed) {
        let mut calls = missions.store.family_tool_calls(workspace_id, families).map_err(fail)?;
        for (name, answer) in &mut calls {
            if name != "missions_start_agents" { continue; }
            start_outcome::resolve_pending(answer, &agents);
            // An inherited batch keeps all launches. Otherwise retain all
            // siblings of a failed group, even the ones that succeeded.
            let keep = inherited || start_outcome::has_failure(answer);
            for row in answer["agents"].as_array().into_iter().flatten() {
                let Some(title) = row["title"].as_str() else { continue };
                if let Some(id) = row["id"].as_str() {
                    unfinished.remove(id);
                }
                if keep {
                    started.push((normal_title(title), row.clone()));
                }
            }
        }
    }
    for agent in agents.iter().filter(|a| unfinished.contains(&a.agent_id)) {
        // Use the existing K6 identity, never compare instruction text.
        let title = normal_title(&agent.title);
        let mut requested = arguments.get("agents").and_then(Value::as_array).into_iter().flatten();
        if requested.any(|a| a["title"].as_str().map(normal_title).as_ref() == Some(&title)) {
            if !inherited || agent.run_id.is_none() {
                return Err(json!({"ok": false, "replayed": true, "error": text::TOOL_OUTCOME_UNKNOWN}));
            }
            started.push((title, agent_json(agent)));
        }
    }
    Ok(agents.into_iter().map(|a| a.agent_id).collect())
}

fn normal_title(title: &str) -> String {
    title.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

mod start;

fn agent_brief(item: &Value) -> Result<(&str, &str), Value> {
    match (item["title"].as_str(), item["instructions"].as_str()) {
        (Some(title), Some(instructions)) => Ok((title, instructions)),
        _ => Err(failure("Each agent needs a title and instructions (text).")),
    }
}

#[path = "start_outcome.rs"]
mod start_outcome;
pub(crate) use start_outcome::family_history;

/// 1.1.69.4 P1 (6): what a call makes (an agent, a verifier) is keyed by
/// its run and its call id. The call id a CLI gives is unique only within its
/// run: Claude Code numbers its MCP requests from 0 in every process, so a
/// later turn that reuses a number must not get an earlier turn's agent.
fn made_by(run_id: Option<&str>, call_id: &str) -> String {
    match run_id {
        Some(run) => format!("{run}\0{call_id}"),
        None => call_id.to_owned(),
    }
}

fn dispatch(
    missions: &Missions,
    workspace_id: &str,
    run_id: Option<&str>,
    call_id: &str,
    tool: &str,
    arguments: &Map<String, Value>,
) -> Value {
    let outcome = match tool {
        "missions_save_result" => {
            let (Some(title), Some(content)) = (string(arguments, "title"), string(arguments, "content")) else {
                return failure("Give a title and the result text to save.");
            };
            missions.save_result(workspace_id, run_id, call_id, title, content)
        }
        "missions_list_results" => match arguments.get("after") {
            None => missions.list_results(workspace_id, None),
            Some(Value::String(cursor)) => missions.list_results(workspace_id, Some(cursor)),
            Some(_) => return failure("Give after as the nextCursor from the previous result list."),
        },
        "missions_read_result" => {
            let Some(id) = string(arguments, "id") else {
                return failure("Give a result ID from the library list.");
            };
            missions.read_result(workspace_id, id)
        }
        "missions_answer_agent" => {
            let (Some(agent), Some(answers)) = (string(arguments, "agent"), arguments.get("answers").and_then(Value::as_object)) else {
                return failure("Give agent (its id) and answers: for each question id in its waitingFor, {options: [option ids]} and/or {text: \"...\"}.");
            };
            match missions.answer_agent(workspace_id, agent, answers) {
                Ok(Ok(agent)) => Ok(crate::answers::answered(&agent)),
                Ok(Err(reason)) => return failure(reason),
                Err(error) => Err(error),
            }
        }
        "missions_propose_routine" => {
            let (Some(title),Some(prompt),Some(schedule))=(string(arguments,"title"),string(arguments,"prompt"),arguments.get("schedule")) else {
                return failure("Give title, the exact prompt, and schedule (hourly, daily, weekdays or weekly).");
            };
            missions.propose_routine(workspace_id,run_id,title,prompt,schedule)
                .map(|proposal|json!({"ok":true,"proposal":proposal}))
        }
        "missions_list_routines" => missions.list_routines(workspace_id)
            .map(|routines|json!({"ok":true,"routines":routines})),
        "missions_start_agents" => return start::run(missions, workspace_id, run_id, call_id, arguments),
        // n10 I2.1: read only; the budget is set by the owner, never here.
        "missions_get_usage" => missions.get_usage(workspace_id),
        "missions_list_models" => {
            let cursor = match arguments.get("cursor") {
                None | Some(Value::Null) => None,
                Some(Value::String(cursor)) => Some(cursor.as_str()),
                Some(_) => return failure("cursor must be text."),
            };
            missions.models(workspace_id).and_then(|models| crate::models::page(&models, cursor))
        }
        "missions_message_agent" => {
            let (Some(agent), Some(message)) = (string(arguments, "agent"), string(arguments, "message")) else {
                return failure("Give agent (its id) and message.");
            };
            let owner = match attached_owner_words(missions, workspace_id, arguments) {
                Ok(owner) => owner,
                Err(message) => return failure(message),
            };
            let message = with_owner_words(message, owner.as_deref());
            // Plan in chat 5.5: a correction may bring the agent a new list of
            // steps; the agent reads it with the message, and its window shows it.
            let new_steps = match crate::steps::parse_steps(arguments.get("steps")) {
                Ok(steps) => steps,
                Err(message) => return failure(message),
            };
            let message = if new_steps.is_empty() { message } else { format!("{message}

New {}", crate::steps::steps_for_task(&new_steps)) };
            let message = message.as_str();
            // SOL-24n: with no mode, words for an agent that is working go into its
            // running turn, as typing into its CLI while it works does (the
            // Coordinator often leaves the mode out; 1.1.74.15 drum-12 queued a
            // correction for the next turn that way). `queue` still waits.
            let correction = match string(arguments, "mode") {
                None => missions.resolve(workspace_id, agent).is_ok_and(|a| a.state == crate::model::AgentState::Working),
                Some("queue") => false,
                Some("correction") => true,
                Some(_) => return failure("mode must be \"queue\" or \"correction\"."),
            };
            // Runaway circuit breaker (1.1.81.1): refuse automated retries once
            // an unverified agent hits >=3 consecutive failures or >=1.5M
            // measured tokens without owner intervention.
            if let (Ok(project), Ok(resolved)) = (missions.project_of(workspace_id), missions.resolve(workspace_id, agent)) {
                if resolved.state != crate::model::AgentState::Working {
                    let (breaker, turns) = missions.breaker_with_history(&project, &resolved).unwrap_or_default();
                    if let Some(breaker) = breaker {
                        return json!({
                            "ok": false,
                            "code": "agent_circuit_breaker_tripped",
                            "agent": agent_json(&resolved),
                            "circuitBreaker": breaker,
                            "error": "Circuit breaker tripped for this agent. Stop retrying automatically, summarize the exact blocker in <=10 lines, and ask the owner before continuing.",
                        });
                    }
                    // A plain replay from an automatic wake, never an explicit
                    // mode, an owner attachment or an updated plan.
                    let plain = owner.is_none() && new_steps.is_empty() && arguments.keys().all(|key|
                        matches!(key.as_str(), "agent" | "message" | "attach_owner_message" | "steps"));
                    if let Some(run) = run_id.filter(|_| plain) {
                        if let Some(answer) = repetition::blocked_replay(missions, &project, &resolved, run, message, &turns) {
                            return answer;
                        }
                    }
                }
            }
            let identity = format!("{}\0{call_id}", run_id.unwrap_or("direct-tool"));
            missions.message_agent_identified(workspace_id, agent, message, correction, Some(&identity)).map(|(agent, delivery)| {
                if !new_steps.is_empty() && !matches!(delivery, Delivery::Failed(_)) {
                    let _ = missions.replace_agent_steps(workspace_id, &agent.agent_id, &new_steps);
                }
                // n10 F1.3 / F1.4: exactly one of three deliveries; "now" only
                // when the CLI confirmed it in the running turn. The note
                // says the rest in words.
                let (delivered, note) = match delivery {
                    Delivery::Steered => ("delivered_now", "it reached its running turn"),
                    Delivery::Queued => ("queued_next_turn", "it comes at the start of its next turn"),
                    Delivery::Started => ("queued_next_turn", "it starts a new turn with it"),
                    Delivery::Unconfirmed => ("queued_next_turn", "its delivery into the running turn is not confirmed; it comes at the latest with its next turn; do not resend it while its receipt is checked"),
                    Delivery::Handled => ("queued_next_turn", "this message was already handled: it went with a later turn"),
                    Delivery::HeldUnreadable => ("queued_next_turn", "it waits: this project's saved settings cannot be read, so no turn starts until the owner resets them in Project settings"),
                    Delivery::Failed(reason) => {
                        return json!({"ok": false, "agent": agent_json(&agent), "delivery": "failed", "reason": reason,
                            "error": format!("Not delivered: {reason}.")});
                    }
                };
                json!({"ok": delivery != Delivery::Unconfirmed, "agent": agent_json(&agent), "delivery": delivered, "note": note,
                    "unconfirmed": delivery == Delivery::Unconfirmed})
            })
        }
        "missions_list_agents" => missions.project_of(workspace_id).and_then(|project| {
            let agents = missions.list_agents(workspace_id)?;
            let records = missions.store.usage(workspace_id)?;
            let usage = crate::context_use::by_run(&records);
            let mut answer = list_answer(&project, &agents);
            // n10 A1 (K2): each row carries the four values, from the one projection.
            if let Some(rows) = answer["agents"].as_array_mut() {
                for row in rows.iter_mut() {
                    if let Some(agent) = agents.iter().find(|a| row["id"] == a.agent_id.as_str()) {
                        row["dimensions"] = json!(missions.dimensions_of(agent)?);
                        // n10 I1: what a queued agent waits for.
                        let after = missions.after_json(workspace_id, &agent.agent_id)?;
                        if !after.is_empty() {
                            row["after"] = json!(after);
                        }
                        if agent.state == crate::AgentState::Queued {
                            if let Some(reason) = agent.waiting_reason.as_deref().filter(|r| crate::dependencies::is_queue_reason(r)) {
                                row["queueReason"] = json!(reason);
                            }
                        }
                        worktree_source(missions, agent, row);
                        step_fields(missions, agent, row);
                        // Round 3 (H5): the context reading the screen shows.
                        let turns = missions.store.agent_turns(workspace_id, &agent.agent_id)?;
                        row["context"] = missions.context_from_turns(agent, &turns);
                        if let Some(breaker) = missions.breaker_from(&project, agent, &turns, &usage) {
                            row["circuitBreaker"] = breaker;
                        }
                    }
                }
                // n10 H3.4: a turn without Undo says so.
                missions.mark_turn_snapshots(&project, &agents, rows);
            }
            let owner_tasks = missions.owner_project_tasks(&project, &agents);
            if !owner_tasks.is_empty() {
                answer["ownerTasks"] = json!(owner_tasks);
            }
            answer["coordinatorContext"] = missions.coordinator_context_from(&project, &records);
            Ok(answer)
        }),
        "missions_read_agent" => {
            let Some(agent) = string(arguments, "agent") else {
                return failure("Give agent (its id).");
            };
            let limit = match arguments.get("count") {
                None | Some(Value::Null) => None,
                Some(value) => match value.as_u64() {
                    Some(n) if (1..=crate::engine::READ_MAX as u64).contains(&n) => Some(n as usize),
                    _ => return failure(format!("count must be a whole number from 1 to {}.", crate::engine::READ_MAX)),
                },
            };
            let turn = match arguments.get("turn") {
                None | Some(Value::Null) => None,
                Some(value) => match value.as_u64() {
                    Some(n) if n >= 1 => Some(n),
                    _ => return failure("turn must be a whole number from 1."),
                },
            };
            // n10 D1 (D1.6): a long answer comes in parts of ANSWER_PAGE characters.
            let offset = match arguments.get("offset") {
                None | Some(Value::Null) => 0,
                Some(value) => match value.as_u64() {
                    Some(n) => n as usize,
                    None => return failure("offset must be a whole number from 0 (the nextOffset of the previous read)."),
                },
            };
            missions
                .read_agent(workspace_id, agent, limit)
                .and_then(|(agent, rows, request)| {
                    let mut read = json!({"ok": true, "agent": agent_json(&agent)});
                    if let Some(request) = request {
                        read["waitingFor"] = request;
                    }
                    step_fields(missions, &agent, &mut read);
                    // n10 A1 (K1.6, K1.8): the asked turn's whole answer from the
                    // ledger (by default the last ended turn), who started it and when it ended.
                    let turns = missions.store.agent_turns(workspace_id, &agent.agent_id)?;
                    let chosen = match turn {
                        Some(n) => match turns.iter().find(|t| t.turn_no == n) {
                            Some(t) => Some(t),
                            None => return Ok(failure(format!("This agent has no turn {n}."))),
                        },
                        None => turns.iter().rev().find(|t| t.ended_at_ms.is_some()),
                    };
                    if let Some(t) = chosen {
                        read["turn"] = json!(t.turn_no);
                        read["runId"] = json!(t.run_id);
                        read["turnOrigin"] = json!(t.origin.as_str());
                        read["turnEndedAt"] = json!(t.ended_at_ms);
                        let whole = t.answer.as_deref().unwrap_or_default();
                        let total = whole.chars().count();
                        let part: String = whole.chars().skip(offset).take(ANSWER_PAGE).collect();
                        read["answer"] = if t.answer.is_none() { Value::Null } else { json!(part) };
                        if offset + ANSWER_PAGE < total {
                            read["nextOffset"] = json!(offset + ANSWER_PAGE);
                            read["answerChars"] = json!(total);
                        }
                        read["turnEnd"] = json!(t.end.map(|e| e.as_str()));
                    }
                    read["messages"] = repetition::messages(&rows, read["answer"].as_str());
                    read["dimensions"] = json!(missions.dimensions_of(&agent)?);
                    // Round 3 (H5): its context reading, and the tokens of its newest turns.
                    read["context"] = missions.context_from_turns(&agent, &turns);
                    let records = missions.store.usage(workspace_id)?;
                    let usage = crate::context_use::by_run(&records);
                    let (turn_tokens, omitted) = Missions::turn_tokens_from(&turns, &usage);
                    read["turnTokens"] = json!(turn_tokens);
                    if omitted > 0 {
                        read["turnTokensOmitted"] = json!(omitted);
                    }
                    if let Ok(project) = missions.project_of(workspace_id) {
                        if let Some(breaker) = missions.breaker_from(&project, &agent, &turns, &usage) {
                            read["circuitBreaker"] = breaker;
                        }
                    }
                    Ok(read)
                })
                .or_else(|error| match missions.read_owner_project_task(workspace_id, agent, limit) {
                    Ok(Some((task, rows))) => Ok(json!({
                        "ok": true,
                        "readOnly": true,
                        "startedBy": "owner",
                        "ownerTask": task,
                        "messages": rows.iter().map(|row| json!({
                            "role": row.role, "at": row.at, "text": row.text,
                        })).collect::<Vec<_>>(),
                    })),
                    _ => Err(error),
                })
        }
        "missions_stop_agent" => {
            let Some(agent) = string(arguments, "agent") else {
                return failure("Give agent (its id).");
            };
            missions
                .stop_agent(workspace_id, agent, false)
                .map(|agent| json!({"ok": true, "agent": agent_json(&agent)}))
        }
        // n10 F3: the owner's own messages with their ids, for sourceMessageId.
        "missions_read_owner" => {
            let limit = match arguments.get("count") {
                None | Some(Value::Null) => None,
                Some(value) => match value.as_u64() {
                    Some(n) if (1..=crate::engine::READ_MAX as u64).contains(&n) => Some(n as usize),
                    _ => return failure(format!("count must be a whole number from 1 to {}.", crate::engine::READ_MAX)),
                },
            };
            missions.read_owner(workspace_id, limit)
        }
        "missions_remember" => {
            // F3.3 names it `text`; `note` stays for the calls written before.
            let Some(text) = string(arguments, "text").or_else(|| string(arguments, "note")) else {
                return failure("Give text (the note).");
            };
            // n10 I4: a lesson goes to lessons.md with this call's own source
            // (the coordinator run and tool call); what the model sends as a
            // source or file is not used.
            if string(arguments, "kind").map(str::trim) == Some("lesson") {
                missions
                    .remember_lesson(workspace_id, text, run_id, call_id)
                    .map(|path| json!({"ok": true, "file": path, "kind": "lesson"}))
            } else {
                missions.remember(workspace_id, crate::remember::Remember {
                    text,
                    file: string(arguments, "file"),
                    kind: string(arguments, "kind"),
                    source_message_id: string(arguments, "sourceMessageId"),
                    quote: string(arguments, "quote"),
                    replaces: string(arguments, "replaces"),
                })
            }
        }
        "missions_close_agents" => {
            let references: Vec<String> = match arguments.get("agents") {
                Some(Value::Array(items)) => {
                    let mut out = vec![];
                    for item in items {
                        let Some(reference) = item.as_str() else {
                            return failure("agents must be a list of agent ids.");
                        };
                        out.push(reference.to_owned());
                    }
                    out
                }
                Some(Value::String(one)) => vec![one.clone()],
                _ => return failure("Give agents: a list of agent ids to close."),
            };
            let stop_running = match arguments.get("stop_running") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(value)) => *value,
                Some(_) => return failure("stop_running must be true or false."),
            };
            missions.close_agents(workspace_id, &references, stop_running).map(|(closed, skipped)| {
                json!({
                    "ok": true,
                    "closed": closed.iter().map(agent_json).collect::<Vec<_>>(),
                    "notClosed": skipped.iter().map(|(agent, reason)| json!({"agent": agent, "reason": reason})).collect::<Vec<_>>(),
                })
            })
        }
        "missions_reopen_agent" => {
            let Some(agent) = string(arguments, "agent") else {
                return failure("Give agent (its id).");
            };
            let note = string(arguments, "note");
            if note.is_some_and(|n| n.chars().count() > crate::engine::MESSAGE_MAX) {
                return failure(format!("The note must have at most {} characters.", crate::engine::MESSAGE_MAX));
            }
            missions.reopen_agent(workspace_id, agent, note, Some(&format!("{}\0{call_id}", run_id.unwrap_or("direct-tool")))).map(|(agent, delivery)| match delivery {
                Delivery::Failed(reason) => json!({"ok": false, "agent": agent_json(&agent), "delivery": "failed", "reason": reason, "error": format!("Not reopened: {reason}.")}),
                _ => json!({"ok": true, "agent": agent_json(&agent)}) })
        }
        // n10-G2b.6, G2b.7: one file back to what it was before an agent's turn.
        "missions_restore_file" => {
            let (Some(agent), Some(turn), Some(path)) =
                (string(arguments, "agent"), arguments.get("turn").and_then(Value::as_u64), string(arguments, "path"))
            else {
                return failure("Give agent (its id), turn (its number) and path (one file relative to the project folder).");
            };
            return missions.restore_file(workspace_id, agent, turn, path).unwrap_or_else(|error| coded(error));
        }
        "missions_open_pr" => {
            let (Some(agent), Some(title), Some(body)) = (string(arguments, "agent"), string(arguments, "title"), string(arguments, "body")) else {
                return failure("Give agent, title and body for the native agent's draft PR request.");
            };
            missions.request_pr(workspace_id, agent, title, body)
        }
        "missions_pr_status" => {
            let Some(agent) = string(arguments, "agent") else { return failure("Give agent."); };
            missions.read_pr_status(workspace_id, agent)
        }
        "missions_verify_agent" => {
            let (Some(agent), Some(outcome)) = (string(arguments, "agent"), string(arguments, "outcome")) else {
                return failure("Give agent (its id) and outcome (passed, failed or unable).");
            };
            let tests = arguments.get("tests").and_then(Value::as_u64);
            // n10 D1 (K6.1): covers and check; a refusal carries its code.
            let check = arguments.get("check").filter(|c| !c.is_null());
            return match missions.verify_agent_with(workspace_id, agent, None, outcome, string(arguments, "note"), tests, string(arguments, "covers"), check) {
                Ok((agent, check)) => {
                    let mut answer = json!({"ok": true, "agent": agent_json(&agent), "check": check});
                    // Round 3: the lesson of a failed check is the Coordinator's to write.
                    if outcome == "failed" {
                        answer["lesson"] = json!(crate::lessons::LESSON_AFTER_FAILED_CHECK);
                    }
                    answer
                }
                Err(error) => json!({"ok": false, "error": error.message, "code": error.code}),
            };
        }
        "missions_start_verifier" => missions.request_verifier(workspace_id, &made_by(run_id, call_id), run_id, arguments),
        "missions_correct" => {
            let (Some(wrong), Some(correction)) = (string(arguments, "wrong"), string(arguments, "correction")) else {
                return failure("Give wrong (the exact words from your earlier message) and correction.");
            };
            missions.correct(workspace_id, wrong, correction).map(|entry| json!({"ok": true, "correction": entry}))
        }
        "missions_rename_agent" => {
            let (Some(agent), Some(title)) = (string(arguments, "agent"), string(arguments, "title")) else {
                return failure("Give agent (its id) and title.");
            };
            missions
                .rename_agent(workspace_id, agent, title)
                .map(|agent| json!({"ok": true, "agent": agent_json(&agent)}))
        }
        "missions_finish" => missions.finish_mission(workspace_id).map(|(_, closed)| {
            json!({
                "ok": true,
                "requestComplete": true,
                "finished": false,
                "closed": closed.iter().map(agent_json).collect::<Vec<_>>(),
                "note": "The current request is complete. Tell the owner briefly what was done. The project, coordinator and agents stay available for the next message.",
            })
        }),
        "missions_watch" => {
            let only_own = match arguments.get("only_own") {
                None | Some(Value::Null) => None,
                Some(Value::Bool(value)) => Some(*value),
                Some(_) => return failure("only_own must be true or false."),
            };
            let links = |key: &str| -> Result<Vec<String>, String> {
                match arguments.get(key) {
                    None | Some(Value::Null) => Ok(vec![]),
                    Some(Value::String(one)) => Ok(vec![one.clone()]),
                    Some(Value::Array(items)) => items
                        .iter()
                        .map(|item| item.as_str().map(str::to_owned).ok_or_else(|| format!("{key} must be a list of conversation links.")))
                        .collect(),
                    Some(_) => Err(format!("{key} must be a list of conversation links.")),
                }
            };
            let (watch, unwatch) = match (links("watch"), links("unwatch")) {
                (Ok(watch), Ok(unwatch)) => (watch, unwatch),
                (Err(message), _) | (_, Err(message)) => return failure(message),
            };
            missions.set_watch(workspace_id, only_own, &watch, &unwatch).map(|project| {
                json!({
                    "ok": true,
                    "onlyOwn": project.settings.watch_only_own,
                    "watching": project.settings.watched_conversations.iter().map(|c| text::link(c)).collect::<Vec<_>>(),
                })
            })
        }
        // n10 E2 (E2.1-E2.6): a question on a card in DECISIONS. It blocks
        // nothing and never expires; the answer comes as its own event.
        "missions_ask_owner" => {
            let Some(question) = string(arguments, "question") else {
                return failure("Give question: what the owner should decide, in one or two sentences.");
            };
            let Some(items) = arguments.get("options").and_then(Value::as_array) else {
                return failure("Give options: 2 to 4 items, each {label, consequence}.");
            };
            let mut options = Vec::with_capacity(items.len());
            for item in items {
                let (Some(label), Some(consequence)) = (item["label"].as_str(), item["consequence"].as_str()) else {
                    return failure("Each option needs a label and a consequence (text).");
                };
                options.push(crate::questions::QuestionOption { label: label.to_owned(), consequence: consequence.to_owned() });
            }
            let Some(recommended) = arguments.get("recommended").and_then(Value::as_u64) else {
                return failure("Give recommended: the number of the option you recommend, from 0.");
            };
            missions.ask_owner(workspace_id, run_id, question, &options, recommended as usize).map(|(card, created)| {
                json!({
                    "ok": true,
                    "requestId": card.request_id,
                    "state": card.state.as_str(),
                    "alreadyAsked": !created,
                    "note": "The card is in the owner's DECISIONS. It blocks nothing and does not expire; when the owner answers, you get the answer in a new turn. Do not ask the same thing again in the chat.",
                })
            })
        }
        // n10 E2 (E2.7): waits for an agent's next ended turn, at most 120 s.
        "missions_wait_agent" => {
            let Some(agent) = string(arguments, "agent") else {
                return failure("Give agent (its id).");
            };
            let after_turn = match arguments.get("afterTurn") {
                None | Some(Value::Null) => 0,
                Some(value) => match value.as_u64() {
                    Some(n) => n,
                    None => return failure("afterTurn must be a whole number from 0."),
                },
            };
            let Some(timeout) = arguments.get("timeoutSeconds").and_then(Value::as_u64) else {
                return failure(format!("Give timeoutSeconds: a whole number from 1 to {}.", crate::questions::WAIT_MAX_SECONDS));
            };
            missions.wait_agent(workspace_id, agent, after_turn, timeout)
        }
        _ => return failure("Unknown missions tool."),
    };
    outcome.unwrap_or_else(coded)
}

/// The answer as MCP content (Claude, Gemini).
pub fn mcp(answer: &Value) -> Value {
    json!({"content": [{"type": "text", "text": answer.to_string()}], "isError": answer["ok"] != true})
}

/// The answer as Codex dynamic-tool content.
pub fn codex(answer: &Value) -> Value {
    json!({"success": answer["ok"] == true, "contentItems": [{"type": "inputText", "text": answer.to_string()}]})
}

#[path = "repetition.rs"]
mod repetition;

#[cfg(test)]
#[path = "repetition_tests.rs"]
pub(crate) mod repetition_tests;

#[cfg(test)]
mod owner_project_tasks_tests {
    use super::*;
    use crate::engine::ChatRow;

    #[test]
    fn coordinator_lists_and_reads_owner_started_tasks_read_only_without_stop_authority() {
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = crate::engine_tests::setup(&folder);
        let ws = crate::engine_tests::WS;
        let coord_id = missions.project_of(ws).unwrap().coordinator_conversation_id;
        {
            let mut w = fake.w();
            w.owner_tasks = vec![
                json!({"conversationId": coord_id, "title": "Coordinator"}),
                json!({"conversationId": "conv-astra-62", "title": "Astra 6.2", "readOnly": true, "startedBy": "owner"}),
            ];
            w.chats.insert(
                "conv-astra-62".into(),
                vec![
                    ChatRow { role: "user".into(), at: "2026-12-07T18:00:00Z".into(), text: "Audit release 1.1.81".into() },
                    ChatRow { role: "assistant".into(), at: "2026-12-07T18:01:00Z".into(), text: "Audit complete: 0 blockers.".into() },
                ],
            );
        }

        // 1) missions_list_agents exposes owner-started "Astra 6.2" under ownerTasks (excluding coordinator).
        let listed = call(&missions, ws, "c1", "missions_list_agents", &Map::new());
        assert_eq!(listed["ok"], true, "{listed}");
        let owner_tasks = listed["ownerTasks"].as_array().expect("ownerTasks listed");
        assert_eq!(owner_tasks.len(), 1);
        assert_eq!(owner_tasks[0]["title"], "Astra 6.2");
        assert_eq!(owner_tasks[0]["conversationId"], "conv-astra-62");
        assert_eq!(owner_tasks[0]["readOnly"], true);

        // 2) missions_read_agent can read "Astra 6.2" by title OR by conversationId.
        let mut by_title = Map::new();
        by_title.insert("agent".into(), json!("Astra 6.2"));
        let read = call(&missions, ws, "c2", "missions_read_agent", &by_title);
        assert_eq!(read["ok"], true, "{read}");
        assert_eq!(read["readOnly"], true);
        assert_eq!(read["startedBy"], "owner");
        assert_eq!(read["messages"][1]["text"], "Audit complete: 0 blockers.");

        let mut by_id = Map::new();
        by_id.insert("agent".into(), json!("conv-astra-62"));
        let read_id = call(&missions, ws, "c3", "missions_read_agent", &by_id);
        assert_eq!(read_id["ok"], true, "{read_id}");
        assert_eq!(read_id["ownerTask"]["title"], "Astra 6.2");

        // 3) Coordinator still CANNOT stop an owner-started task.
        let stop = call(&missions, ws, "c4", "missions_stop_agent", &by_id);
        assert_eq!(stop["ok"], false, "{stop}");
    }

    #[test]
    fn runaway_circuit_breaker_blocks_automated_retries_and_resets_after_owner_turn() {
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = crate::engine_tests::setup(&folder);
        let ws = crate::engine_tests::WS;

        let started = call(
            &missions,
            ws,
            "cb-start",
            "missions_start_agents",
            json!({"agents":[{"title":"Night Worker","instructions":"Run check"}]}).as_object().unwrap(),
        );
        assert_eq!(started["ok"], true, "{started}");
        let agent_id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        let conv_id = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
        let run1 = fake.w().started[0].0.clone();
        fake.finish(&run1);
        missions.tick(ws).unwrap();

        // Simulate runaway token burn (1.8M measured tokens on unverified turn 1).
        missions
            .store
            .record_usage(&crate::model::UsageRecord {
                run_id: run1.clone(),
                workspace_id: ws.into(),
                conversation_id: conv_id.clone(),
                model_id: Some("openai:gpt-5".into()),
                input: Some(1_500_000),
                output: Some(300_000),
                cache_read: Some(0),
                cache_write: Some(0),
                total: 1_800_000,
                recorded_at_ms: 1_700_000_001_000,
            })
            .unwrap();

        // 1) missions_list_agents and missions_read_agent both expose tripped circuitBreaker.
        let listed = call(&missions, ws, "cb-list", "missions_list_agents", &Map::new());
        assert_eq!(listed["agents"][0]["circuitBreaker"]["tripped"], true, "{listed}");
        assert_eq!(listed["agents"][0]["circuitBreaker"]["reason"], "token_budget_without_progress");

        let read = call(
            &missions,
            ws,
            "cb-read",
            "missions_read_agent",
            json!({"agent": agent_id}).as_object().unwrap(),
        );
        assert_eq!(read["circuitBreaker"]["tripped"], true, "{read}");

        // 2) Coordinator is physically blocked from sending another automated retry.
        let blocked = call(
            &missions,
            ws,
            "cb-msg-1",
            "missions_message_agent",
            json!({"agent": agent_id, "message": "Try the blocked probe again"}).as_object().unwrap(),
        );
        assert_eq!(blocked["ok"], false, "{blocked}");
        assert_eq!(blocked["code"], "agent_circuit_breaker_tripped");

        // 3) Once the owner intervenes with a turn (TurnOrigin::Owner), breaker resets.
        missions
            .on_agent_turn_started(
                ws,
                &conv_id,
                "run-owner-override",
                crate::turns::TurnOrigin::Owner,
                None,
            )
            .unwrap();
        let after_owner = call(&missions, ws, "cb-list-2", "missions_list_agents", &Map::new());
        assert!(after_owner["agents"][0].get("circuitBreaker").is_none(), "{after_owner}");
    }
}

#[cfg(test)]
mod start_tests;
