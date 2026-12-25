//! "Reia singură" (Maintainer, 16 Nov 2026, 20:37Z): background work the app's
//! restart stopped is picked up by the agent itself.
//!
//! A kept Claude Code process whose turn ended with background commands still
//! running (`run_in_background`) goes away with the app. Until this pass the
//! next app only said so ("Background work stopped when Codevalanche
//! restarted … Ask the agent to start it again", the parked ledger's
//! `process_ended` row) and the work waited for the owner. Now, once per
//! restart, each conversation whose background work ended that way gets ONE
//! new turn in the same CLI session (a normal user-message turn, resumed with
//! the conversation's own session like any next message), whose words are
//! the app's fact: which background commands stopped (their command text when
//! the run's journal has it) and since when, and that the agent checks what
//! they already produced and continues its task.
//!
//! NEVER for: work this app stopped for a reason of its own (account, sign-in,
//! setup, error: those keep their note and hint), a parking run the owner
//! stopped (its Stop is theirs), a conversation with a run that has not ended
//! (deferred to a later pass), a conversation someone already wrote to after
//! the restart, a conversation the owner deleted, or one the host vetoes (a
//! project agent the owner or the Coordinator stopped, closed or deleted).
//!
//! ONCE. The ledger record is marked (`mark_resume`) BEFORE the turn is
//! started, and the start's admission identity is fixed by the record, so a
//! second pass, a second restart or a crash between the two never starts a
//! second turn.
use super::{
    transitions::{fail, text},
    Admission, NativeRuntime, RunScope,
};
use crate::actors::parked::{NativeParkedLedger, StoppedByRestart, RESUME_STARTED};
use crate::{kernel::RunStatus, AgentContext, AgentResult};
use serde_json::{json, Value};
use std::sync::Arc;

/// 1.1.70 review #10, Astra #5: the level the run's CLI last took live
/// (`set_permission_mode` accepted), for the same CLI, replaces the one the
/// turn started with.
pub fn take_live_level(tool_input: &mut Value, live: Option<Value>) {
    let Some(live) = live else { return };
    let harness = tool_input["nativePermission"]["contractId"].as_str()
        .or_else(|| tool_input["modelChoice"]["harnessId"].as_str());
    if harness.is_some() && live["contractId"].as_str() == harness {
        tool_input["nativePermission"] = live;
    }
}

/// Whether a picked level allows no more than the one the turn was sent with.
/// A level that is not known counts as wider.
pub fn no_wider(sent: &Value, picked: &Value) -> bool {
    let full = |mode: &str| matches!(mode, "bypassPermissions" | ":danger-full-access" | "yolo");
    let rank = |mode: &str| match mode {
        "plan" | ":read-only" => Some(0),
        "default" | "manual" | "dontAsk" => Some(1),
        "acceptEdits" => Some(2),
        "auto" | ":workspace" => Some(3),
        _ => None,
    };
    let (sent_mode, picked_mode) = (text(&sent["value"]), text(&picked["value"]));
    if sent["contractId"].is_string() && sent["contractId"] != picked["contractId"] || full(picked_mode) && !full(sent_mode) {
        return false;
    }
    sent_mode == picked_mode || full(sent_mode)
        || rank(picked_mode).is_some_and(|picked| picked <= rank(sent_mode).unwrap_or(0))
}

/// Marks the tool input of the app's resume turn (server-owned: the tool
/// input of a public request never carries it, see `controls::request_tool`).
pub const INPUT_FIELD: &str = "restartResumeTurn";
/// The settings of the conversation's last run the resume turn runs with.
const CARRIED_TOOL_INPUT_FIELDS: [&str; 7] = [
    "workspaceRoot",
    "selectedModelId",
    "modelChoice",
    "reasoningEffort",
    "nativePermission",
    "nativeParameter",
    "executionContext",
];
/// At most this many earlier runs of the conversation are searched for the
/// command text of a stopped task.
const COMMAND_SEARCH_RUNS: usize = 6;
const COMMAND_MAX_CHARS: usize = 400;

/// One background command the restart stopped, as the agent is told it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StoppedCommand {
    /// The command text, when the run's journal has it.
    pub command: Option<String>,
    /// What the CLI called it (its description), when known.
    pub description: Option<String>,
    /// When the app first saw it running (ISO time), when known.
    pub started_at: Option<String>,
}

/// Whether a tool input is the app's resume turn.
pub fn is_restart_resume_input(input: &Value) -> bool {
    input.is_object() && input[INPUT_FIELD] == true
}

/// What the restart resume reads of each listed run (28 Nov 2026). At every start it copied
/// every run's whole projection (tool output included) to read these five fields; they are now
/// taken from each state as the store lends it. An unrecognized run status is
/// kept as absent, so it cannot qualify as a known or terminal status.
struct ListedTurn {
    run_id: Option<String>,
    workspace_id: Option<String>,
    conversation_id: Option<String>,
    started_at: String,
    status: Option<RunStatus>,
}
impl ListedTurn {
    fn of(state: &Value) -> Self {
        let field = |value: &Value| value.as_str().map(str::to_owned);
        Self {
            run_id: field(&state["runId"]),
            workspace_id: field(&state["workspace"]["id"]),
            conversation_id: field(&state["workspace"]["conversationId"]),
            started_at: text(&state["startedAt"]).to_owned(),
            status: RunStatus::read(state),
        }
    }
    fn id(&self) -> &str {
        self.run_id.as_deref().unwrap_or("")
    }
    /// As `transitions::ended` answers on the state.
    fn ended(&self) -> bool {
        self.status.is_some_and(RunStatus::is_terminal)
    }
    fn of_conversation(&self, workspace: &str, conversation: &str) -> bool {
        self.workspace_id.as_deref() == Some(workspace) && self.conversation_id.as_deref() == Some(conversation)
    }
}

