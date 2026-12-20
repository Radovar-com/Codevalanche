//! Missions v2: the Projects routes the Studio already calls
//! (`/workspaces/{id}/projects`, `/projects/attention`,
//! `/projects/attention/stream`), answered from the Missions engine with the
//! same paths, query parameters, bodies and envelopes, Memory (instructions
//! and the memory notes: `docs/project-memory/` where the repository keeps
//! them, else the app's data folder, n10 F3 (d)), Resources, the pull request chips and
//! Usage included. A workspace without a Missions project (after the old
//! engine's project, if any, is read in) answers Node's state with Projects
//! off: the empty state, `projects_mode_unavailable` for a view or a
//! command, and 403 for attention. Nothing here relays to Node.
use crate::native_composition::missions as engine;
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionStream, StreamFrame};
use crate::proxy::http_ingress::session::AdmittedSession;
use ::http::Method;
use codevalanche_missions::{memory, views, MissionsError, Project};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const FLAG: &str = engine::FLAG;
const METHODS: &[(&str, &str)] = &[("GET", "workspace.read"), ("POST", "workspace.edit")];
const BODY_LIMIT: usize = 1024 * 1024;
const KEEPALIVE: Duration = Duration::from_secs(15);
/// Only for a path `matches` already refused (never reached).
const NOT_MINE: &str = "missions_path";

pub fn build(_environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    Some(Arc::new(MissionsIngress))
}

pub struct MissionsIngress;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Projects,
    Attention,
    Stream,
    /// n10 S3: the open approval requests, read only (the owner's card, U1a).
    Approvals,
    /// n10 A3 0005: the open cards of failed or refused wakes.
    OwnerCards,
    /// n10 A3 0005: "try again" on one of them.
    OwnerCardRetry(i64),
}

/// `/api/codevalanche/workspaces/<id>/projects[/attention[/stream]]` (or the
/// `/api/creator/` alias): the decoded id and which route.
pub fn route_of(path: &str) -> Option<(String, Kind)> {
    let rest = path.strip_prefix("/api/codevalanche/workspaces/").or_else(|| path.strip_prefix("/api/creator/workspaces/"))?;
    let (id, tail) = rest.split_once('/')?;
    let kind = match tail {
        "projects" => Kind::Projects,
        "projects/attention" => Kind::Attention,
        "projects/attention/stream" => Kind::Stream,
        "projects/approvals" => Kind::Approvals,
        "projects/owner-cards" => Kind::OwnerCards,
        other => {
            let id = other.strip_prefix("projects/owner-cards/")?.strip_suffix("/retry")?;
            Kind::OwnerCardRetry(id.parse().ok().filter(|id: &i64| *id > 0)?)
        }
    };
    let id = percent_encoding::percent_decode_str(id).decode_utf8().ok()?.into_owned();
    (!id.is_empty() && !id.contains(['/', '\\'])).then_some((id, kind))
}

fn query(request: &ExtensionRequest<'_>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in url::form_urlencoded::parse(request.uri.query().unwrap_or("").as_bytes()) {
        out.entry(k.into_owned()).or_insert_with(|| v.into_owned());
    }
    out
}

fn answer(status: u16, body: Value) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: vec![
            ("content-type".into(), "application/json".into()),
            ("cache-control".into(), "no-store".into()),
        ],
        body: serde_json::to_vec(&body).unwrap_or_default(),
    }
}

fn ok(mut body: Value) -> ExtensionResponse {
    body["ok"] = json!(true);
    answer(200, body)
}

/// Node's state read with Projects off (`projectsInitialState()`, public).
fn empty_state() -> Value {
    json!({"revision": 0, "controllerTerm": 0, "threads": {}, "assignments": {}, "operations": {}, "outcomes": {},
        "deliveries": {}, "waits": {}, "effects": {}, "decisions": {}, "targetSnapshots": {}, "dispatchGrants": {},
        "coordinatorRequests": {}, "contextManifests": {}, "checkpoints": {}, "contextProjections": {},
        "contextSupplies": {}, "contextOffers": {}, "contextExposures": {}, "nativeContextFacts": {}})
}

/// `matches` admits a request only once the engine (and its ports, set
/// first) exist, so this answers only a request racing a failed boot.
fn unavailable() -> ExtensionResponse {
    failure(&MissionsError::new(503, "missions_unavailable", "Missions are not composed."))
}

fn mode_unavailable() -> ExtensionResponse {
    failure(&MissionsError::conflict("projects_mode_unavailable", ""))
}

/// The project of `workspace`, reading the old engine's project in first
/// when the boot migration has not reached it yet.
fn project_or_migrated(missions: &codevalanche_missions::Missions, ctx: &codevalanche_projects::ProjectsContext, workspace: &str) -> Option<Project> {
    if let Some(project) = missions.store.project(workspace).ok().flatten() {
        return Some(project);
    }
    engine::migrate_once(&ctx.tenant_id, &ctx.owner_id, workspace);
    missions.store.project(workspace).ok().flatten()
}

fn failure(error: &MissionsError) -> ExtensionResponse {
    let status = if matches!(error.status, 400 | 401) { error.status } else { 409 };
    let mut body = json!({"ok": false, "error": error.code, "message": error.message});
    if let Some(reason) = error.reason {
        body["reason"] = json!(reason);
    }
    if !error.running.is_empty() { body["stillRunning"] = json!(error.running); } // B1: what kept it from archiving
    if let Some(current) = &error.current { body["current"] = current.clone(); } // B3/B4: the thing as it is now
    answer(status, body)
}

/// `withSession`'s workspace door: the session's tenant and owner must see
/// the workspace with `action`, refused as FN-1's workspace rows refuse it.
fn admit(session: &AdmittedSession, workspace_id: &str, action: &str) -> Result<codevalanche_projects::ProjectsContext, ExtensionResponse> {
    let ports = engine::ports().ok_or_else(unavailable)?;
    let mut ctx = ports.base.clone();
    ctx.tenant_id = session.tenant_id.clone();
    ctx.owner_id = session.user_id.clone();
    ctx.now = crate::native_composition::agents_automations::now_iso();
    let refused = |error| super::projects::response(codevalanche_projects::http::error_response(error));
    let manifest = codevalanche_projects::registry::read_manifest(&ctx, workspace_id).map_err(refused)?;
    ctx.authorize_workspace(&manifest, action).map_err(refused)?;
    Ok(ctx)
}

