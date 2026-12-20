//! What the Studio reads, in the shapes it already reads: the public
//! `ProjectsState` subset, the Overview, Library, Usage and links views, the
//! sidebar card summary and the attention blocks. Fields that only described
//! the old protocol's bookkeeping are `null` or empty.

use serde_json::{json, Map, Value};

use crate::model::{Agent, AgentState, Lifecycle, Project};

/// The coordinator's thread id in the public state.
pub const COORDINATOR_THREAD: &str = "thread_coordinator";

/// RFC 3339 (UTC, milliseconds) of a millisecond time.
pub fn iso(ms: i64) -> String {
    let date = crate::engine::date(ms);
    let rem = ms.rem_euclid(86_400_000);
    let (h, m, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    format!("{date}T{h:02}:{m:02}:{s:02}.{milli:03}Z")
}

/// A number that grows whenever the project or one of its agents changes,
/// across app restarts too (the newest change time).
pub fn revision(project: &Project, agents: &[Agent]) -> u64 {
    agents.iter().map(|a| a.updated_at_ms).chain([project.updated_at_ms]).max().unwrap_or(0).max(0) as u64
}

fn group(state: AgentState) -> &'static str {
    match state {
        AgentState::Waiting => "needs_user",
        AgentState::Queued | AgentState::Starting | AgentState::Working => "working",
        AgentState::Idle => "idle",
        AgentState::Done | AgentState::Failed | AgentState::Cancelled => "resolved",
    }
}

pub fn settings_json(project: &Project) -> Value {
    let s = &project.settings;
    json!({
        "revision": project.settings_revision,
        "goal": s.goal,
        "localAccess": s.local_access,
        "preapprovedFolderPaths": s.preapproved_folder_paths,
        "useWorktrees": s.use_worktrees,
        "fetchBeforeStart": s.fetch_before_start,
        "agentEnvNames": s.agent_env.keys().collect::<Vec<_>>(),
        "setupCommand": s.setup_command,
        "minFreeGb": s.min_free_gb,
        "heavyCommands": s.heavy_commands,
        "nudgeAfterSeconds": s.nudge_after_seconds,
        "restartAfterSeconds": s.restart_after_seconds,
        "giveUpAfterSeconds": s.give_up_after_seconds,
        "resumeAfterLimit": s.resume_after_limit,
        // F3-V3: the saved settings cannot be read; a save needs the owner's
        // confirmed reset (`resetUnreadableSettings`).
        "unreadable": s.unreadable,
        // The owner's model for the coordinator's agents; null: the coordinator's own.
        "agentModel": s.agent_default_target.as_ref().map(|t| json!({"modelId": t["selectedModelId"], "effort": t.get("reasoningEffort").cloned().unwrap_or(Value::Null)})),
    })
}

/// `projectCodevalancheProjectsPublicState`'s subset the Studio reads.
pub fn public_state(project: &Project, agents: &[Agent], coordinator_working: bool) -> Value {
    let mut threads = Map::new();
    threads.insert(
        COORDINATOR_THREAD.into(),
        json!({"threadId": COORDINATOR_THREAD, "conversationId": project.coordinator_conversation_id, "role": "coordinator",
            "status": if coordinator_working { "working" } else { "idle" }, "title": "Coordinator"}),
    );
    for agent in agents {
        threads.insert(
            agent.agent_id.clone(),
            json!({"threadId": agent.agent_id, "conversationId": agent.conversation_id, "role": "worker",
                "status": agent.state.thread_status(), "title": agent.title, "parentThreadId": COORDINATOR_THREAD}),
        );
    }
    let mut body = json!({
        "mode": "coordinator",
        "lifecycle": project.lifecycle.as_str(),
        "coordinatorThreadId": COORDINATOR_THREAD,
        "target": {"selectedModelId": project.model_id.clone().unwrap_or_default(), "effort": {"selection": "native_default"}},
        "settings": settings_json(project),
        "workspaceIds": [project.workspace_id],
        "controlReceiptRef": "",
    });
    if let Some(mode) = project.autonomy_mode() {
        body["autonomy"] = json!({"mode": mode, "revision": project.autonomy_revision});
    }
    if let Some(policy) = &project.data_policy {
        body["dataPolicy"] = json!({"boundary": policy["boundary"], "revision": project.data_policy_revision});
    }
    json!({
        "revision": revision(project, agents),
        "controllerTerm": 0,
        "project": body,
        "threads": threads,
        "operations": {},
        "assignments": {},
        "attentionItems": {},
        "targetSnapshots": {},
    })
}

fn preview(text: Option<&str>, n: usize) -> Value {
    match text.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) if t.chars().count() > n => json!(format!("{}…", t.chars().take(n).collect::<String>())),
        Some(t) => json!(t),
        None => Value::Null,
    }
}

/// The coordinator's last check of an agent whose work is finished (`verify.rs`).
fn finished_check<'a>(project: &'a Project, agent: &Agent) -> Option<&'a Value> {
    matches!(agent.state, AgentState::Idle | AgentState::Done).then(|| project.settings.agent_checks.get(&agent.agent_id)).flatten()
}

/// n10 A1 0005 (R34-05): what a check says on the cards, the same projection
/// the tools read: the check rows' verification (a pass a later requirement
/// made `stale` is not `passed`), else the summary's.
fn check_outcome(project: &Project, agent_id: &str, check: &Value) -> Value {
    project.settings.check_verification.get(agent_id).map_or_else(|| check["outcome"].clone(), |v| json!(v))
}