fn has_later_conversation_run(
    runs: &[ListedTurn],
    source: &str,
    workspace: &str,
    conversation: &str,
) -> bool {
    // The store lists starts in journal order. A startup sweep's time says
    // when it noticed the old process was gone, not when the owner moved on.
    runs.iter()
        .skip_while(|run| run.run_id.as_deref() != Some(source))
        .skip(1)
        .any(|run| run.of_conversation(workspace, conversation))
}

fn resume_admission_refusal(result: AgentResult<Admission>) -> String {
    match result {
        Err(error) if matches!(error.code.as_str(), "conversation_moved_on" | "stopped_by_owner") => {
            error.code
        }
        Err(error) => format!("refused:{}", error.code),
        Ok(_) => "refused".into(),
    }
}

fn bounded(value: &str, max: usize) -> String {
    let value = value.trim();
    if value.chars().count() <= max {
        return value.to_owned();
    }
    format!("{}…", value.chars().take(max).collect::<String>())
}

/// The resume turn's words: the app's fact, then what the agent does.
pub fn resume_prompt(commands: &[StoppedCommand], task_count: u64, stopped_at: Option<&str>) -> String {
    let count = task_count.max(commands.len() as u64).max(1);
    let mut lines = vec![format!(
        "[Codevalanche] The app was closed and started again{}. Closing it stopped {} you had left running in the background in this conversation; {} no longer running and will not report back. Nobody stopped {} on purpose, and the owner has not written anything since.",
        stopped_at.map(|at| format!(" (restarted at {at})")).unwrap_or_default(),
        if count == 1 { "the command".to_owned() } else { format!("the {count} commands") },
        if count == 1 { "it is" } else { "they are" },
        if count == 1 { "it" } else { "them" },
    )];
    let known: Vec<&StoppedCommand> = commands.iter().filter(|c| c.command.is_some() || c.description.is_some()).collect();
    if known.is_empty() {
        lines.push("The app does not know the exact command text; it is in your earlier messages above.".into());
    } else {
        lines.push("What stopped:".into());
        for c in known {
            let mut line = match (&c.command, &c.description) {
                (Some(command), Some(description)) if description.trim() != command.trim() => format!("- `{command}` ({description})"),
                (Some(command), _) => format!("- `{command}`"),
                (None, Some(description)) => format!("- {description}"),
                (None, None) => continue,
            };
            if let Some(at) = &c.started_at {
                line.push_str(&format!(", running since {at}"));
            }
            lines.push(line);
        }
    }
    lines.push(
        "Check what it already produced (files, output, state) so nothing is done twice, then continue your task from where it stopped: start again whatever is still needed (in the background if it is long), and finish the task as you would have. Only say you are done when the whole task is done."
            .into(),
    );
    lines.join("\n")
}

/// What one record of the pass came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumeOutcome {
    pub conversation_id: String,
    pub workspace_id: String,
    /// `started`, `deferred` (a run of the conversation has not ended; asked
    /// again next pass) or why nothing starts (written once, final).
    pub outcome: String,
    pub run_id: Option<String>,
}

/// The tenants and identity the pass may act as, and the host's veto.
pub struct ResumeScope<'a> {
    pub base: &'a codevalanche_projects::ProjectsContext,
    pub tenants: &'a [String],
    /// True when the host says this conversation must not be resumed (a
    /// project agent stopped, closed or deleted by the owner or the
    /// Coordinator). Asked before anything starts.
    pub veto: &'a dyn Fn(&str, &str) -> bool,
    /// The host's veto for a run the app's closing interrupted mid-turn
    /// (workspace, conversation, interrupted run): true leaves it to the
    /// owner. `None`: interrupted runs are not resumed at all.
    pub interrupted_veto: Option<&'a dyn Fn(&str, &str, &str) -> bool>,
}

/// Every object a journal event holds, with JSON written as text parsed.
fn walk<'a>(value: &'a Value, out: &mut Vec<Value>, depth: usize) {
    if depth > 12 {
        return;
    }
    match value {
        Value::Object(map) => {
            out.push(value.clone());
            for child in map.values() {
                walk(child, out, depth + 1);
            }
        }
        Value::Array(items) => {
            for child in items {
                walk(child, out, depth + 1);
            }
        }
        Value::String(s) if (s.contains("run_in_background") || s.contains("task_started") || s.contains("\"tool_use\"")) && s.trim_start().starts_with('{') => {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                walk(&parsed, out, depth + 1);
            }
        }
        _ => {}
    }
}

/// The background commands in a run's journal: each Bash `tool_use` with
/// `run_in_background`, by its tool-use id, and each `task_started` frame's
/// task id → tool-use id and description.
fn background_commands(events: &[Value]) -> (Vec<(String, String, Option<String>)>, Vec<(String, String, Option<String>)>) {
    let mut objects = Vec::new();
    for event in events {
        walk(&event["payload"], &mut objects, 0);
    }
    let mut uses = Vec::new();
    let mut started = Vec::new();
    for o in objects {
        if o["type"] == "tool_use" && o["input"]["run_in_background"] == true {
            if let (Some(id), Some(command)) = (o["id"].as_str(), o["input"]["command"].as_str()) {
                let description = o["input"]["description"].as_str().map(str::to_owned);
                if !uses.iter().any(|(u, _, _): &(String, String, Option<String>)| u == id) {
                    uses.push((id.to_owned(), command.to_owned(), description));
                }
            }
        }
        if o["type"] == "system" && o["subtype"] == "task_started" {
            if let Some(task) = o["task_id"].as_str() {
                let tool_use = o["tool_use_id"].as_str().unwrap_or("").to_owned();
                if !started.iter().any(|(t, _, _): &(String, String, Option<String>)| t == task) {
                    started.push((task.to_owned(), tool_use, o["description"].as_str().map(str::to_owned)));
                }
            }
        }
    }
    (uses, started)
}