fn presentation(project: &Project, root_has_head: bool) -> Value {
    let mut settings = views::settings_json(project);
    let actions: Vec<&str> = match project.lifecycle {
        codevalanche_missions::Lifecycle::Archived => vec![],
        _ => vec!["restart", "archive"],
    };
    settings["capabilities"] = json!({"actions": actions, "worktreesSupported": root_has_head});
    json!({
        "autonomy": {"supportedModes": engine::MODES.to_vec(), "requestedRevision": project.autonomy_revision,
            "effectiveRevision": project.autonomy_revision, "pending": false},
        "settings": settings,
        "effectiveModelLabel": project.model_id,
        "threadModelLabel": project.model_id,
    })
}

fn state_body(project: &Project) -> Result<Value, MissionsError> {
    let missions = engine::engine().ok_or_else(|| MissionsError::new(503, "missions_unavailable", "Missions are not composed."))?;
    let agents = missions.store.agents(&project.workspace_id)?;
    let working = engine::ports().is_some_and(|p| p.coordinator_working(project));
    Ok(views::public_state(project, &agents, working))
}

impl MissionsIngress {
    fn get_projects(
        &self,
        ctx: &codevalanche_projects::ProjectsContext,
        session: &AdmittedSession,
        workspace: &str,
        q: &BTreeMap<String, String>,
    ) -> Result<ExtensionResponse, &'static str> {
        let Some(missions) = engine::engine() else { return Ok(unavailable()) };
        let view = q.get("view").map(String::as_str);
        if view == Some("project_commands") {
            return Ok(match missions.project_commands(workspace, &ctx.tenant_id, &ctx.owner_id, q.contains_key("statusOnly")) {
                Ok(view) => ok(json!({"view": view})),
                Err(error) => failure(&error),
            });
        }
        let project = project_or_migrated(&missions, ctx, workspace);
        if matches!(view, Some("memory" | "memory_file")) {
            let read = memory_read(ctx, workspace, project.as_ref(), q);
            return Ok(match read {
                Ok(view) => ok(json!({"view": view})),
                Err(error) => failure(&error),
            });
        }
        if q.get("resources").map(String::as_str) == Some("1") {
            return Ok(resources_read(session, workspace, project.as_ref(), q));
        }
        if q.get("attentionDiscovery").map(String::as_str) == Some("1") {
            let Some(conversation) = q.get("conversationId").filter(|c| !c.is_empty() && c.len() <= 256) else {
                return Ok(answer(400, json!({"ok": false})));
            };
            let discovery = match &project {
                Some(p) if &p.coordinator_conversation_id == conversation => {
                    let agents = missions.store.agents(workspace).unwrap_or_default();
                    views::discovery(p, &agents)
                }
                _ => Value::Null,
            };
            return Ok(ok(json!({"discovery": discovery})));
        }
        let Some(project) = project else {
            // No project: Node's answer with Projects off.
            if view.is_some() {
                return Ok(mode_unavailable());
            }
            return Ok(ok(json!({"state": empty_state(), "availability": {}, "presentation": {}})));
        };
        let agents = missions.store.agents(workspace).unwrap_or_default();
        let working = engine::ports().is_some_and(|p| p.coordinator_working(&project));
        let body = match view {
            Some("overview") => {
                let started = missions.started_by_run(workspace).unwrap_or_default();
                let mut view = views::overview_with_starts(&project, &agents, working, &started);
                missions.mark_shared_files(workspace, &mut view);
                // n10 F4: "possible hidden instruction in <file>" on the agent's card; a signal only.
                missions.mark_injection_signals(workspace, &mut view);
                // n10 H3.4: an agent whose turn runs without Undo says so.
                if let Some(tasks) = view["tasks"].as_array_mut() {
                    missions.mark_turn_snapshots(&project, &agents, tasks);
                }
                // n10-I1: after whom a task runs, and why a queued one waits.
                missions.mark_dependencies(workspace, &mut view);
                // n10 E1 (E1.4): each working agent's step in flight, read from its run.
                missions.mark_steps(&agents, &mut view);
                // COR-K: each correction names the one message it corrects (older ones get theirs here).
                missions.mark_correction_targets(workspace, &mut view);
                // U1a.2 (g), (l): the project's notices for the owner; A1a: a held migration.
                view["ownerNotices"] = json!(missions.owner_notices(workspace).unwrap_or_default());
                // n10 E2 (E2.1): the coordinator's questions on cards in DECISIONS.
                view["ownerQuestions"] = missions.owner_questions_json(workspace);
                // B3 (5 Dec 2026): every decision with its own id, author, destination, actions and outcome.
                view["ownerDecisions"] = missions.owner_decisions_json(workspace);
                // B5 + completion 3: the result next to the conclusion, per attempt, with proof pinned to versions.
                view["missionResult"] = missions.mission_result_json(workspace).unwrap_or(Value::Null);
                // §5b.7: what changed since this window's last visit (when the screen names its window).
                if let Some(window) = q.get("visitWindowId").filter(|w| !w.is_empty() && w.len() <= 256) {
                    view["visit"] = missions.visit_changes(workspace, &project.coordinator_conversation_id, window).unwrap_or(Value::Null);
                }
                view["storeNotice"] = engine::migration_hold().unwrap_or(Value::Null);
                // n10 I3 (RV5): an unreadable proposal shows no cards, never a failed Overview.
                view["routineProposals"] = json!(missions.routine_proposals_view(workspace));
                json!({"view": view})
            }
            Some("library") => json!({"view": views::library(&agents)}),
            Some("usage") => {
                let records = missions.store.usage(workspace).unwrap_or_default();
                // The project's own conversations get a row by their title, archived ones too.
                let titles: Vec<(String, String)> = codevalanche_conversations::conversations::list(&conversations(ctx), workspace, "include")
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["title"].as_str().unwrap_or_default().to_owned())))
                    .collect();
                // n10-I2: which turns run now, and the owner's budget with the plan windows.
                json!({"view": usage_view(&missions, &project, &agents, &records, &titles)})
            }
            Some("links") => {
                let Some(conversation) = q.get("conversationId").filter(|c| !c.is_empty() && c.len() <= 256) else {
                    return Ok(answer(400, json!({"ok": false})));
                };
                json!({"view": links(ctx, session, &project, &agents, conversation)})
            }
            Some(_) => return Ok(failure(&MissionsError::conflict("projects_mode_unavailable", "Unknown view."))),
            None => {
                let has_head = engine::ports().is_some_and(|p| p.has_head(&project));
                json!({"state": views::public_state(&project, &agents, working), "availability": {},
                    "presentation": presentation(&project, has_head)})
            }
        };
        Ok(ok(body))
    }

    fn post_projects(
        &self,
        ctx: &codevalanche_projects::ProjectsContext,
        session: &AdmittedSession,
        workspace: &str,
        body: &Value,
    ) -> Result<ExtensionResponse, &'static str> {
        let Some(missions) = engine::engine() else { return Ok(unavailable()) };
        let action = body["action"].as_str().unwrap_or("");
        let invalid = || answer(400, json!({"ok": false, "error": "projects_command_invalid"}));
        if matches!(action, "run_project_command" | "stop_project_command") {
            return Ok(match missions.manual_check(workspace, &ctx.tenant_id, &ctx.owner_id, body) {
                Ok(last) => ok(json!({"last": last})),
                Err(error) => failure(&error),
            });
        }
        if matches!(action, "instructions" | "memory_file" | "memory_delete") {
            let project = missions.store.project(workspace).ok().flatten();
            return Ok(match memory_write(ctx, workspace, project.as_ref(), body) {
                Ok(Some(view)) => ok(json!({"view": view})),
                Ok(None) => invalid(),
                Err(error) => failure(&error),
            });
        }
        let number = |key: &str| body[key].as_u64();
        if action == "configure" {
            let (Some(run), Some(conversation)) = (body["sourceRunId"].as_str(), body["conversationId"].as_str()) else {
                return Ok(invalid());
            };
            if conversation != engine::coordinator_conversation(workspace) {
                return Ok(failure(&MissionsError::conflict("projects_configure_conversation_required", "Only the coordinator conversation becomes a project.")));
            }
            let turn = codevalanche_missions::CoordinatorTurn {
                workspace_id: workspace.into(),
                tenant_id: ctx.tenant_id.clone(),
                owner_id: ctx.owner_id.clone(),
                coordinator_conversation_id: conversation.into(),
                run_id: run.into(),
                model_id: None,
                words: String::new(),
                by_missions: false,
            };
            return Ok(match missions.on_coordinator_turn(turn).and_then(|p| state_body(&p)) {
                Ok(state) => ok(json!({"state": state})),
                Err(error) => failure(&error),
            });
        }
        if action == "open_coordinator" {
            // The coordinator was turned on (new project with it, or its window
            // opened): the project starts now, before the first message.
            let Some(conversation) = body["conversationId"].as_str() else { return Ok(invalid()) };
            if conversation != engine::coordinator_conversation(workspace) {
                return Ok(failure(&MissionsError::conflict("projects_configure_conversation_required", "Only the coordinator conversation becomes a project.")));
            }
            if project_or_migrated(&missions, ctx, workspace).is_none() {
                if let Err(error) = missions.open_coordinator(workspace, &ctx.tenant_id, &ctx.owner_id, conversation) {
                    return Ok(failure(&error));
                }
            }
            return Ok(match missions.store.project(workspace).ok().flatten().ok_or_else(|| MissionsError::not_found("projects_mode_unavailable", "")).and_then(|p| state_body(&p)) {
                Ok(state) => ok(json!({"state": state})),
                Err(error) => failure(&error),
            });
        }
        if project_or_migrated(&missions, ctx, workspace).is_none() {
            return Ok(mode_unavailable());
        }
        let outcome = match action {
            "answer_routine_proposal" => {
                let (Some(request),Some(yes))=(body["requestId"].as_str().filter(|id| !id.is_empty()&&id.len()<=128),body["yes"].as_bool()) else { return Ok(invalid()); };
                return Ok(match missions.answer_routine_proposal(workspace,request,yes) {
                    Ok(answer)=>ok(json!({"answer":answer})),
                    Err(error)=>failure(&error),
                });
            }
            "task" => {
                let (Some(agent), Some(task), Some(revision)) = (body["assignmentId"].as_str(), body["taskAction"].as_str(), number("expectedTaskRevision")) else {
                    return Ok(invalid());
                };
                // B4: the screen's requestId is the intent's key (one effect per click).
                let applied = missions.task_action_intent(workspace, agent, Some(revision), task, body["note"].as_str(),
                    body["requestId"].as_str().filter(|id| !id.is_empty() && id.len() <= 128));
                // T10 (COR-H), rehearsal missions only: the action is applied, its answer is lost.
                if applied.is_ok() && crate::playlist_mode::mission_ai::take_lost_reply(&format!("task-{task}")) {
                    return Ok(failure(&MissionsError::new(503, "playlist_reply_lost", "The answer to this action was lost on the way.")));
                }
                applied.and_then(|_| missions.store.project(workspace)?.ok_or_else(|| MissionsError::not_found("projects_mode_unavailable", "")))
            }
            // n10 D1 (D1.4): the owner's answer on a check command the Coordinator
            // asked to run (only off full), or removing an approved check.
            "check_approve" | "check_decline" | "remove_check" => missions.check_action(workspace, action, body),
            // The left bar's "Close all" under "Can close" (SPEC-DECISIONS, 14 Nov 2026): exactly
            // `missions_close_agents` without stop_running, so nothing is deleted and an agent
            // still working or waiting is refused, never stopped.
            "close_agents" => {
                let Some(agents) = body["agents"].as_array() else { return Ok(invalid()) };
                let ids: Option<Vec<String>> = agents.iter().map(|a| a.as_str().filter(|id| !id.is_empty() && id.len() <= 256).map(str::to_owned)).collect();
                let Some(ids) = ids.filter(|ids| !ids.is_empty()) else { return Ok(invalid()) };
                return Ok(match missions.close_agents_by_owner(workspace, &ids) {
                    Ok((closed, not_closed)) => match missions.store.project(workspace).ok().flatten().ok_or_else(|| MissionsError::not_found("projects_mode_unavailable", "")).and_then(|p| state_body(&p)) {
                        Ok(state) => ok(json!({"state": state, "closed": closed.len(), "notClosed": not_closed.len()})),
                        Err(error) => failure(&error),
                    },
                    Err(error) => failure(&error),
                });
            }
            // n10-I2.3: the owner's budget (`budget: null` removes it). It only
            // shows and announces: nothing is paused, refused or stopped.
            "set_budget" => return Ok(set_budget_answer(&missions, workspace, body)),
            // The owner's "Close" on one of the project's notices (U1a.2 g, l).
            "notice_seen" => {
                let Some(seq) = body["seq"].as_u64() else { return Ok(invalid()) };
                missions
                    .owner_notice_seen(workspace, seq)
                    .and_then(|_| missions.store.project(workspace)?.ok_or_else(|| MissionsError::not_found("projects_mode_unavailable", "")))
            }
            "retained_worktrees" | "remove_retained_worktree" => {
                let Some(project)=missions.store.project(workspace).ok().flatten() else{return Ok(unavailable())};
                let result=if action=="retained_worktrees" {crate::native_composition::missions_worktrees::retained(&project)} else {
                    let Some(id)=body["copyId"].as_str().filter(|id|id.len()==64) else{return Ok(invalid())};
                    crate::native_composition::missions_worktrees::remove_retained(&project,id)
                };
                return Ok(match result{Ok(value)=>ok(value),Err(e)=>failure(&MissionsError::new(e.status,"missions_copy_unavailable",e.message))});
            }
            // n10 E2 (E2.3, E2.4): the owner's answer on a question card: one
            // option, or "No longer needed". Final; a second answer is refused
            // (`missions_question_already_answered`, 409). Never an approval.
            "answer_owner_question" => {
                let Some(request_id) = body["requestId"].as_str().filter(|id| id.len() == 64) else { return Ok(invalid()) };
                let free = body["free"].as_str();
                let answer = match (body["option"].as_u64(), body["dismissed"].as_bool(), free) {
                    (Some(option), None | Some(false), None) => codevalanche_missions::questions::Answer::Option(option as usize),
                    (None, Some(true), None) => codevalanche_missions::questions::Answer::Dismissed,
                    // B3: the owner's own words instead of an option.
                    (None, None | Some(false), Some(_)) => codevalanche_missions::questions::Answer::Free,
                    _ => return Ok(invalid()),
                };
                let note = free.or(body["note"].as_str()).filter(|n| n.chars().count() <= codevalanche_missions::questions::NOTE_MAX_CHARS);
                missions
                    .answer_owner_question(workspace, request_id, answer, note)
                    .and_then(|_| missions.store.project(workspace)?.ok_or_else(|| MissionsError::not_found("projects_mode_unavailable", "")))
            }
            // §5b.7: the owner leaves the conversation in this window: the visit marker, before "read" moves.
            "visit_mark" => {
                let (Some(conversation), Some(window)) = (body["conversationId"].as_str(), body["windowId"].as_str()) else { return Ok(invalid()) };
                return Ok(match missions.visit_mark(workspace, conversation, window) {
                    Ok(visit) => ok(json!({"visit": visit})),
                    Err(error) => failure(&error),
                });
            }
            // B3: the owner's answer on a worker's request, on its own decision.
            "decision_outcome" => {
                let (Some(id), Some(outcome)) = (
                    body["decisionId"].as_str().filter(|id| !id.is_empty() && id.len() <= 512),
                    body["outcome"].as_str().and_then(codevalanche_missions::decisions::WorkerOutcome::parse),
                ) else { return Ok(invalid()) };
                let window = body["windowId"].as_str().filter(|w| w.len() <= 256);
                return Ok(match missions.decision_outcome(workspace, id, number("expectedDecisionRevision"), outcome, window) {
                    Ok(decision) => ok(json!({"decision": decision})),
                    Err(error) => failure(&error),
                });
            }
            "archive" => missions.archive(workspace),
            // The owner's Reopen on a finished mission (the bar above the
            // coordinator's composer). Writing a message reopens it too.
            "reopen_mission" => missions.reopen_mission(workspace),
            "restart" => {
                let keys_ok = body.as_object().is_some_and(|b| b.keys().all(|k| matches!(k.as_str(), "action" | "requestId" | "reason" | "selection")));
                let text_ok = |key: &str, max: usize| body[key].as_str().is_some_and(|t| !t.trim().is_empty() && t.chars().count() <= max);
                if !keys_ok || !text_ok("requestId", 256) || !text_ok("reason", 2000) {
                    return Ok(invalid());
                }
                match body.get("selection").filter(|s| !s.is_null()) {
                    None => missions.restart_coordinator(workspace, None),
                    Some(selection) => {
                        let project = missions.store.project(workspace).ok().flatten();
                        let Some(ports) = engine::ports() else { return Ok(unavailable()) };
                        let (revision, entries) = match ports.resources(session, workspace, project.as_ref()) {
                            Ok(inventory) => inventory,
                            Err((status, body)) => return Ok(answer(status, body)),
                        };
                        codevalanche_missions::resources::select(&revision, &entries, selection)
                            .and_then(|target| missions.restart_coordinator(workspace, Some(target)))
                    }
                }
            }
            "autonomy" => {
                let (Some(revision), Some(mode)) = (number("expectedAutonomyRevision"), body["mode"].as_str()) else {
                    return Ok(invalid());
                };
                // n10-NATIV (RV2b): every tool runs every mode its own way.
                missions.set_autonomy(workspace, revision, mode, &engine::MODES)
            }
            // K7.10: the owner says what happened to an action nobody knows the outcome of.
            "external_action_settle" => {
                let (Some(action_id), Some(verdict)) = (body["actionId"].as_str().filter(|r| !r.is_empty() && r.len() <= 256), body["verdict"].as_str()) else {
                    return Ok(invalid());
                };
                return Ok(match crate::native_composition::missions_approvals::owner_settles(&missions.store, workspace, action_id, verdict) {
                    Ok(settled) => ok(json!({"settled": settled})),
                    Err(error) => failure(&error),
                });
            }
            "data_policy" => {
                let (Some(revision), Some(boundary)) = (number("expectedPolicyRevision"), body["boundary"].as_str()) else {
                    return Ok(invalid());
                };
                missions.set_data_policy(workspace, revision, boundary)
            }
            "settings" => {
                let Some(revision) = number("expectedSettingsRevision") else {
                    return Ok(invalid());
                };
                missions.set_settings(workspace, revision, &body["patch"])
            }
            _ => return Ok(invalid()),
        };
        Ok(match outcome.and_then(|p| state_body(&p)) {
            Ok(state) => ok(json!({"state": state})),
            Err(error) => failure(&error),
        })
    }

    /// Node's refusals: no conversation is 400, a workspace without a
    /// project or a conversation that is not its coordinator's is 403.
    fn attention(&self, ctx: &codevalanche_projects::ProjectsContext, workspace: &str, q: &BTreeMap<String, String>) -> Result<Value, ExtensionResponse> {
        let Some(conversation) = q.get("conversationId").filter(|c| !c.is_empty() && c.chars().count() <= 256) else {
            let error = MissionsError::invalid("projects_attention_conversation_required", "projects_attention_conversation_required");
            return Err(failure(&error));
        };
        let missions = engine::engine().ok_or_else(unavailable)?;
        let forbidden = || answer(403, json!({"ok": false}));
        let project = project_or_migrated(&missions, ctx, workspace).ok_or_else(forbidden)?;
        if conversation != &project.coordinator_conversation_id {
            return Err(forbidden());
        }
        let agents = missions.store.agents(workspace).unwrap_or_default();
        let posts = missions.store.posts(workspace).unwrap_or_default();
        let message = |agent: &codevalanche_missions::Agent| {
            posts
                .iter()
                .rev()
                .find(|(_, a, run, kind, _, _)| a == &agent.agent_id && kind != "result" && run.as_deref() == agent.run_id.as_deref()
                    && (kind == "agentWaiting" || kind == "agentNeedsYou"))
                .map(|(_, _, _, _, message, _)| message.clone())
        };
        let requests = |agent: &codevalanche_missions::Agent| engine::ports().and_then(|p| p.request_card(&project, agent));
        Ok(views::attention(&project, &agents, &message, &requests))
    }
}