/// Who closed an agent (done, or a failed or stopped one closed as it ended): "coordinator" or "owner"; None when it finished by itself or is not done.
fn closed_by(agent: &Agent) -> Option<&'static str> {
    match (agent.state, agent.waiting_reason.as_deref()) {
        (AgentState::Done | AgentState::Failed | AgentState::Cancelled, Some(crate::model::CLOSED_BY_COORDINATOR)) => Some("coordinator"),
        (AgentState::Done, Some(crate::model::ACCEPTED_BY_OWNER)) => Some("owner"),
        _ => None,
    }
}

pub(crate) fn passed_check(project: &Project, agent: &Agent) -> bool {
    finished_check(project, agent).is_some_and(|c| check_outcome(project, &agent.agent_id, c) == "passed")
}

/// Where an agent stands for the owner, the answer to "what is left for me to
/// decide, what can be closed?" (Maintainer, 13 Nov 2026). One group per agent, read
/// from the same facts the sidebar shows, so the Coordinator never reads raw
/// states itself (a usage-limit pause is `waiting` but needs nobody):
/// - `needs_owner`: waits for the owner's approval or answer, a merge waits for
///   the owner (ready to merge, held files, a conflict, no git identity, stuck
///   for ten minutes, or failed), or a finished result could not be checked
///   (the owner accepts it as is or sends it back);
/// - `working`: queued, starting, working, paused at a usage limit, or a passed
///   result whose merge retries by itself;
/// - `to_check`: finished, not checked yet (the Coordinator's job, not the owner's);
/// - `can_close`: finished and checked, failed, or stopped;
/// - `closed`: done (closed by the Coordinator, accepted by the owner, or finished);
/// - `deleted`: the owner deleted its conversation.
///
/// With it, `need` says what the owner has to do for a `needs_owner` agent.
pub fn owner_status(project: &Project, agent: &Agent) -> (&'static str, Option<&'static str>) {
    if agent.stopping() { return ("working", None); }
    let stored = project.settings.agent_merges.get(&agent.agent_id);
    let merge = stored.and_then(|m| m["state"].as_str());
    let reason = stored.and_then(|m| m["reason"].as_str());
    let stuck = stored.is_some_and(|m| m.get("stuckCard").is_some());
    let outcome = finished_check(project, agent).map(|c| check_outcome(project, &agent.agent_id, c));
    let check = outcome.as_ref().and_then(Value::as_str);
    match agent.state {
        AgentState::Cancelled if agent.waiting_reason.as_deref() == Some(crate::model::DELETED_BY_OWNER) => ("deleted", None),
        AgentState::Waiting if agent.quota_paused() => ("working", None),
        AgentState::Waiting if agent.waiting_reason.as_deref() == Some("watchdog") => ("needs_owner", Some("stopped_answering")),
        AgentState::Waiting => ("needs_owner", Some("approval_or_answer")),
        AgentState::Queued | AgentState::Starting | AgentState::Working => ("working", None),
        // The merge states of S1 (K2); `conflict` is the hotfix's form, still readable.
        _ if merge == Some("conflict") => ("needs_owner", Some("merge_conflict_choice")),
        _ if merge == Some("waiting") && reason == Some("conflict") => ("needs_owner", Some("merge_conflict_choice")),
        AgentState::Idle if merge == Some("ready") => ("needs_owner", Some("merge_ready")),
        AgentState::Idle if merge == Some("held") => ("needs_owner", Some("merge_held")),
        AgentState::Idle if merge == Some("waiting") && reason == Some("identity") => ("needs_owner", Some("git_identity")),
        AgentState::Idle if merge == Some("waiting") && stuck => ("needs_owner", Some("merge_stuck")),
        AgentState::Idle if merge == Some("failed") => ("needs_owner", Some("merge_failed")),
        AgentState::Idle if check == Some("unable") => ("needs_owner", Some("accept_or_send_back")),
        AgentState::Idle if check == Some("passed") && merge == Some("waiting") => ("working", None),
        AgentState::Idle if check == Some("passed") => ("can_close", None),
        // R4 (1.1.69.8): stopped in its turn, not "the Coordinator is checking it".
        AgentState::Idle if agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN) => ("can_close", None),
        AgentState::Idle => ("to_check", None),
        AgentState::Failed | AgentState::Cancelled
            if agent.waiting_reason.as_deref() == Some(crate::model::CLOSED_BY_COORDINATOR) => ("closed", None),
        AgentState::Failed | AgentState::Cancelled => ("can_close", None),
        AgentState::Done => ("closed", None),
    }
}

/// `missions_list_agents`' extra facts for one agent (added to `tools::agent_json`).
pub fn owner_status_json(project: &Project, agent: &Agent) -> Value {
    let (group, need) = owner_status(project, agent);
    json!({
        "group": group,
        "ownerNeed": need,
        "check": finished_check(project, agent).map(|c| check_outcome(project, &agent.agent_id, c)),
        "merge": project.settings.agent_merges.get(&agent.agent_id).and_then(|m| m.get("state").cloned()),
        "closedBy": closed_by(agent),
    })
}

/// Agents the coordinator checked and passed; null while it has checked none,
/// so a project without checks reads as before.
fn verified_count(project: &Project, agents: &[Agent]) -> Value {
    if project.settings.agent_checks.is_empty() {
        return Value::Null;
    }
    json!(agents.iter().filter(|a| passed_check(project, a)).count())
}