impl NativeRuntime {
    /// The admission gate and transition lock are already held. Read the
    /// durable index again before a new reservation, including ended turns.
    pub(super) fn assert_restart_resume_source_current(
        &self,
        scope: &RunScope,
        source: &str,
    ) -> AgentResult<()> {
        // 28 Nov 2026: one borrowed pass in journal order; only the source run's state is copied.
        // Same two questions as `has_later_conversation_run` asks of a copied list.
        let mut found: Option<Value> = None;
        let mut later = false;
        self.store.for_each_listed_run_header(|state| {
            if found.is_none() {
                if state["runId"] == source {
                    found = Some(state.clone());
                }
                return;
            }
            later |= state["workspace"]["id"] == scope.workspace_id.as_str()
                && state["workspace"]["conversationId"] == scope.conversation_id.as_str();
        })?;
        let source_state = found
            .filter(|state| super::workspace::same_scope(state, scope))
            .ok_or_else(|| fail("run_unknown"))?;
        if later || source_state["recovery"]["handoffRunId"].is_string() {
            return Err(fail("conversation_moved_on"));
        }
        if RunStatus::read(&source_state) == Some(RunStatus::Cancelled) || source_state["cancelRequested"] == true {
            return Err(fail("stopped_by_owner"));
        }
        Ok(())
    }

    /// The commands of `work` as the conversation's journal names them.
    fn stopped_commands(&self, work: &StoppedByRestart, conversation_runs: &[String]) -> Vec<StoppedCommand> {
        let mut uses = Vec::new();
        let mut started = Vec::new();
        for run in conversation_runs.iter().take(COMMAND_SEARCH_RUNS) {
            if let Ok(events) = self.store.read_run(run) {
                let (u, s) = background_commands(&events);
                uses.extend(u);
                started.extend(s);
            }
        }
        let mut commands = Vec::new();
        for task in &work.tasks {
            let begun = started.iter().find(|(id, _, _)| *id == task.id);
            let used = begun.and_then(|(_, tool_use, _)| uses.iter().find(|(id, _, _)| id == tool_use));
            commands.push(StoppedCommand {
                command: used.map(|(_, c, _)| bounded(c, COMMAND_MAX_CHARS)),
                description: used
                    .and_then(|(_, _, d)| d.clone())
                    .or_else(|| begun.and_then(|(_, _, d)| d.clone()))
                    .map(|d| bounded(&d, 200)),
                started_at: Some(task.started_at.clone()).filter(|s| !s.is_empty()),
            });
        }
        // An older record names no tasks: the parking run's own background
        // commands are the best the app knows.
        if commands.is_empty() {
            if let Some(run) = conversation_runs.iter().find(|r| **r == work.run_id) {
                if let Ok(events) = self.store.read_run(run) {
                    let (u, _) = background_commands(&events);
                    for (_, command, description) in u.into_iter().rev().take(work.task_count as usize).rev() {
                        commands.push(StoppedCommand {
                            command: Some(bounded(&command, COMMAND_MAX_CHARS)),
                            description: description.map(|d| bounded(&d, 200)),
                            started_at: Some(work.parked_at.clone()).filter(|s| !s.is_empty()),
                        });
                    }
                }
            }
        }
        commands
    }

    /// One pass over the parked ledger (see the module). Returns what each
    /// conversation came to; `deferred` ones are asked again next pass.
    pub fn resume_work_stopped_by_restart(
        self: &Arc<Self>,
        ledger: &NativeParkedLedger,
        scope: &ResumeScope<'_>,
    ) -> AgentResult<Vec<ResumeOutcome>> {
        // The records of the previous process are written `dropped` first, so
        // the cut-off below is this process's own time.
        let _ = ledger.sweep();
        let stopped = ledger.stopped_by_restart()?;
        let mut outcomes = Vec::new();
        let mut seen = std::collections::HashSet::new();
        // 28 Nov 2026: one pass over the states as the store lends them. Five fields of every
        // run are kept (`ListedTurn`); a whole state is copied only for a run still marked
        // running with nothing pending, the few a received send may have to be resumed for.
        let mut runs: Vec<ListedTurn> = Vec::new();
        let mut received: Vec<Value> = Vec::new();
        self.store.for_each_listed_run_header(|state| {
            let run = ListedTurn::of(state);
            let status = run.status;
            runs.push(run);
            if status != Some(RunStatus::Running) || state["cancelRequested"] == true
                || state["pendingApprovalIds"].as_array().is_some_and(|ids| !ids.is_empty())
                || state["pendingUserQuestion"]["status"] == "waiting" {
                return;
            }
            received.push(state.clone());
        })?;
        for state in &received {
            match self.resume_received_send(scope, state) {
                Ok(Some(outcome)) => outcomes.push(outcome),
                Ok(None) => {}
                Err(error) => super::run_trace::trace(text(&state["runId"]), "send_restart_read_failed", json!({"code": error.code})),
            }
        }
        for work in &stopped {
            let key = (work.workspace_id.clone(), work.conversation_id.clone());
            let group: Vec<&StoppedByRestart> =
                stopped.iter().filter(|w| w.workspace_id == key.0 && w.conversation_id == key.1).collect();
            if !seen.insert(key.clone()) {
                continue;
            }
            let outcome = self.resume_one(ledger, scope, work, &runs);
            let final_outcome = outcome.outcome != "deferred";
            if final_outcome {
                // The other records of the same conversation are settled with
                // the newest one: one turn per conversation per restart.
                for other in group.iter().filter(|w| w.session_id != work.session_id) {
                    let _ = ledger.mark_resume(&other.session_id, "superseded", outcome.run_id.as_deref());
                }
            }
            super::run_trace::trace(
                &work.run_id,
                "background_work_restart_resume",
                json!({"outcome":outcome.outcome,"resumeRunId":outcome.run_id,"taskCount":work.task_count}),
            );
            outcomes.push(outcome);
        }
        // The turns the app's closing cut in the middle (no parked record).
        if let Some(veto) = scope.interrupted_veto {
            outcomes.extend(self.resume_interrupted_turns(ledger, scope, veto, &runs, &stopped));
        }
        Ok(outcomes)
    }