// ------------------------------------------------------------------ memory

fn conversations(ctx: &codevalanche_projects::ProjectsContext) -> codevalanche_conversations::Context {
    codevalanche_conversations::Context::new(ctx.clone())
}

fn read_failed(error: impl std::fmt::Display) -> MissionsError {
    MissionsError::conflict("projects_read_failed", error.to_string())
}

/// The workspace manifest and its folder.
fn workspace_folder(ctx: &codevalanche_projects::ProjectsContext, workspace: &str) -> Result<(Value, std::path::PathBuf), MissionsError> {
    let manifest = codevalanche_projects::registry::read_manifest(ctx, workspace).map_err(|e| read_failed(e.message))?;
    let root = ctx.root(&manifest).map_err(|e| read_failed(e.message))?;
    Ok((manifest, root))
}

/// n10 F3 (d), K11.1: where this workspace's memory lives: `(base, in_repo)`;
/// the base's `docs/project-memory/` holds it.
fn memory_place(ctx: &codevalanche_projects::ProjectsContext, workspace: &str, root: &std::path::Path) -> (std::path::PathBuf, bool) {
    let owner = crate::native_composition::missions::memory_owner(ctx, root);
    let base = memory::base_for_owner(root, &ctx.profile_dir, workspace, owner.as_deref());
    let in_repo = memory::in_repo(&base, root);
    (base, in_repo)
}