/// The sidebar card (`ProjectsCoordinatorSummary`), schema-exact.
pub fn summary(project: &Project, agents: &[Agent], coordinator_working: bool) -> Value {
    let count = |f: &dyn Fn(&Agent) -> bool| agents.iter().filter(|a| f(a)).count();
    let waiting: Vec<&Agent> = agents.iter().filter(|a| a.waits_for_owner()).collect();
    let oldest = waiting.iter().min_by_key(|a| a.updated_at_ms).map(|a| {
        let mut label: String = a.title.chars().take(2000).collect();
        if label.is_empty() {
            label = "Agent".into();
        }
        json!({"itemId": format!("missions:{}", a.agent_id), "conversationId": a.conversation_id, "runId": a.run_id,
            "label": label, "kind": "permission"})
    });
    let last = agents.iter().filter_map(|a| a.last_activity_at_ms).chain([project.updated_at_ms]).max();
    let goal: String = project.settings.goal.chars().take(8000).collect();
    let mut card = json!({
        "sourceRevision": revision(project, agents),
        "coordinatorConversationId": project.coordinator_conversation_id,
        "lifecycle": project.lifecycle.as_str(),
        "goal": if goal.trim().is_empty() { Value::Null } else { json!(goal) },
        "modelId": project.model_id.as_ref().map(|m| m.chars().take(512).collect::<String>()),
        "modelLabel": null,
        "providerId": null,
        "working": project.lifecycle == Lifecycle::Active && (coordinator_working || agents.iter().any(|a| a.shown_state().is_running())),
        "lastActivityAt": last.map(iso),
        "counts": {
            "total": agents.len(),
            "verified": verified_count(project, agents),
            "working": count(&|a| a.shown_state().is_running()),
            "queued": count(&|a| a.shown_state() == AgentState::Queued),
            "waiting": waiting.len(),
            // A passed check counts once, under verified, never also here.
            "accepted": count(&|a| a.state == AgentState::Done && !passed_check(project, a)),
            "notVerified": count(&|a| a.state == AgentState::Idle && !passed_check(project, a)),
            "stopped": count(&|a| matches!(a.shown_state(), AgentState::Failed | AgentState::Cancelled)),
        },
        "oldestAttention": oldest,
        "waitingCount": waiting.len(),
    });
    // Only while finished, so a card of an open mission stays exactly what
    // older builds read.
    if let Some(at) = project.settings.finished_at_ms {
        card["finishedAt"] = json!(iso(at));
    }
    // Coordinator projects: only while the owner asked it to watch only the
    // conversations it started, so every other card stays what older builds read.
    if project.settings.watch_only_own {
        card["watchOnlyOwn"] = json!(true);
    }
    // SPEC-BARA-STANGA "Așteaptă limita": nothing runs and the work waits only for a
    // provider's usage limit to reset; absent otherwise, so older builds read the same card.
    if project.lifecycle == Lifecycle::Active
        && !coordinator_working
        && !agents.iter().any(|a| a.shown_state().is_running())
        && agents.iter().any(Agent::quota_paused)
    {
        card["waitingForLimit"] = json!(true);
    }
    card
}

/// One attention item per waiting agent (its approval or question is answered
/// in the agent's own conversation, where the run shows it).
pub fn attention_item(agent: &Agent, request: Option<&(u64, Value)>) -> Value {
    let label = match agent.waiting_reason.as_deref() {
        Some("watchdog") => format!("{} stopped answering and waits for you", agent.title),
        Some("quota") => format!("{} reached its provider's usage limit and resumes by itself when it resets", agent.title),
        Some(crate::engine::EXTERNAL_ACTION) => format!("{} was interrupted during an action that leaves the computer; say on its card whether it happened", agent.title),
        _ => format!("{} waits for your approval or answer", agent.title),
    };
    let mut item = json!({
        "itemId": format!("missions:{}:{}", agent.agent_id, agent.run_id.as_deref().unwrap_or("none")),
        "requestRevision": 1,
        "requestReceiptRef": format!("missions:{}", agent.agent_id),
        "itemRevision": 1,
        "status": "unresolved",
        "label": label.chars().take(2000).collect::<String>(),
        "threadId": agent.agent_id,
        "conversationId": agent.conversation_id,
        "createdAt": iso(agent.updated_at_ms),
    });
    // The pending native request, inline (Allow/Deny or a two-choice
    // answer in the coordinator chat), identified by its journal event.
    if let (Some((seq, card)), Some(run)) = (request, agent.run_id.as_deref()) {
        item["requestRevision"] = json!(seq);
        item["requestEventRef"] = json!(format!("native-request:{run}:{seq}"));
        item["request"] = card.clone();
    }
    item
}

/// How a worker's request ended without anyone answering it, from its run's
/// journal (COR-Z, rehearsal 1.1.78.6 t09): `withdrawn` when the agent's CLI
/// settled it itself (the runtime rejects the approval as "withdrawn by its
/// harness", or cancels the question), `expired` when its time ran out (a
/// question's timeout, or an approval that expired with a restarted runtime).
/// `None` when the journal shows no such end: the request was answered.
pub fn request_end(events: &[Value], request_ref: &str) -> Option<&'static str> {
    if request_ref.is_empty() {
        return None;
    }
    events.iter().rev().find_map(|e| {
        let p = &e["payload"];
        match e["kind"].as_str()? {
            "approval.rejected" if p["approvalId"] == request_ref => {
                let reason = p["reason"].as_str().unwrap_or_default();
                if reason.starts_with("Native request withdrawn") {
                    Some(Some("withdrawn"))
                } else if reason.starts_with("Native request expired") {
                    Some(Some("expired"))
                } else {
                    Some(None)
                }
            }
            "approval.granted" if p["approvalId"] == request_ref => Some(None),
            "user_question.cancelled" if p["requestId"] == request_ref => Some(Some("withdrawn")),
            "user_question.timed_out" if p["requestId"] == request_ref => Some(Some("expired")),
            "user_question.answered" if p["requestId"] == request_ref => Some(None),
            _ => None,
        }
    })?
}