    fn resume_one(
        self: &Arc<Self>,
        ledger: &NativeParkedLedger,
        scope: &ResumeScope<'_>,
        work: &StoppedByRestart,
        runs: &[ListedTurn],
    ) -> ResumeOutcome {
        let done = |outcome: &str, run_id: Option<String>| ResumeOutcome {
            conversation_id: work.conversation_id.clone(),
            workspace_id: work.workspace_id.clone(),
            outcome: outcome.into(),
            run_id,
        };
        let settle = |outcome: &str| {
            let _ = ledger.mark_resume(&work.session_id, outcome, None);
            done(outcome, None)
        };
        // The conversation's runs, newest first.
        let mut of_conversation: Vec<(String, String, bool)> = runs
            .iter()
            .filter_map(|run| {
                run.of_conversation(&work.workspace_id, &work.conversation_id)
                    .then(|| (run.id().to_owned(), run.started_at.clone(), run.ended()))
            })
            .collect();
        of_conversation.sort_by(|a, b| b.1.cmp(&a.1));
        if of_conversation.iter().any(|(_, _, ended)| !ended) {
            return done("deferred", None);
        }
        if has_later_conversation_run(runs, &work.run_id, &work.workspace_id, &work.conversation_id) {
            return settle("conversation_moved_on");
        }
        let Ok(events) = self.store.read_run(&work.run_id) else {
            return settle("run_unknown");
        };
        let Ok(state) = self.state_unchecked(&work.run_id) else {
            return settle("run_unknown");
        };
        let view = state.logic_view();
        if RunStatus::read(view) == Some(RunStatus::Cancelled) || view["cancelRequested"] == true {
            return settle("stopped_by_owner");
        }
        let started = events.iter().find(|e| e["kind"] == "run.started").map(|e| e["payload"].clone());
        let previous_input = events
            .iter()
            .rev()
            .find(|e| e["kind"] == "tool.requested" && e["payload"]["capabilityId"] == "external_agent.run")
            .map(|e| e["payload"]["input"].clone())
            .filter(Value::is_object);
        let (Some(started), Some(previous_input)) = (started, previous_input) else {
            return settle("run_unreadable");
        };
        let workspace = &started["workspace"];
        let actor = text(&started["actor"]["id"]).to_owned();
        if text(&workspace["id"]).is_empty() || text(&workspace["rootRef"]).is_empty() || actor.is_empty() {
            return settle("run_unreadable");
        }
        if (scope.veto)(&work.workspace_id, &work.conversation_id) {
            return settle("declined_by_host");
        }
        // The tenant the run is this owner's in (the same check every run route applies).
        let Some(mut ctx) = scope.tenants.iter().find_map(|tenant| {
            let mut projects = scope.base.clone();
            projects.tenant_id = tenant.clone();
            projects.owner_id = actor.clone();
            projects.now = self.clock.now();
            let ctx = AgentContext {
                projects,
                request_id: crate::http::runs::completion::generated_request_id("req_restart_resume"),
                now: self.clock.now(),
            };
            self.authorize_state(&ctx, view).ok().map(|_| ctx)
        }) else {
            return settle("not_authorized");
        };
        let commands = self.stopped_commands(work, &of_conversation.iter().map(|(id, _, _)| id.clone()).collect::<Vec<_>>());
        let prompt = resume_prompt(&commands, work.task_count, work.stopped_at.as_deref());
        // Marked before anything starts: never a second turn.
        match ledger.mark_resume(&work.session_id, RESUME_STARTED, None) {
            Ok(true) => {}
            Ok(false) => return done("already_settled", None),
            Err(_) => return done("deferred", None),
        }
        let mut tool_input = json!({});
        for field in CARRIED_TOOL_INPUT_FIELDS {
            if let Some(value) = previous_input.get(field) {
                tool_input[field] = value.clone();
            }
        }
        // 1.1.70.3 Astra #5: the level the person set while it worked, as
        // the interrupted path keeps it.
        take_live_level(&mut tool_input, ledger.live_permission(&work.run_id).ok().flatten());
        ctx.request_id = self.store.allocate_id("req_restart_resume_start").unwrap_or_else(|_| "req_restart_resume_start".into());
        // The record fixes the admission identity: a start replayed after a
        // crash answers the run it already admitted, never a second one.
        let digest = codevalanche_agent_control::sha256_text(&format!("{}\0{}", work.session_id, work.run_id));
        let key = format!("restart-resume:{}", &digest[..32]);
        let mut action = json!({"action":"start_run","admissionKey":key,"serverRunId":format!("run_restart_resume_{}", &digest[..24]),"acceptedPrompt":prompt,"actor":{"id":actor,"kind":"local_user"},"workspace":{"id":workspace["id"],"rootRef":workspace["rootRef"],"conversationId":workspace.get("conversationId").cloned().unwrap_or(Value::Null)},"goal":null});
        if let Some(engine) = started.get("engine").filter(|e| !e.is_null()) {
            action["engine"] = engine.clone();
        }
        let run_id = match self.admit_restart_resume(&ctx, &action, &work.run_id) {
            Ok(admitted) if !admitted.run_id.trim().is_empty() => admitted.run_id,
            refused => {
                let outcome = resume_admission_refusal(refused);
                let _ = ledger.update_resume(&work.session_id, Some(&outcome), None);
                return done(&outcome, None);
            }
        };
        let _ = ledger.update_resume(&work.session_id, None, Some(&run_id));
        tool_input["prompt"] = json!(prompt);
        tool_input["displayPrompt"] = json!(prompt);
        tool_input[INPUT_FIELD] = json!(true);
        ctx.request_id = self.store.allocate_id("req_restart_resume_tool").unwrap_or_else(|_| "req_restart_resume_tool".into());
        let tool = json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":format!("restart_resume_external_{run_id}"),"toolInput":tool_input});
        if self.request_tool_with_harness_fallback(&ctx, &run_id, &tool, false, Some(&work.run_id)).is_err() {
            // No run is left running that nothing will ever drive.
            ctx.request_id = self.store.allocate_id("req_restart_resume_reap").unwrap_or_else(|_| "req_restart_resume_reap".into());
            let _ = self.api_action(&ctx, &run_id, &json!({"action":"finish_run","reason":"codevalanche_desktop_restart_resume_not_dispatched"}));
            let _ = ledger.update_resume(&work.session_id, Some("not_dispatched"), None);
            return done("not_dispatched", Some(run_id));
        }
        ctx.request_id = self.store.allocate_id("req_restart_resume_run").unwrap_or_else(|_| "req_restart_resume_run".into());
        // Admits the execution; the provider work goes on detached, as any turn's.
        // 1.1.70.3 Astra #10: a turn that could not start is not reported started.
        if self.execute(&ctx, &run_id).is_err() {
            ctx.request_id = self.store.allocate_id("req_restart_resume_reap").unwrap_or_else(|_| "req_restart_resume_reap".into());
            let _ = self.api_action(&ctx, &run_id, &json!({"action":"finish_run","reason":"codevalanche_desktop_restart_resume_not_executed"}));
            let _ = ledger.update_resume(&work.session_id, Some("not_executed"), None);
            return done("not_executed", Some(run_id));
        }
        done(RESUME_STARTED, Some(run_id))
    }
}