/// A save or delete of a memory file kept in the app's data: through the
/// memory service's one lock, over the version the owner read; a delete is
/// kept in the base's `deleted/` folder (RV5 N1/N2).
fn app_data_memory_change(base: &std::path::Path, name: &str, content: Option<&str>, expected: &str) -> Result<(), MissionsError> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    memory::change_if(base, name, content, expected, now).map(|_| ())
}

/// The coordinator conversation whose memory is read or edited: the
/// project's; before a project, the owner's coordinator conversation the
/// request names (`requireWorkspaceCoordinatorIntentMemory`).
fn memory_conversation(
    ctx: &codevalanche_projects::ProjectsContext,
    workspace: &str,
    project: Option<&Project>,
    named: Option<&str>,
) -> Result<String, MissionsError> {
    if let Some(project) = project {
        return Ok(project.coordinator_conversation_id.clone());
    }
    let required = || MissionsError::conflict("projects_attention_conversation_required", "Open the project's coordinator conversation.");
    let named = named.filter(|c| !c.is_empty() && c.len() <= 256).ok_or_else(required)?;
    let row = codevalanche_conversations::conversations::get(&conversations(ctx), workspace, named).ok().flatten().ok_or_else(required)?;
    let intent = !row["coordinatorIntent"].is_null() && row["coordinatorIntent"] != false || named == engine::coordinator_conversation(workspace);
    let gone = row["archived"] == true || row["archivedAt"].is_string() || row["deletedAt"].is_string();
    if !intent || gone {
        return Err(required());
    }
    Ok(named.to_owned())
}