/// The pending request of a waiting run, as `readRequestView` shows it:
/// the latest `approval.requested` still in `pendingApprovalIds`, or the
/// `user_question.requested` the run still waits on. `redact` is the
/// provider's redaction: text it changes is shown but marked incomplete.
/// Returns the request's journal sequence and the card.
pub fn request_card(events: &[Value], state: &Value, workspace_root: &str, redact: &dyn Fn(&str) -> String) -> Option<(u64, Value)> {
    let event = events.iter().rev().find(|e| matches!(e["kind"].as_str(), Some("approval.requested" | "user_question.requested")))?;
    let (seq, payload, run) = (event["seq"].as_u64()?, &event["payload"], event["runId"].as_str().or(state["runId"].as_str())?);
    let mut complete = true;
    let mut clean = |value: &Value, limit: usize| -> String {
        let Some(text) = value.as_str() else {
            complete = false;
            return String::new();
        };
        let redacted = redact(text);
        let lower = redacted.to_lowercase();
        if redacted != text || redacted.chars().count() > limit || lower.contains("[redacted") || lower.contains("[masked") {
            complete = false;
        }
        redacted.chars().take(limit).collect()
    };
    let card = if event["kind"] == "user_question.requested" {
        let pending = &state["pendingUserQuestion"];
        let request_id = payload["requestId"].as_str()?;
        if pending["status"] != "waiting" || pending["requestId"] != request_id {
            return None;
        }
        let questions: Vec<Value> = payload["questions"]
            .as_array()?
            .iter()
            .map(|q| {
                let mut question = json!({"id": q["id"], "prompt": clean(&q["prompt"], 2000), "multiSelect": q["multiSelect"].as_bool().unwrap_or(false),
                    "allowOther": q["allowOther"].as_bool().unwrap_or(false)});
                if q["header"].is_string() {
                    question["header"] = json!(clean(&q["header"], 256));
                }
                let options: Vec<Value> = q["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|o| {
                        let mut option = json!({"id": o["id"], "label": clean(&o["label"], 256)});
                        if o["description"].is_string() {
                            option["description"] = json!(clean(&o["description"], 1000));
                        }
                        option
                    })
                    .collect();
                question["options"] = json!(options);
                question
            })
            .collect();
        if questions.is_empty() || questions.len() > 8 {
            return None;
        }
        // n10 V5: an MCP server's form or link, named by its server.
        let server = payload["elicitation"]["serverName"].is_string().then(|| clean(&payload["elicitation"]["serverName"], 200));
        let mut card = json!({"kind": "question", "runId": run, "requestId": request_id, "expiresAt": payload["expiresAt"].as_str().unwrap_or(""),
            "questions": questions, "complete": complete});
        if let Some(server) = server.filter(|_| payload["elicitation"].is_object()) {
            card["kind"] = json!("elicitation");
            card["serverName"] = json!(server);
            card["mode"] = json!(if payload["elicitation"]["mode"] == "url" { "url" } else { "form" });
            card["requestedAt"] = event["ts"].clone();
        }
        card
    } else {
        let approval = payload["approvalId"].as_str()?;
        if !state["pendingApprovalIds"].as_array().into_iter().flatten().any(|a| a == approval) {
            return None;
        }
        let native = &payload["nativeRequest"];
        let command = native["commandPreview"].is_string().then(|| clean(&native["commandPreview"], 8192));
        let cwd = native["cwd"].is_string().then(|| clean(&native["cwd"], 4096));
        let shell = (native["harnessId"] == "claude-code" && native["method"] == "Bash")
            || (native["harnessId"] == "codex" && native["method"] == "item/commandExecution/requestApproval");
        let complete = complete && shell && command.as_deref().is_some_and(|c| !c.contains('…') && !c.contains("..."));
        let outside = cwd.as_deref().is_some_and(|cwd| outside_root(workspace_root, cwd));
        let benign = complete && cwd.is_some() && !outside && command.as_deref().is_some_and(|c| c.len() <= 48 && simple_command(c));
        let risk = if outside { "outside_project" } else if benign { "benign" } else if complete { "risky" } else { "unknown" };
        json!({"kind": "approval", "runId": run, "approvalId": approval, "scope": payload["scope"].as_str().unwrap_or("command"),
            "command": command, "cwd": cwd, "complete": complete, "risk": risk})
    };
    Some((seq, card))
}

/// Whether `cwd` is outside the project folder (lexically, as `relative`).
fn outside_root(root: &str, cwd: &str) -> bool {
    let normal = |p: &str| -> Vec<String> {
        let mut parts: Vec<String> = vec![];
        for part in p.split(['/', '\\']).filter(|s| !s.is_empty() && *s != ".") {
            if part == ".." {
                parts.pop();
            } else {
                parts.push(part.to_owned());
            }
        }
        parts
    };
    let (root, cwd) = (normal(root), normal(cwd));
    root.is_empty() || !cwd.starts_with(&root)
}

/// The presentation-only list of everyday commands (`readRequestView`):
/// installs, tests, builds, lints, type checks, `git status` and `git diff`.
fn simple_command(command: &str) -> bool {
    let words: Vec<&str> = command.split(' ').collect();
    let task = |w: &str| matches!(w, "build" | "test" | "lint" | "typecheck");
    match words.as_slice() {
        ["npm", "install" | "ci" | "test"] => true,
        ["npm", "run", w] => task(w),
        ["pnpm", w] => *w == "install" || task(w),
        ["yarn"] => true,
        ["yarn", w] => *w == "install" || task(w),
        ["git", "status"] | ["git", "diff"] | ["git", "diff", "--stat"] => true,
        _ => false,
    }
}

/// The state the card on the left and Tasks show for an agent.
///
/// 1.1.76.3, D20 "stopped" (27 Nov 2026): thirty seconds after the owner's Stop the thread said
/// "stopped" and the card and Tasks said "done". An agent whose turn was stopped is Idle with
/// `stopped_in_turn`; Idle alone reads "done · not verified", so the two places told one agent in
/// two ways. Stopped in its turn is "stopped" here too. A check that passed still wins.
pub fn task_state(agent: &Agent, passed: bool) -> &'static str {
    if agent.stopping() {
        "working"
    } else if passed {
        "verified"
    } else if agent.state == AgentState::Idle && agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN) {
        "stopped"
    } else {
        agent.shown_state().ui_task_state()
    }
}