// ---------------------------------------------------------------------------
// A turn the app's closing cut in the middle.
//
// When the app closes while the agent is still INSIDE its turn (waiting on a
// background command with `sleep` or BashOutput, or running a command in the
// turn itself), the CLI never parks: the parked ledger has no record. At the
// next start the startup reconciliation (or any read) writes the run
// `interrupted` ("Codevalanche restarted while the external agent was
// running."), and the run waited for the owner's Continue. The same pass now
// gives such a conversation ONE normal turn that says the app was closed and
// started again during the turn, names what the agent was running (its last
// tool use and its background commands, from the run's journal) and asks it
// to check what was produced and continue. The interrupted run is closed as
// "continued in a new run" (its Continue / Verify / Repeat / Stop row goes).
//
// Only a run interrupted BY THIS PROCESS (its interruption written with this
// runtime's instance) whose tool was started by ANOTHER instance (the previous
// app process): never a cut of this process's own, never one written before
// this start. Never when a stop was ever asked for it, when it is not its
// conversation's newest run (someone wrote since), when a recovery choice was
// already made, or when the host vetoes it. The decision is written once
// (`NativeParkedLedger::mark_interrupted_resume`) BEFORE anything starts, and
// the admission identity is fixed by the interrupted run.
// ---------------------------------------------------------------------------

/// The error code the reconciliation writes on a turn the restart cut.
const RESTART_INTERRUPTION: &str = "external_agent_interrupted_by_runtime_restart";

/// The words of the resume turn for a turn the app's closing cut: the app's
/// fact, what the agent was running, then what the agent does.
pub fn interrupted_prompt(doing: Option<&str>, background: &[StoppedCommand], restarted_at: Option<&str>) -> String {
    let mut lines = vec![format!(
        "[Codevalanche] The app was closed and started again{} while you were in the middle of this turn. Closing it ended your turn and stopped every command it was running, including any you had left running in the background: none of them is running now or will report back. Nobody stopped you on purpose, and the owner has not written anything since.",
        restarted_at.map(|at| format!(" (restarted at {at})")).unwrap_or_default(),
    )];
    match doing {
        Some(doing) => lines.push(format!("When the app closed you were running: {doing}")),
        None => lines.push("The app does not know exactly what you were running when it closed; it is in your earlier messages above.".into()),
    }
    let known: Vec<&StoppedCommand> = background.iter().filter(|c| c.command.is_some() || c.description.is_some()).collect();
    if !known.is_empty() {
        lines.push("Commands you had started in the background:".into());
        for c in known {
            let mut line = match (&c.command, &c.description) {
                (Some(command), Some(description)) if description.trim() != command.trim() => format!("- `{command}` ({description})"),
                (Some(command), _) => format!("- `{command}`"),
                (None, Some(description)) => format!("- {description}"),
                (None, None) => continue,
            };
            if let Some(at) = &c.started_at {
                line.push_str(&format!(", running since {at}"));
            }
            lines.push(line);
        }
    }
    lines.push(
        "Check what was already produced (files, output, state) so nothing is done twice, then continue your task from where it stopped: start again whatever is still needed (in the background if it is long), and finish the task as you would have. Only say you are done when the whole task is done."
            .into(),
    );
    lines.join("\n")
}

/// Every `tool_use` of a run's journal, in order, once each: (id, name, input).
fn tool_uses(events: &[Value]) -> Vec<(String, String, Value)> {
    let mut objects = Vec::new();
    for event in events {
        walk(&event["payload"], &mut objects, 0);
    }
    let mut uses: Vec<(String, String, Value)> = Vec::new();
    for o in objects {
        if o["type"] != "tool_use" {
            continue;
        }
        let (Some(id), Some(name)) = (o["id"].as_str(), o["name"].as_str()) else {
            continue;
        };
        if !uses.iter().any(|(u, _, _)| u == id) {
            uses.push((id.to_owned(), name.to_owned(), o["input"].clone()));
        }
    }
    uses
}