/// `view=memory` and `view=memory_file&name=`.
pub(crate) fn memory_read(
    ctx: &codevalanche_projects::ProjectsContext,
    workspace: &str,
    project: Option<&Project>,
    q: &BTreeMap<String, String>,
) -> Result<Value, MissionsError> {
    if project.is_some_and(|p| p.lifecycle == codevalanche_missions::Lifecycle::Archived) {
        return Err(MissionsError::conflict("projects_mode_unavailable", "This project is archived."));
    }
    let conversation = memory_conversation(ctx, workspace, project, q.get("conversationId").map(String::as_str))?;
    let (_, root) = workspace_folder(ctx, workspace)?;
    let (base, in_repo) = memory_place(ctx, workspace, &root);
    if q.get("view").map(String::as_str) == Some("memory_file") {
        let name = q.get("name").filter(|n| !n.is_empty() && n.chars().count() <= 128).ok_or_else(|| {
            MissionsError::conflict("projects_memory_name_invalid", "Name the memory file.")
        })?;
        return Ok(memory::read(&base, name)?.unwrap_or(Value::Null));
    }
    let snapshot = codevalanche_conversations::activity_context::read(&conversations(ctx), workspace, &conversation)
        .map_err(|e| read_failed(e.message))?;
    let snapshot = serde_json::to_value(&snapshot).map_err(read_failed)?;
    let mut view = memory::view(&base, snapshot["projectInstructions"].as_str().unwrap_or(""), snapshot["revision"].as_u64().unwrap_or(0))?;
    // n10 F3 (d): where the memory is, for the screen's note and its prompts.
    view["location"] = json!({"inRepo": in_repo, "folder": memory::label(&base, &root)});
    // Sol 24 Nov 2026, item 6: what the agents' own Claude Code loaded by
    // itself or read from its own memory, shown as it is (never cut).
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(std::path::PathBuf::from);
    view["cliContext"] = json!(codevalanche_missions::cli_context::for_workspace(&ctx.profile_dir, workspace, home.as_deref(), Some(&base.join(memory::ROOT))));
    Ok(view)
}