/// `ProjectsOverviewView`.
pub fn overview(project: &Project, agents: &[Agent], coordinator_working: bool) -> Value {
    overview_with_starts(project, agents, coordinator_working, &std::collections::HashMap::new())
}

/// `overview` with the coordinator turn that started each agent
/// (`startedByRunId`): the coordinator chat shows a live card per agent under
/// the answer of the turn that started it.
pub fn overview_with_starts(
    project: &Project,
    agents: &[Agent],
    coordinator_working: bool,
    started_by_run: &std::collections::HashMap<String, String>,
) -> Value {
    let threads: Vec<Value> = agents
        .iter()
        .map(|a| {
            json!({"threadId": a.agent_id, "conversationId": a.conversation_id, "title": a.title, "status": a.shown_state().thread_status(),
                "group": group(a.shown_state()), "modelLabel": null, "why": closed_by(a).map_or(a.waiting_reason.as_deref(), |_| None), "effort": null, "fastMode": false,
                "parentThreadId": COORDINATOR_THREAD, "attentionCount": usize::from(a.waits_for_owner()),
                "startedByRunId": started_by_run.get(&a.agent_id), "createdAt": iso(a.created_at_ms)})
        })
        .collect();
    let tasks: Vec<Value> = agents
        .iter()
        .map(|a| {
            // An agent the coordinator gave a model of its own runs on that
            // model (`missions_start_agents` with `model`); the others run on
            // the coordinator's.
            let model_id = project.settings.agent_targets.get(&a.agent_id)
                .or(project.settings.agent_default_target.as_ref())
                .and_then(|t| t["selectedModelId"].as_str())
                .map(str::to_owned)
                .or_else(|| project.model_id.clone());
            let native_error = match a.state {
                AgentState::Failed => json!({"outcome": "failed", "reason": preview(a.last_answer.as_deref(), 300)}),
                _ => Value::Null,
            };
            let check = project.settings.agent_checks.get(&a.agent_id);
            let passed = passed_check(project, a);
            let mut task = json!({
                "assignmentId": a.agent_id, "assignmentRevision": a.revision, "taskRevision": a.revision,
                "threadId": a.agent_id, "conversationId": a.conversation_id, "title": a.title,
                "state": task_state(a, passed), "criterion": "", "summary": preview(a.last_answer.as_deref(), 600),
                // The coordinator's task as it gave it: the agent window shows it as "Task from the Coordinator", not as the owner's message.
                "instructions": preview(Some(&a.instructions), 4000),
                "roundCount": check.and_then(|c| c["round"].as_u64()), "automaticReopenCount": null, "changedFiles": [], "checks": [],
                "unread": a.unread, "updatedAt": iso(a.updated_at_ms), "activeAssignment": !a.shown_state().is_closed(), "stale": false,
                "owner": {"threadId": COORDINATOR_THREAD, "conversationId": project.coordinator_conversation_id},
                "reopenedBy": null, "acceptedBy": null, "stoppedBy": null, "reopenNote": check.filter(|c| c["outcome"] == "failed").map(|c| c["note"].clone()), "pendingHumanDecision": null,
                "modelId": model_id, "modelLabel": null, "providerId": null, "effort": null, "fastMode": null,
                "agentName": a.title, "options": [],
                "attentionItems": if a.waits_for_owner() { vec![attention_item(a, None)] } else { vec![] },
                "nativeWorking": a.shown_state().is_running(), "nativeError": native_error,
                // Where the agent works (owner, 8 Nov 2026): its own checkout, or null for the project folder.
                "worktreePath": a.worktree_path,
                "environmentNotices": project.settings.agent_environment_notices.get(&a.agent_id).cloned().unwrap_or_default(),
                // What it needs from the owner, the same groups the Coordinator answers from
                // (`missions_list_agents`): the left bar's DECISIONS reads them (SPEC-DECISIONS, 14 Nov 2026).
                "ownerStatus": owner_status_json(project, a),
            });
            // n10 D2-1: a verifier is shown as one, with its agent ("Verifier for <agent>").
            if let Some(of) = crate::cross::verifier_of(project, &a.agent_id).and_then(|v| v["of"].as_str()) {
                let title = agents.iter().find(|c| c.agent_id == of).map(|c| c.title.clone());
                task["verifierOf"] = json!({"threadId": of, "title": title});
            }
            // The coordinator's last check, as it said it (SPEC-SINCRONIZARE): passed, failed (round N) or unable.
            if let Some(check) = check {
                task["check"] = json!({"outcome": check_outcome(project, &a.agent_id, check), "note": check["note"], "tests": check["tests"], "round": check["round"]});
                // n10 D1 (U1b): the K2 verification, why it went stale, and the evidence the app ran or attached.
                if let Some(details) = project.settings.check_details.get(&a.agent_id) {
                    task["check"]["verification"] = check_outcome(project, &a.agent_id, check);
                    task["check"]["staleReason"] = details["staleReason"].clone();
                    task["check"]["kind"] = details["kind"].clone();
                    task["check"]["evidence"] = details["evidence"].clone();
                }
                // Round 4: the app is checking a new candidate again right now.
                if project.settings.agent_checks.get(&a.agent_id).is_some_and(|s| s["rerunning"] == true) {
                    task["check"]["rerunning"] = json!(true);
                }
            }
            // The coordinator's merge of its verified work (`merge.rs`).
            if let Some(remote) = project.settings.agent_merges.get(&a.agent_id).and_then(|m| m.get("remote")) {
                task["remote"] = remote.clone();
            }
            // What was kept when its checkout was made (`base`, the owner's
            // `choices`) is the app's own: never sent to the screen.
            if let Some(merge) = project.settings.agent_merges.get(&a.agent_id).filter(|m| m.get("state").is_some()) {
                let mut merge = merge.clone();
                if let Some(n) = merge["team"].as_array().map(Vec::len) { merge["teamSize"] = json!(n); }
                if let Some(m) = merge.as_object_mut() {
                    m.remove("base");
                    m.remove("choices");
                    m.remove("seen");
                    for key in ["teamCopyKey", "teamBase", "teamCandidate", "teamCheck", "teamWorktree", "teamInputs", "teamBranch", "team", "teamLeader"] {
                        m.remove(key);
                    }
                }
                task["merge"] = merge;
            }
            // The coordinator's steps, ticked by the agent (`steps.rs`).
            if let Some(steps) = project.settings.agent_steps.get(&a.agent_id) {
                task["steps"] = steps.clone();
            }
            if let Some(by) = closed_by(a) {
                task["closedBy"] = json!(by);
            }
            // Paused at its provider's limit: the agent window's grey line "Waiting for the limit, goes on by itself".
            if a.stopping() {
                task["stopping"] = json!(true);
            }
            if a.quota_paused() {
                task["waitingForLimit"] = json!(true);
            }
            if a.state == AgentState::Cancelled && a.waiting_reason.as_deref() == Some(crate::model::STOPPED_WITH_COORDINATOR) {
                task["stoppedWithCoordinator"] = json!(true);
            }
            task
        })
        .collect();
    json!({
        "coordinatorConversationId": project.coordinator_conversation_id,
        "lifecycle": project.lifecycle.as_str(),
        "finishedAt": project.settings.finished_at_ms.map(iso),
        // Off: the agents work only in the chat, in no folder.
        "localAccess": project.settings.local_access,
        "threads": threads,
        "tasks": tasks,
        "summary": summary(project, agents, coordinator_working),
        "rules": null,
        "sources": [],
        "ownerInputs": [],
        // The coordinator's corrections of its own earlier words (SPEC-SINCRONIZARE).
        "corrections": project.settings.corrections,
        // n10 D1 (A1 V1, "ask" only): check commands waiting for the owner's answer.
        "checkRequests": project.settings.check_requests,
    })
}