/// One tool use as the agent is told it.
fn describe_tool_use(name: &str, input: &Value) -> String {
    let text_of = |key: &str| input[key].as_str().map(str::trim).filter(|s| !s.is_empty());
    if let Some(command) = text_of("command") {
        let mut line = format!("`{}`", bounded(command, COMMAND_MAX_CHARS));
        if let Some(description) = text_of("description").filter(|d| *d != command) {
            line.push_str(&format!(" ({})", bounded(description, 200)));
        }
        if input["run_in_background"] == true {
            line.push_str(" (in the background)");
        }
        return line;
    }
    for key in ["file_path", "path", "notebook_path", "url", "pattern"] {
        if let Some(target) = text_of(key) {
            return format!("{name} {}", bounded(target, 300));
        }
    }
    for key in ["bash_id", "shell_id", "task_id"] {
        if let Some(id) = text_of(key) {
            return format!("{name} (reading background command {})", bounded(id, 120));
        }
    }
    bounded(name, 120)
}

impl NativeRuntime {
    /// SOL-24n 0017 (t22 restart, three messages at the queue for 180 s): an
    /// interrupted run that only waits for the person's Continue / Verify /
    /// Repeat / Stop does not hold its conversation's queue. A message the
    /// person sends there already replaces it (`stop_replaced_interrupted_runs`);
    /// the messages they queued behind it are the same words, sent earlier.
    /// RETIRED HERE: it counted as a run still going, and after a restart the
    /// queue waited for it without a word, for good.
    /// It still holds the queue while the restart pass may resume it (a turn
    /// this restart cut, not yet decided), and while a choice for it is carried.
    pub(super) fn interrupted_left_for_queue(&self, state: &Value) -> bool {
        let run_id = text(&state["runId"]);
        if RunStatus::read(state) != Some(RunStatus::Interrupted)
            || !state["recovery"].is_object()
            || state["recovery"]["handoffRunId"].as_str().is_some_and(|h| !h.is_empty())
            || crate::http::runs::recover::choice_in_flight(run_id)
        {
            return false;
        }
        let Some(ledger) = crate::actors::parked::process_ledger() else {
            return true;
        };
        match ledger.interrupted_resume(run_id) {
            Ok(Some(_)) => return true,
            Ok(None) => {}
            Err(_) => return false,
        }
        if self.interrupted_skip.lock().is_ok_and(|skip| skip.contains(run_id)) {
            return true;
        }
        match self.store.read_run(run_id) {
            Ok(events) => !self.interrupted_by_this_restart(state, &events),
            Err(_) => false,
        }
    }

    /// Whether `state` is a turn the previous app process was running when
    /// it went away, and this process found it so (see above).
    fn interrupted_by_this_restart(&self, state: &Value, events: &[Value]) -> bool {
        if events.first().is_some_and(|e| e["payload"]["sendAdmissionKey"].is_string())
            && state["recovery"]["uncertainToolCallId"] == format!("external_{}", text(&state["runId"])) {
            return false;
        }
        let recovery = &state["recovery"];
        if RunStatus::read(state) != Some(RunStatus::Interrupted)
            || !recovery.is_object()
            || !recovery["lastDecision"].is_null()
            || recovery["handoffRunId"].as_str().is_some_and(|h| !h.is_empty())
            || state["cancelRequested"] == true
            || events.iter().any(|e| e["kind"] == "run.cancel.requested")
            // SOL-24n 0008: a turn cut while its question waited goes on with the
            // person's answer, never with a resume that skips the question.
            || state["pendingUserQuestion"]["status"] == "waiting"
            // An answer still on its way is what this turn goes on with.
            || self.answer_kept(text(&state["runId"]))
        {
            return false;
        }
        let Some(tool) = recovery["uncertainToolCallId"].as_str().filter(|t| !t.is_empty()) else {
            return false;
        };
        let native = state["toolCalls"].as_array().into_iter().flatten().any(|t| {
            t["toolCallId"] == tool && t["capabilityId"] == "external_agent.run" && t["providerId"] == "external-agent"
        });
        let of_tool = |kind: &str| events.iter().rev().find(|e| e["kind"] == kind && e["payload"]["toolCallId"] == tool);
        if of_tool("tool.requested").is_some_and(|event| is_restart_resume_input(&event["payload"]["input"])) {
            return false;
        }
        let cut_here = of_tool("tool.failed").is_some_and(|e| {
            e["payload"]["error"]["code"] == RESTART_INTERRUPTION
                && e["payload"]["operation"]["runtimeInstanceId"] == self.runtime_id.as_str()
        });
        let started_elsewhere = of_tool("tool.started").is_some_and(|e| {
            e["payload"]["operation"]["runtimeInstanceId"].as_str().is_some_and(|id| !id.is_empty() && id != self.runtime_id)
        });
        native && cut_here && started_elsewhere
    }