/// `instructions`, `memory_file` and `memory_delete`. `Ok(None)` is a
/// malformed command (400).
pub(crate) fn memory_write(
    ctx: &codevalanche_projects::ProjectsContext,
    workspace: &str,
    project: Option<&Project>,
    body: &Value,
) -> Result<Option<Value>, MissionsError> {
    let action = body["action"].as_str().unwrap_or("");
    let keys: &[&str] = match action {
        "instructions" => &["action", "conversationId", "text", "expectedRevision"],
        "memory_file" => &["action", "conversationId", "name", "content", "expectedVersion"],
        _ => &["action", "conversationId", "name", "expectedVersion"],
    };
    let Some(object) = body.as_object().filter(|b| b.keys().all(|k| keys.contains(&k.as_str()))) else { return Ok(None) };
    let named = match object.get("conversationId") {
        None if action != "instructions" => None,
        Some(Value::String(c)) if !c.is_empty() && c.len() <= 256 => Some(c.as_str()),
        _ => return Ok(None),
    };
    if project.is_some_and(|p| p.lifecycle == codevalanche_missions::Lifecycle::Archived) {
        return Err(MissionsError::conflict("projects_mode_unavailable", "This project is archived."));
    }
    let conversation = memory_conversation(ctx, workspace, project, named)?;
    let failed = |e: codevalanche_projects::ProjectsError| {
        MissionsError::conflict("projects_command_failed", if e.message.is_empty() { e.code } else { e.message })
    };
    if action == "instructions" {
        let (Some(text), Some(revision)) = (body["text"].as_str(), body["expectedRevision"].as_u64()) else { return Ok(None) };
        if text.encode_utf16().count() > memory::INSTRUCTIONS_MAX_CHARS {
            return Ok(None);
        }
        if named != Some(conversation.as_str()) {
            return Err(MissionsError::conflict("projects_attention_conversation_required", "Open the project's coordinator conversation."));
        }
        let patch = json!({"expectedRevision": revision, "mutation": {"kind": "set_project_instructions", "text": text}});
        let snapshot = codevalanche_conversations::activity_context::mutate_raw(&conversations(ctx), workspace, &conversation, &patch.to_string())
            .map_err(failed)?;
        return Ok(Some(serde_json::to_value(&snapshot).map_err(read_failed)?));
    }
    let (Some(name), Some(expected)) = (body["name"].as_str(), body["expectedVersion"].as_str()) else { return Ok(None) };
    if name.is_empty() || name.chars().count() > 128 || expected.chars().count() > 64 {
        return Ok(None);
    }
    let (manifest, root) = workspace_folder(ctx, workspace)?;
    let (base, in_repo) = memory_place(ctx, workspace, &root);
    if action == "memory_file" {
        let Some(content) = body["content"].as_str().filter(|c| c.encode_utf16().count() <= memory::FILE_BYTES as usize) else { return Ok(None) };
        let (path, expected) = memory::check_save(&base, name, content, expected)?;
        if in_repo {
            let summary = format!("Saved project memory {name}.");
            codevalanche_projects::files::apply_mutation(ctx, &manifest, "file_save", &summary, vec![(path, Some(content.to_owned()), Some(expected))], None)
                .map_err(failed)?;
        } else {
            app_data_memory_change(&base, name, Some(content), &expected)?;
        }
        return Ok(Some(memory::read(&base, name)?.unwrap_or(Value::Null)));
    }
    let (path, expected) = memory::check_delete(name, expected)?;
    if in_repo {
        let summary = format!("Deleted project memory {name}.");
        codevalanche_projects::files::apply_mutation(ctx, &manifest, "file_save", &summary, vec![(path, None, Some(expected))], None).map_err(failed)?;
    } else {
        app_data_memory_change(&base, name, None, &expected)?;
    }
    Ok(Some(Value::Null))
}

// --------------------------------------------------------------- resources

/// `resources=1[&inventoryRevision=&cursor=&limit=]`.
fn resources_read(session: &AdmittedSession, workspace: &str, project: Option<&Project>, q: &BTreeMap<String, String>) -> ExtensionResponse {
    let revision = q.get("inventoryRevision").map(String::as_str);
    let cursor = q.get("cursor").map(String::as_str);
    let limit = match q.get("limit") {
        None => Ok(None),
        Some(raw) => raw.trim().parse::<usize>().map(Some).map_err(|_| ()).and_then(|l| match l {
            Some(n) if (1..=50).contains(&n) => Ok(Some(n)),
            _ => Err(()),
        }),
    };
    let (Ok(limit), true, true) = (limit, revision.is_none_or(|r| r.len() <= 256), cursor.is_none_or(|c| c.len() <= 512)) else {
        return answer(400, json!({"ok": false, "error": "projects_resource_query_invalid"}));
    };
    let Some(project) = project else {
        return failure(&MissionsError::conflict("projects_mode_unavailable", "This workspace has no project yet."));
    };
    let Some(ports) = engine::ports() else {
        return failure(&MissionsError::conflict("projects_resource_read_failed", "Projects are not available."));
    };
    let (current, entries) = match ports.resources(session, workspace, Some(project)) {
        Ok(inventory) => inventory,
        Err((status, body)) => return answer(status, body),
    };
    match codevalanche_missions::resources::discover(&current, &entries, revision, cursor, limit) {
        Ok(page) => ok(json!({"resourceInventory": page})),
        Err(error) => failure(&error),
    }
}