/// `ProjectsLibraryView`: one result per agent that answered.
pub fn library(agents: &[Agent]) -> Value {
    let items: Vec<Value> = agents
        .iter()
        .filter(|a| a.last_answer.as_deref().is_some_and(|t| !t.trim().is_empty()))
        .map(|a| {
            json!({"id": format!("result:{}", a.agent_id), "label": a.title, "kind": "result", "threadId": a.agent_id,
                "conversationId": a.conversation_id, "createdAt": iso(a.updated_at_ms)})
        })
        .collect();
    json!({"items": items})
}

/// The attention scope of the coordinator conversation.
pub fn discovery(project: &Project, agents: &[Agent]) -> Value {
    let encoded_workspace = encode_uri_component(&project.workspace_id);
    let base = format!("/api/codevalanche/workspaces/{encoded_workspace}/projects/attention");
    let conversation = &project.coordinator_conversation_id;
    let encoded_conversation = encode_uri_component(conversation);
    json!({
        "scopeKey": format!("missions:{}:{}", project.workspace_id, conversation),
        "workspaceId": project.workspace_id,
        "conversationId": conversation,
        "readUrl": format!("{base}?conversationId={encoded_conversation}"),
        "streamUrl": format!("{base}/stream?conversationId={encoded_conversation}"),
        "materializationRevision": revision(project, agents),
    })
}