    /// The interrupted-turn part of the pass. Each conversation whose newest
    /// run is a turn this restart cut gets at most one resume turn, ever.
    fn resume_interrupted_turns(
        self: &Arc<Self>,
        ledger: &NativeParkedLedger,
        scope: &ResumeScope<'_>,
        veto: &dyn Fn(&str, &str, &str) -> bool,
        runs: &[ListedTurn],
        stopped: &[StoppedByRestart],
    ) -> Vec<ResumeOutcome> {
        // (workspace, conversation) -> its runs (id, startedAt, status).
        let mut conversations: std::collections::BTreeMap<(String, String), Vec<(String, String, Option<RunStatus>)>> = Default::default();
        for run in runs {
            let (workspace, conversation) =
                (run.workspace_id.as_deref().unwrap_or(""), run.conversation_id.as_deref().unwrap_or(""));
            if workspace.is_empty() || conversation.is_empty() {
                continue;
            }
            conversations.entry((workspace.to_owned(), conversation.to_owned())).or_default().push((
                run.id().to_owned(),
                run.started_at.clone(),
                run.status,
            ));
        }
        let mut outcomes = Vec::new();
        for ((workspace, conversation), mut of_conversation) in conversations {
            of_conversation.sort_by(|a, b| b.1.cmp(&a.1));
            let (run_id, _, status) = &of_conversation[0];
            if *status != Some(RunStatus::Interrupted) || self.interrupted_skip.lock().map_or(true, |skip| skip.contains(run_id)) {
                continue;
            }
            // Already decided (this restart or an earlier one).
            match ledger.interrupted_resume(run_id) {
                Ok(None) => {}
                Ok(Some(_)) => {
                    if let Ok(mut skip) = self.interrupted_skip.lock() {
                        skip.insert(run_id.clone());
                    }
                    continue;
                }
                Err(_) => continue,
            }
            let (Ok(events), Ok(state)) = (self.store.read_run(run_id), self.state_unchecked(run_id)) else {
                continue;
            };
            let state = state.logic_view().clone();
            if !self.interrupted_by_this_restart(&state, &events) {
                // Fixed facts of its journal: never asked again in this process.
                if let Ok(mut skip) = self.interrupted_skip.lock() {
                    skip.insert(run_id.clone());
                }
                continue;
            }
            let done = |outcome: &str, run: Option<String>| ResumeOutcome {
                conversation_id: conversation.clone(),
                workspace_id: workspace.clone(),
                outcome: outcome.into(),
                run_id: run,
            };
            // Another run of the conversation has not ended: asked next pass.
            if of_conversation[1..].iter().any(|(_, _, status)| {
                *status != Some(RunStatus::Interrupted) && !status.is_some_and(RunStatus::is_terminal)
            }) {
                outcomes.push(done("deferred", None));
                continue;
            }
            let ids: Vec<String> = of_conversation.iter().map(|(id, _, _)| id.clone()).collect();
            let parked: Vec<&StoppedByRestart> =
                stopped.iter().filter(|w| w.workspace_id == workspace && w.conversation_id == conversation).collect();
            let outcome = self.resume_interrupted_one(ledger, scope, veto, run_id, &state, &events, &ids, &parked, done);
            super::run_trace::trace(
                run_id,
                "interrupted_turn_restart_resume",
                json!({"outcome":outcome.outcome,"resumeRunId":outcome.run_id}),
            );
            outcomes.push(outcome);
        }
        outcomes
    }