// ------------------------------------------------------------------- links

/// The pull requests the workspace's forge knows: one list, then up to four
/// direct reads for the ones it did not have. Any failure leaves the chips
/// with their numbers and links only.
fn forge_summaries(ctx: &codevalanche_projects::ProjectsContext, session: &AdmittedSession, workspace: &str, mentions: &[codevalanche_missions::links::Mention]) -> Vec<Value> {
    let identity = codevalanche_workspace_web::ingress::AdmittedIdentity {
        tenant_id: session.tenant_id.clone(),
        user_id: session.user_id.clone(),
        provider: session.provider.clone(),
        source: session.source.name().into(),
        jti: session.jti.clone(),
        issued_at_ms: session.issued_at_ms,
        expires_at_ms: session.expires_at_ms,
    };
    let Ok((services, mut resolved)) = codevalanche_workspace_web::ingress::resolve_mounted(&ctx.profile_dir, &identity) else { return vec![] };
    resolved.context.projects.authorization = Some(resolved.host.workspace_authorization());
    let encoded = percent_encoding::utf8_percent_encode(workspace, percent_encoding::NON_ALPHANUMERIC).to_string();
    let read = |suffix: &str, number: Option<u64>| -> Option<Value> {
        let target = format!("http://creator.invalid/api/codevalanche/workspaces/{encoded}/pull-requests{suffix}");
        let request = codevalanche_workspace_web_core::Request::new("GET", &target, BTreeMap::new(), vec![]).ok()?;
        let params = codevalanche_workspace_web_core::Params { workspace_id: Some(workspace.to_owned()), number: number.map(|n| n.to_string()) };
        let response = services.github.handle(&resolved.context, &request, &params);
        (response.status == 200).then_some(response.body)
    };
    let mut summaries: Vec<Value> = read("?state=all&limit=100", None)
        .and_then(|body| body["pullRequests"].as_array().cloned())
        .unwrap_or_default();
    let known = |summaries: &[Value], m: &codevalanche_missions::links::Mention| {
        summaries.iter().any(|s| {
            s["number"].as_u64() == Some(m.number)
                && s["url"].as_str().and_then(codevalanche_missions::links::repository_of).is_some_and(|r| r == m.repository.to_lowercase())
        })
    };
    let missing: Vec<u64> = mentions.iter().filter(|m| !known(&summaries, m)).map(|m| m.number).take(codevalanche_missions::links::DIRECT_READS).collect();
    for number in missing {
        if let Some(summary) = read(&format!("/{number}"), Some(number)).map(|body| body["pullRequest"].clone()).filter(Value::is_object) {
            summaries.push(summary);
        }
    }
    summaries
}

/// `view=links`: a conversation of the project (the coordinator's or an
/// agent's) gets its chips; any other conversation has none.
fn links(
    ctx: &codevalanche_projects::ProjectsContext,
    session: &AdmittedSession,
    project: &Project,
    agents: &[codevalanche_missions::Agent],
    conversation: &str,
) -> Value {
    let ours = conversation == project.coordinator_conversation_id || agents.iter().any(|a| a.conversation_id == conversation);
    if !ours {
        return json!({"conversationId": conversation, "items": []});
    }
    let redact = |text: &str| codevalanche_agent_process::redaction::provider(text);
    let messages: Vec<Value> = codevalanche_conversations::messages::list(&conversations(ctx), &project.workspace_id, conversation)
        .map(|rows| rows.iter().filter_map(|m| serde_json::to_value(m).ok()).collect())
        .unwrap_or_default();
    let (files, mentions) = codevalanche_missions::links::collect(&project.workspace_id, &messages, &redact);
    let summaries = if !mentions.is_empty() && project.settings.local_access {
        forge_summaries(ctx, session, &project.workspace_id, &mentions)
    } else {
        vec![]
    };
    codevalanche_missions::links::view(conversation, files, &mentions, &summaries, &redact)
}

/// n10 A3 0005: `GET projects/owner-cards`.
/// n10-I2: the usage screen: the totals with which turns run now, the
/// owner's budget and the plan windows (`planPercent`).
pub(crate) fn usage_view(
    missions: &codevalanche_missions::Missions,
    project: &Project,
    agents: &[codevalanche_missions::model::Agent],
    records: &[codevalanche_missions::model::UsageRecord],
    titles: &[(String, String)],
) -> Value {
    let running = missions.running_conversations(project, agents);
    let mut view = codevalanche_missions::usage::view_running(project, agents, records, titles, &running);
    if let Ok(budget) = missions.budget_view(&project.workspace_id) {
        view["budget"] = budget["budget"].clone();
        view["planPercent"] = budget["planPercent"].clone();
    }
    view
}

/// n10-I2.3: the owner's budget (`budget: null` removes it). It only shows
/// and announces: nothing is paused, refused or stopped.
pub(crate) fn set_budget_answer(missions: &codevalanche_missions::Missions, workspace: &str, body: &Value) -> ExtensionResponse {
    let Some(budget) = body.get("budget") else {
        return answer(400, json!({"ok": false, "error": "projects_command_invalid"}));
    };
    match missions.set_budget(workspace, budget) {
        Ok(view) => ok(json!({"view": view})),
        Err(error) => failure(&error),
    }
}

pub(crate) fn owner_cards_answer(missions: &codevalanche_missions::Missions, workspace: &str) -> ExtensionResponse {
    match missions.store.open_owner_cards(workspace) {
        Ok(cards) => ok(json!({"cards": cards.iter().map(|c| c.as_json()).collect::<Vec<_>>()})),
        Err(error) => failure(&error),
    }
}