// Studio validates the exact path produced by JavaScript's encodeURIComponent.
fn encode_uri_component(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// `ProjectsAttentionView` for the coordinator chat: one block per waiting
/// agent, attached to the row the app wrote when it started waiting.
/// `messages` maps an agent to that row's message id; `requests` to its
/// run's pending request card (`request_card`), when it has one.
pub fn attention(
    project: &Project,
    agents: &[Agent],
    messages: &dyn Fn(&Agent) -> Option<String>,
    requests: &dyn Fn(&Agent) -> Option<(u64, Value)>,
) -> Value {
    let blocks: Vec<Value> = agents
        .iter()
        .filter(|a| a.waits_for_owner())
        .filter_map(|a| {
            let message = messages(a)?;
            let block = format!("missions:{}:{}", a.agent_id, a.run_id.as_deref().unwrap_or("none"));
            let request = requests(a);
            Some(json!({"blockRef": block, "messageId": message, "conversationId": project.coordinator_conversation_id,
                "publicationReceiptRef": block, "items": [attention_item(a, request.as_ref())]}))
        })
        .collect();
    let revision = revision(project, agents);
    json!({"registryRevision": revision, "materializationRevision": revision, "blocks": blocks})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_is_rfc3339_utc() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_762_171_234_567), "2025-11-03T12:00:34.567Z");
    }

    #[test]
    fn attention_discovery_uses_the_canonical_studio_path_and_scoped_query() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _) = crate::engine_tests::setup(&dir);
        let mut project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
        project.workspace_id = "cws_01234567-89ab-4cde-8fab-0123456789ab".into();
        project.coordinator_conversation_id = "cwc_ș +?#".into();
        let urls = discovery(&project, &[]);
        let path = "/api/codevalanche/workspaces/cws_01234567-89ab-4cde-8fab-0123456789ab/projects/attention";
        assert_eq!(urls["readUrl"], format!("{path}?conversationId=cwc_%C8%99%20%2B%3F%23"));
        assert_eq!(urls["streamUrl"], format!("{path}/stream?conversationId=cwc_%C8%99%20%2B%3F%23"));
        assert_eq!(urls["conversationId"], project.coordinator_conversation_id);
        assert_eq!(urls["workspaceId"], project.workspace_id);
    }

    fn waiting_agent() -> Agent {
        Agent {
            agent_id: "agent_1".into(),
            workspace_id: "ws1".into(),
            conversation_id: "cwc_a".into(),
            title: "Tests".into(),
            instructions: String::new(),
            state: AgentState::Waiting,
            run_id: Some("run_a".into()),
            worktree_path: None,
            waiting_reason: Some("approval".into()),
            last_answer: None,
            unread: true,
            restarts: 0,
            nudged_at_ms: None,
            observed_seq: 0,
            last_activity_at_ms: None,
            revision: 1,
            created_at_ms: 0,
            updated_at_ms: 0,
            requirement_rev: 1,
            expected: None,
        }
    }

    #[test]
    fn overview_library_settings_and_attention_agree_on_the_same_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _) = crate::engine_tests::setup(&dir);
        let workspace = crate::engine_tests::WS;
        let project = missions.set_settings(workspace, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
        let waiting = waiting_agent();
        let finished = Agent {
            agent_id: "agent_2".into(),
            conversation_id: "cwc_b".into(),
            state: AgentState::Idle,
            waiting_reason: None,
            last_answer: Some("Exact result".into()),
            revision: 3,
            ..waiting.clone()
        };
        let agents = [waiting, finished];

        let overview = overview(&project, &agents, false);
        assert_eq!(overview["coordinatorConversationId"], "cwc_coord");
        assert_eq!(overview["summary"]["counts"]["waiting"], 1);
        assert_eq!(overview["threads"][0]["parentThreadId"], COORDINATOR_THREAD);
        assert_eq!(overview["tasks"][0]["state"], "waiting_on_you");
        assert_eq!(overview["tasks"][1]["assignmentId"], "agent_2");
        assert_eq!(overview["tasks"][1]["taskRevision"], 3);
        assert_eq!(overview["tasks"][1]["summary"], "Exact result");
        let state = public_state(&project, &agents, false);
        assert_eq!(state["project"]["settings"]["revision"], 1);
        assert_eq!(state["project"]["settings"]["nudgeAfterSeconds"], 120);
        assert!(state["project"]["settings"].get("maxParallel").is_none(), "B2-limita2: no agent limit in the settings");
        assert_eq!(library(&agents)["items"], json!([{
            "id": "result:agent_2", "label": "Tests", "kind": "result", "threadId": "agent_2",
            "conversationId": "cwc_b", "createdAt": "1970-01-01T00:00:00.000Z"
        }]));

        let attention = attention(&project, &agents, &|a| Some(format!("posted:{}", a.agent_id)), &|_| None);
        assert_eq!(attention["blocks"].as_array().unwrap().len(), 1);
        assert_eq!(attention["blocks"][0]["messageId"], "posted:agent_1");
        assert_eq!(attention["blocks"][0]["conversationId"], overview["coordinatorConversationId"]);
        assert_eq!(attention["materializationRevision"], state["revision"]);
    }

    fn approval(command: &str, cwd: &str) -> Vec<Value> {
        vec![
            json!({"seq": 3, "kind": "run.started", "runId": "run_a", "payload": {}}),
            json!({"seq": 7, "kind": "approval.requested", "runId": "run_a", "payload": {"approvalId": "ap_1", "scope": "command",
                "nativeRequest": {"harnessId": "claude-code", "method": "Bash", "commandPreview": command, "cwd": cwd}}}),
        ]
    }

    #[test]
    fn an_approval_card_is_classified_like_node() {
        let state = json!({"runId": "run_a", "pendingApprovalIds": ["ap_1"]});
        let same = |s: &str| s.to_owned();
        let (seq, card) = request_card(&approval("npm test", "/w/shop"), &state, "/w/shop", &same).unwrap();
        assert_eq!(seq, 7);
        assert_eq!(card, json!({"kind": "approval", "runId": "run_a", "approvalId": "ap_1", "scope": "command", "command": "npm test",
            "cwd": "/w/shop", "complete": true, "risk": "benign"}));
        let risk = |command: &str, cwd: &str| request_card(&approval(command, cwd), &state, "/w/shop", &same).unwrap().1["risk"].clone();
        assert_eq!(risk("rm -rf build", "/w/shop/src"), "risky");
        assert_eq!(risk("npm test", "/w/other"), "outside_project");
        assert_eq!(risk("npm test", "/w/shop/../other"), "outside_project");
        assert_eq!(risk("cat …", "/w/shop"), "unknown");
        let secret = |s: &str| s.replace("sk-123", "[REDACTED]");
        let (_, card) = request_card(&approval("curl -H sk-123", "/w/shop"), &state, "/w/shop", &secret).unwrap();
        assert_eq!((card["command"].as_str(), card["complete"].as_bool()), (Some("curl -H [REDACTED]"), Some(false)));
        assert!(request_card(&approval("npm test", "/w/shop"), &json!({"runId": "run_a", "pendingApprovalIds": []}), "/w/shop", &same).is_none(),
            "an answered approval has no card");
    }

    #[test]
    fn a_question_card_carries_its_choices_and_the_item_names_its_event() {
        let events = vec![json!({"seq": 9, "kind": "user_question.requested", "runId": "run_a", "payload": {"requestId": "q_1",
            "expiresAt": "2026-11-03T12:00:00.000Z",
            "questions": [{"id": "q", "prompt": "Which database?", "multiSelect": false, "allowOther": true,
                "options": [{"id": "a", "label": "SQLite"}, {"id": "b", "label": "Postgres", "description": "Server"}]}]}})];
        let state = json!({"runId": "run_a", "pendingUserQuestion": {"status": "waiting", "requestId": "q_1"}});
        let card = request_card(&events, &state, "/w", &|s: &str| s.to_owned()).unwrap();
        assert_eq!(card.1["kind"], "question");
        assert_eq!(card.1["questions"][0]["options"][1], json!({"id": "b", "label": "Postgres", "description": "Server"}));
        assert_eq!(card.1["complete"], true);
        let item = attention_item(&waiting_agent(), Some(&card));
        assert_eq!((item["requestRevision"].as_u64(), item["requestEventRef"].as_str()), (Some(9), Some("native-request:run_a:9")));
        assert_eq!(item["request"]["requestId"], "q_1");
        let plain = attention_item(&waiting_agent(), None);
        assert!(plain.get("request").is_none() && plain["requestRevision"] == 1);
        let answered = json!({"runId": "run_a", "pendingUserQuestion": {"status": "answered", "requestId": "q_1"}});
        assert!(request_card(&events, &answered, "/w", &|s: &str| s.to_owned()).is_none());
    }

    /// n10 V5: an MCP server's own form waits on the owner as its own kind,
    /// named by its server, so the coordinator never reads it as a question.
    #[test]
    fn n10_v5_an_mcp_form_waits_as_an_elicitation_named_by_its_server() {
        let events = vec![json!({"seq": 4, "kind": "user_question.requested", "runId": "run_a", "ts": "2026-11-15T16:00:00.000Z", "payload": {"requestId": "codex_elicitation_7",
            "questions": [{"id": "question_1", "prompt": "Which repository?", "options": []}],
            "elicitation": {"requestId": "codex_elicitation_7", "serverName": "github", "mode": "form", "message": "Which repository?", "fields": []}}})];
        let state = json!({"runId": "run_a", "pendingUserQuestion": {"status": "waiting", "requestId": "codex_elicitation_7"}});
        let (_, card) = request_card(&events, &state, "/w", &|s: &str| s.to_owned()).unwrap();
        assert_eq!((card["kind"].as_str(), card["serverName"].as_str(), card["mode"].as_str()), (Some("elicitation"), Some("github"), Some("form")));
        assert_eq!(card["requestedAt"], "2026-11-15T16:00:00.000Z");
        let mut plain = events.clone();
        plain[0]["payload"].as_object_mut().unwrap().remove("elicitation");
        assert_eq!(request_card(&plain, &state, "/w", &|s: &str| s.to_owned()).unwrap().1["kind"], "question");
    }

    /// 8 Nov 2026: an agent paused at its provider's usage limit read as
    /// "Waiting on you" (warning icon, a "needs your approval" sidebar card,
    /// an attention badge) although the owner had nothing to do: the run
    /// resumes by itself when the limit resets. It now reads as queued work.
    #[test]
    fn a_usage_limit_pause_is_queued_work_not_a_wait_for_the_owner() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _) = crate::engine_tests::setup(&dir);
        let project = missions.set_settings(crate::engine_tests::WS, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
        let paused = Agent { waiting_reason: Some("quota".into()), ..waiting_agent() };
        let asking = Agent { agent_id: "agent_2".into(), conversation_id: "cwc_b".into(), ..waiting_agent() };

        let card = summary(&project, &[paused.clone()], false);
        assert_eq!((card["waitingCount"].as_u64(), card["counts"]["waiting"].as_u64()), (Some(0), Some(0)));
        assert_eq!(card["waitingForLimit"], true, "nothing runs, the work waits for the limit");
        assert!(summary(&project, &[paused.clone()], true).get("waitingForLimit").is_none(), "the coordinator itself is working");
        assert!(summary(&project, &[asking.clone()], false).get("waitingForLimit").is_none());
        assert_eq!(card["counts"]["queued"], 1);
        assert!(card["oldestAttention"].is_null());

        let view = overview(&project, &[paused.clone(), asking.clone()], false);
        assert_eq!(view["tasks"][0]["state"], "queued");
        assert_eq!(view["tasks"][0]["waitingForLimit"], true, "its window says it waits for the limit");
        assert!(view["tasks"][1].get("waitingForLimit").is_none());
        assert_eq!(view["tasks"][0]["attentionItems"], json!([]));
        assert_eq!(view["threads"][0]["status"], "pending");
        assert_eq!(view["threads"][0]["attentionCount"], 0);
        assert_eq!(view["tasks"][1]["state"], "waiting_on_you", "an approval still waits for the owner");
        assert_eq!(view["threads"][1]["attentionCount"], 1);
        assert_eq!(view["summary"]["oldestAttention"]["conversationId"], "cwc_b");

        let blocks = attention(&project, &[paused, asking], &|a| Some(format!("posted:{}", a.agent_id)), &|_| None);
        assert_eq!(blocks["blocks"].as_array().unwrap().len(), 1);
        assert_eq!(blocks["blocks"][0]["messageId"], "posted:agent_2");
    }

    #[test]
    fn a_task_shows_the_model_its_agent_runs_on_not_the_coordinators() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _) = crate::engine_tests::setup(&dir);
        let mut project = missions.set_settings(crate::engine_tests::WS, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
        project.model_id = Some("codex:gpt-6-luna".into());
        project.settings.agent_targets.insert("agent_2".into(), json!({"selectedModelId": "codex:gpt-6-astra"}));
        let own = Agent { agent_id: "agent_2".into(), conversation_id: "cwc_b".into(), ..waiting_agent() };

        let view = overview(&project, &[waiting_agent(), own], false);
        assert_eq!(view["tasks"][0]["modelId"], "codex:gpt-6-luna", "no model of its own: the coordinator's");
        assert_eq!(view["tasks"][1]["modelId"], "codex:gpt-6-astra", "the model the coordinator gave it");
    }
}