    #[allow(clippy::too_many_arguments)]
    fn resume_interrupted_one(
        self: &Arc<Self>,
        ledger: &NativeParkedLedger,
        scope: &ResumeScope<'_>,
        veto: &dyn Fn(&str, &str, &str) -> bool,
        run_id: &str,
        state: &Value,
        events: &[Value],
        conversation_runs: &[String],
        parked: &[&StoppedByRestart],
        done: impl Fn(&str, Option<String>) -> ResumeOutcome,
    ) -> ResumeOutcome {
        let settle = |outcome: &str| {
            let _ = ledger.mark_interrupted_resume(run_id, outcome, None);
            done(outcome, None)
        };
        let (workspace_id, conversation_id) = (text(&state["workspace"]["id"]).to_owned(), text(&state["workspace"]["conversationId"]).to_owned());
        let uncertain = text(&state["recovery"]["uncertainToolCallId"]).to_owned();
        let started = events.iter().find(|e| e["kind"] == "run.started").map(|e| e["payload"].clone());
        let previous_input = events
            .iter()
            .find(|e| e["kind"] == "tool.requested" && e["payload"]["toolCallId"] == uncertain.as_str())
            .map(|e| e["payload"]["input"].clone())
            .filter(Value::is_object);
        let (Some(started), Some(previous_input)) = (started, previous_input) else {
            return settle("run_unreadable");
        };
        let workspace = &started["workspace"];
        let actor = text(&started["actor"]["id"]).to_owned();
        if text(&workspace["id"]).is_empty() || text(&workspace["rootRef"]).is_empty() || actor.is_empty() {
            return settle("run_unreadable");
        }
        if veto(&workspace_id, &conversation_id, run_id) {
            return settle("declined_by_host");
        }
        let Some(mut ctx) = scope.tenants.iter().find_map(|tenant| {
            let mut projects = scope.base.clone();
            projects.tenant_id = tenant.clone();
            projects.owner_id = actor.clone();
            projects.now = self.clock.now();
            let ctx = AgentContext {
                projects,
                request_id: crate::http::runs::completion::generated_request_id("req_restart_resume"),
                now: self.clock.now(),
            };
            self.authorize_state(&ctx, state).ok().map(|_| ctx)
        }) else {
            return settle("not_authorized");
        };
        // What it was running when the app closed, and its background commands.
        let uses = tool_uses(events);
        let doing = uses.last().map(|(_, name, input)| describe_tool_use(name, input));
        let mut background: Vec<StoppedCommand> = background_commands(events)
            .0
            .into_iter()
            .map(|(_, command, description)| StoppedCommand {
                command: Some(bounded(&command, COMMAND_MAX_CHARS)),
                description: description.map(|d| bounded(&d, 200)),
                started_at: None,
            })
            .collect();
        for work in parked {
            for command in self.stopped_commands(work, conversation_runs) {
                if !background.iter().any(|c| c.command.is_some() && c.command == command.command) {
                    background.push(command);
                }
            }
        }
        let restarted_at = state["recovery"]["interruptedAt"].as_str().filter(|s| !s.is_empty());
        let prompt = interrupted_prompt(doing.as_deref(), &background, restarted_at);
        // Marked before anything starts: never a second turn.
        match ledger.mark_interrupted_resume(run_id, RESUME_STARTED, None) {
            Ok(true) => {}
            Ok(false) => return done("already_settled", None),
            Err(_) => return done("deferred", None),
        }
        let mut tool_input = json!({});
        for field in CARRIED_TOOL_INPUT_FIELDS {
            if let Some(value) = previous_input.get(field) {
                tool_input[field] = value.clone();
            }
        }
        // 1.1.70 review #10: the level the person last set live in that turn.
        take_live_level(&mut tool_input, ledger.live_permission(run_id).ok().flatten());
        ctx.request_id = self.store.allocate_id("req_restart_resume_start").unwrap_or_else(|_| "req_restart_resume_start".into());
        let digest = codevalanche_agent_control::sha256_text(&format!("interrupted\0{run_id}"));
        let key = format!("restart-resume-interrupted:{}", &digest[..32]);
        let mut action = json!({"action":"start_run","admissionKey":key,"serverRunId":format!("run_restart_resume_{}", &digest[..24]),"acceptedPrompt":prompt,"actor":{"id":actor,"kind":"local_user"},"workspace":{"id":workspace["id"],"rootRef":workspace["rootRef"],"conversationId":workspace.get("conversationId").cloned().unwrap_or(Value::Null)},"goal":null});
        if let Some(engine) = started.get("engine").filter(|e| !e.is_null()) {
            action["engine"] = engine.clone();
        }
        let resumed = match self.admit_restart_resume(&ctx, &action, run_id) {
            Ok(admitted) if !admitted.run_id.trim().is_empty() => admitted.run_id,
            refused => {
                let outcome = resume_admission_refusal(refused);
                let _ = ledger.update_interrupted_resume(run_id, Some(&outcome), None);
                return done(&outcome, None);
            }
        };
        let _ = ledger.update_interrupted_resume(run_id, None, Some(&resumed));
        tool_input["prompt"] = json!(prompt);
        tool_input["displayPrompt"] = json!(prompt);
        tool_input[INPUT_FIELD] = json!(true);
        ctx.request_id = self.store.allocate_id("req_restart_resume_tool").unwrap_or_else(|_| "req_restart_resume_tool".into());
        let tool = json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":format!("restart_resume_external_{resumed}"),"toolInput":tool_input});
        if self.request_tool_with_harness_fallback(&ctx, &resumed, &tool, false, Some(run_id)).is_err() {
            ctx.request_id = self.store.allocate_id("req_restart_resume_reap").unwrap_or_else(|_| "req_restart_resume_reap".into());
            let _ = self.api_action(&ctx, &resumed, &json!({"action":"finish_run","reason":"codevalanche_desktop_restart_resume_not_dispatched"}));
            let _ = ledger.update_interrupted_resume(run_id, Some("not_dispatched"), None);
            return done("not_dispatched", Some(resumed));
        }
        // 1.1.70 review #15: the new turn starts first; only once it did is
        // the interrupted run closed as continued and the resume told.
        ctx.request_id = self.store.allocate_id("req_restart_resume_run").unwrap_or_else(|_| "req_restart_resume_run".into());
        if self.execute(&ctx, &resumed).is_err() {
            ctx.request_id = self.store.allocate_id("req_restart_resume_reap").unwrap_or_else(|_| "req_restart_resume_reap".into());
            let _ = self.api_action(&ctx, &resumed, &json!({"action":"finish_run","reason":"codevalanche_desktop_restart_resume_not_executed"}));
            let _ = ledger.update_interrupted_resume(run_id, Some("not_executed"), None);
            return done("not_executed", Some(resumed));
        }
        // No card: the interrupted run is closed as continued in the new run.
        if self.close_interrupted_for_resume(run_id, state, &resumed).is_ok() {
            // Its turn in the conversation says it was continued in a new run.
            let _ = self.persist_recovered_run_conversation(&ctx, run_id);
        }
        // Background work of the same conversation the parked ledger noted is
        // named in this turn: its note says the agent was told.
        for work in parked {
            let _ = ledger.mark_resume(&work.session_id, RESUME_STARTED, Some(&resumed));
        }
        done(RESUME_STARTED, Some(resumed))
    }

    /// The interrupted run's recovery is decided ("continue", handed off to
    /// `resumed`) and the run ends as continued in a new run, as the owner's
    /// Continue would have ended it.
    fn close_interrupted_for_resume(&self, run_id: &str, state: &Value, resumed: &str) -> AgentResult<()> {
        let transition = self.transition_for_run(run_id)?;
        let _serial = transition.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
        let current = self.state_unchecked(run_id)?;
        let current = current.logic_view();
        if RunStatus::read(current) != Some(RunStatus::Interrupted)
            || current["recovery"]["uncertainToolCallId"] != state["recovery"]["uncertainToolCallId"]
        {
            return Ok(());
        }
        let now = self.clock.now();
        self.commit(
            run_id,
            "run.recovery.decision",
            &json!({"decision":"continue","uncertainToolCallId":current["recovery"]["uncertainToolCallId"],"verification":current["recovery"]["verification"],"handoffRunId":resumed}),
            &now,
        )?;
        super::cancel_journal(&self.store, run_id, "recovery_continued_in_new_run", &now)
    }
}

// This file's tests (moved out on 28 Nov 2026 to keep it under its size ceiling).
#[cfg(test)]
#[path = "restart_resume_tests.rs"]
mod moved_tests;