/// n10 A3 0005: `POST projects/owner-cards/{id}/retry`.
pub(crate) fn owner_card_retry_answer(missions: &codevalanche_missions::Missions, workspace: &str, id: i64) -> ExtensionResponse {
    match missions.retry_owner_card(workspace, id) {
        Ok(card) => ok(json!({"card": card.as_json()})),
        Err(error) => failure(&error),
    }
}

impl ExtensionHandler for MissionsIngress {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        METHODS
    }
    fn matches(&self, path: &str) -> bool {
        engine::engine().is_some() && route_of(path).is_some()
    }
    fn max_body(&self, method: &Method, _action: &'static str) -> usize {
        if *method == Method::POST { BODY_LIMIT } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let (workspace, kind) = route_of(request.uri.path()).ok_or(NOT_MINE)?;
        let q = query(request);
        match (kind, request.method.as_str()) {
            (Kind::Projects, "GET") => {
                let ctx = match admit(request.session, &workspace, "workspace.read") {
                    Ok(ctx) => ctx,
                    Err(refusal) => return Ok(refusal),
                };
                self.get_projects(&ctx, request.session, &workspace, &q)
            }
            (Kind::Projects, "POST") => {
                let ctx = match admit(request.session, &workspace, "workspace.edit") {
                    Ok(ctx) => ctx,
                    Err(refusal) => return Ok(refusal),
                };
                let Ok(body) = serde_json::from_slice::<Value>(request.body) else {
                    return Ok(answer(400, json!({"ok": false, "error": "projects_command_invalid"})));
                };
                self.post_projects(&ctx, request.session, &workspace, &body)
            }
            (Kind::Attention, "GET") => {
                let answered = admit(request.session, &workspace, "workspace.read").and_then(|ctx| self.attention(&ctx, &workspace, &q));
                Ok(match answered {
                    Ok(view) => ok(view),
                    Err(refusal) => refusal,
                })
            }
            // Read only: settling goes through the owner's `external_action_settle`.
            (Kind::Approvals, "GET") => {
                if let Err(refusal) = admit(request.session, &workspace, "workspace.read") {
                    return Ok(refusal);
                }
                let Some(missions) = engine::engine() else { return Ok(unavailable()) };
                Ok(match crate::native_composition::missions_approvals::open_actions(&missions.store, &workspace) {
                    Ok(actions) => {
                        // n10 E2 add-on: every tab reads this route, so the
                        // owner's open questions, D1's check requests and
                        // I3's routine proposals come with it.
                        let mut view = json!({"openActions": actions});
                        if let (Some(view), Value::Object(extras)) = (view.as_object_mut(), missions.approvals_extras(&workspace)) {
                            view.extend(extras);
                        }
                        ok(view)
                    }
                    Err(error) => failure(&error),
                })
            }
            (Kind::OwnerCards, "GET") => {
                if let Err(refusal) = admit(request.session, &workspace, "workspace.read") {
                    return Ok(refusal);
                }
                let Some(missions) = engine::engine() else { return Ok(unavailable()) };
                Ok(owner_cards_answer(&missions, &workspace))
            }
            (Kind::OwnerCardRetry(id), "POST") => {
                if let Err(refusal) = admit(request.session, &workspace, "workspace.edit") {
                    return Ok(refusal);
                }
                let Some(missions) = engine::engine() else { return Ok(unavailable()) };
                Ok(owner_card_retry_answer(&missions, &workspace, id))
            }
            // Next's answer to a method the route does not export.
            _ => Ok(ExtensionResponse { status: 405, headers: Vec::new(), body: Vec::new() }),
        }
    }
    fn serve_stream(&self, request: &ExtensionRequest<'_>) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        let (workspace, kind) = route_of(request.uri.path())?;
        if kind != Kind::Stream || *request.method != Method::GET {
            return None;
        }
        Some((|| {
            let q = query(request);
            if let Err(refusal) = admit(request.session, &workspace, "workspace.read").and_then(|ctx| self.attention(&ctx, &workspace, &q)) {
                return Ok((refusal, None));
            }
            let head = ExtensionResponse {
                status: 200,
                headers: vec![
                    ("content-type".into(), "text/event-stream".into()),
                    ("cache-control".into(), "no-store".into()),
                    ("connection".into(), "keep-alive".into()),
                ],
                body: Vec::new(),
            };
            let stream = AttentionStream { workspace, last: None, last_frame: Instant::now() };
            Ok((head, Some(Box::new(stream) as Box<dyn ExtensionStream>)))
        })())
    }
}

/// A frame of revisions at open and whenever the project changes; a
/// keepalive comment while idle.
pub struct AttentionStream {
    workspace: String,
    last: Option<u64>,
    last_frame: Instant,
}

impl AttentionStream {
    fn current(&self) -> Option<u64> {
        let missions = engine::engine()?;
        let project = missions.store.project(&self.workspace).ok().flatten()?;
        let agents = missions.store.agents(&self.workspace).ok()?;
        Some(views::revision(&project, &agents))
    }
}

impl ExtensionStream for AttentionStream {
    fn next_frame(&mut self, wait: Duration) -> StreamFrame {
        let deadline = Instant::now() + wait;
        loop {
            let Some(revision) = self.current() else { return StreamFrame::End };
            if self.last != Some(revision) {
                self.last = Some(revision);
                self.last_frame = Instant::now();
                let frame = json!({"registryRevision": revision, "materializationRevision": revision});
                return StreamFrame::Data(format!("data: {frame}\n\n").into_bytes());
            }
            if self.last_frame.elapsed() >= KEEPALIVE {
                self.last_frame = Instant::now();
                return StreamFrame::Data(b": keepalive\n\n".to_vec());
            }
            if Instant::now() >= deadline {
                return StreamFrame::Pending;
            }
            std::thread::sleep(Duration::from_millis(1_000).min(deadline.saturating_duration_since(Instant::now())));
        }
    }
}

#[cfg(test)]
#[path = "missions_tests.rs"]
mod tests;
