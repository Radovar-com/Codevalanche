//! What a Missions agent's run is started with beyond the coordinator's
//! template: the other folders it may use and, when the coordinator chose
//! one for it, a model of its own (`codevalanche_missions::models`).

use super::*;
use codevalanche_missions::{models, resources};

/// The other folders an agent gets: the project's pre-approved ones and, in
/// Coordinator projects, the folders its Coordinator works with too (the New
/// project window gives them to the whole project, 9 Nov 2026). None while
/// the owner keeps the agents out of the computer.
pub fn agent_folders(project: &Project, template: &Value) -> Vec<String> {
    if !project.settings.local_access {
        return vec![];
    }
    let mut folders = project.settings.preapproved_folder_paths.clone();
    for folder in named_folders(template) {
        if !folders.contains(&folder) && !project.settings.folder_removed(&folder) {
            folders.push(folder);
        }
    }
    folders
}

/// The folders a turn's input names.
pub(super) fn named_folders(input: &Value) -> Vec<String> {
    let named = input["executionContext"]["additionalFolderPaths"].as_array().into_iter().flatten();
    named.filter_map(Value::as_str).map(str::trim).filter(|f| !f.is_empty()).map(str::to_owned).collect()
}

fn unavailable(message: impl Into<String>) -> MissionsError {
    MissionsError::conflict("missions_model_unavailable", message)
}

/// The models Missions can run an agent on now, for a coordinator run the
/// owner's session already admitted: the app's own models feed, read only.
/// n10-NATIV: every tool runs every mode its own way, so none is left out.
fn entries(profile_dir: &std::path::Path, project: &Project) -> MissionsResult<Vec<resources::Entry>> {
    let owners = OWNERS.get().ok_or_else(|| unavailable("The list of models is not available in this app session."))?;
    let feed = owners
        .fn2
        .models_feed(&[("readOnly", "1")])
        .map_err(|error| unavailable(format!("The list of models could not be read ({}).", error.code)))?;
    let scope = json!({"tenantId": project.tenant_id, "principalId": project.owner_id, "projectId": project.workspace_id});
    let mode = effective_agent_autonomy(project);
    let modes = |harness: &str| super::inventory_modes(harness);
    Ok(without_antigravity(profile_dir, resources::inventory(&scope, &feed, mode, &modes).1))
}

/// 23 Nov 2026 (Google's consumer terms, switch on): the coordinator never
/// sees, names or starts an agent on Antigravity.
fn without_antigravity(profile_dir: &std::path::Path, entries: Vec<resources::Entry>) -> Vec<resources::Entry> {
    entries.into_iter().filter(|entry| !codevalanche_agent_runtime::acp_connections::restricted_antigravity_choice(profile_dir, &entry.model_choice)).collect()
}

/// The backstop where an agent's run starts: an Antigravity target is refused.
pub(super) fn refuse_antigravity(profile_dir: &std::path::Path, template: &Value) -> MissionsResult<()> {
    if codevalanche_agent_runtime::acp_connections::restricted_antigravity_choice(profile_dir, &template["modelChoice"]) {
        return Err(MissionsError::conflict(codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_REFUSED,
            "Antigravity runs only as your own agent, started and written to by you (Google's terms for personal plans)."));
    }
    Ok(())
}

/// `missions_list_models`.
pub(super) fn listed(ports: &ShellPorts, project: &Project) -> MissionsResult<Vec<Value>> {
    entries(&ports.base.profile_dir, project).map(|entries| models::listed(&entries))
}

/// The target of the model the coordinator named for an agent. Between two
/// accounts that offer it, the coordinator's own account goes first.
pub(super) fn resolve(ports: &ShellPorts, project: &Project, model: &str, effort: Option<&str>) -> MissionsResult<Value> {
    let own = ports.template(project).ok().and_then(|t| t["modelChoice"]["connectionId"].as_str().map(str::to_owned));
    models::pick(&entries(&ports.base.profile_dir, project)?, model, effort, own.as_deref()).map(|target| target.to_json())
}

/// Why an agent's saved model or effort can no longer run; a list that cannot
/// be read now says nothing.
pub(super) fn gone(ports: &ShellPorts, project: &Project, target: &Value) -> Option<String> {
    models::gone(&entries(&ports.base.profile_dir, project).ok()?, target)
}

/// The coordinator's template with an agent's own model in its place: the
/// model, its tool and account, and the effort the coordinator gave (none:
/// the model's own default, never the coordinator's effort on another model).
/// `payloads` then maps the permission for that tool.
pub fn with_agent_target(mut template: Value, target: Option<&Value>) -> Value {
    let Some(target) = target else { return template };
    template["selectedModelId"] = target["selectedModelId"].clone();
    template["modelChoice"] = target["modelChoice"].clone();
    for key in ["reasoningEffort", "nativeParameter"] {
        match target.get(key) {
            Some(value) => template[key] = value.clone(),
            None => {
                if let Some(map) = template.as_object_mut() {
                    map.remove(key);
                }
            }
        }
    }
    template
}

/// The template a run starts from: the coordinator's, with the agent's own
/// model when the run is an agent's and the coordinator chose one for it.
pub(super) fn template_for(ports: &ShellPorts, project: &Project, start: &RunStart) -> MissionsResult<Value> {
    let template = ports.template(project)?;
    if start.role != Role::Agent {
        return Ok(template);
    }
    let target = ENGINE.get().and_then(|engine| engine.agent_target(project, &start.conversation_id));
    Ok(with_agent_target(template, target.as_ref()))
}

/// How long the step the run is in has been running, from the plan lines its
/// CLI writes on `tool.stdout` (`watchdog::step_running_ms`). Read only when
/// the watchdog is about to act on a silent agent, never on every poll.
pub(super) fn step_running_ms(ports: &ShellPorts, run_id: &str) -> Option<i64> {
    let events = ports.runtime.store.read_run(run_id).ok()?;
    let chunks = events.iter().filter(|event| event["kind"] == "tool.stdout").filter_map(|event| event["payload"]["chunk"].as_str());
    codevalanche_missions::watchdog::step_running_ms(chunks, now_ms())
}

/// n10 E1 (E1.4): the step in flight and its label, from the same plan
/// lines; read when the coordinator lists or reads agents, or the Overview
/// is drawn, never on every poll.
pub(super) fn step_now(ports: &ShellPorts, run_id: &str) -> Option<codevalanche_missions::engine::StepNow> {
    let events = ports.runtime.store.read_run(run_id).ok()?;
    let chunks = events.iter().filter(|event| event["kind"] == "tool.stdout").filter_map(|event| event["payload"]["chunk"].as_str());
    codevalanche_missions::watchdog::step_now(chunks, now_ms())
}

/// What each coordinator conversation was last told about the plan limits.
static USAGE_TOLD: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();

/// A turn's memory block, then the plan-usage notice when one is due.
fn joined(block: Option<String>, notice: Option<String>) -> Option<String> {
    match (block, notice) {
        (Some(block), Some(notice)) => Some(format!("{block}\n\n{notice}")),
        (block, notice) => block.or(notice),
    }
}

/// A coordinator turn's memory block with the plan-usage notice after it
/// (`codevalanche_missions::limits`), from what the usage page last stored:
/// nothing is asked of any provider here. Best effort: no reading, no notice.
pub(super) fn with_usage_notice(block: Option<String>, conversation_id: &str) -> Option<String> {
    let snapshot = plan_usage();
    if snapshot.is_null() {
        return block;
    }
    let mut told = USAGE_TOLD.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
    let notice = codevalanche_missions::limits::notice_for_turn(&snapshot, now_ms(), told.entry(conversation_id.to_owned()).or_default());
    joined(block, notice)
}

/// n10-I2: the plan readings the usage page last stored, for the budget's
/// plan percentage and `missions_get_usage`; nothing is asked of any provider
/// here. `Value::Null` before the owners are up.
pub(super) fn plan_usage() -> Value {
    let Some(context) = OWNERS.get().and_then(|owners| owners.fn2.context_snapshot().ok()) else { return Value::Null };
    codevalanche_ai_connections::json_compat::to_host(&codevalanche_ai_connections::usage::read_bound_snapshot(&context))
}

/// N14: a run waits up to minutes for its copy, and the owner may withdraw the access meanwhile.
/// The folders a run Missions started for an agent may have now, never more than it asked for;
/// refused when it asked for a wider mode than the project's present one, or that cannot be read.
/// `None`: not such a run.
pub fn current_folders(scope: &RunScope, tool_call_id: &str, input: &Value) -> AgentResult<Option<Vec<String>>> {
    if !tool_call_id.starts_with(&format!("missions_external_{MISSIONS_RUN}")) {
        return Ok(None);
    }
    let Some((_, project, _)) = recorded_worker(scope)? else { return Ok(None) };
    let own = &input["nativePermission"];
    let harness = own["contractId"].as_str().unwrap_or("");
    let asked = MODES.iter().position(|mode| own["value"].as_str().is_some_and(|value| autonomy_profile(harness, mode) == Some(value)));
    let mode = effective_agent_autonomy(&project);
    if project.settings.unreadable || (autonomy_profile(harness, mode).is_some() && asked > mode_rank(mode)) {
        return Err(AgentError::new(409, "missions_access_changed", "missions_access_changed"));
    }
    let allowed = agent_folders(&project, input);
    Ok(Some(named_folders(input).into_iter().filter(|folder| allowed.contains(folder)).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 23 Dec 2026: the Coordinator's last turn still names a folder the owner
    /// took out; nobody gets it back.
    #[test]
    fn a_folder_the_owner_took_out_comes_back_to_nobody() {
        let template = json!({"executionContext": {"additionalFolderPaths": ["/code/api", "/data/shared", " "]}});
        let mut taken_out = project("automatic");
        taken_out.settings.local_access = true;
        assert_eq!(agent_folders(&taken_out, &template), ["/code/api", "/data/shared"]);
        taken_out.settings.removed_folder_paths = vec!["/data/shared/".into(), "/code/api".into()];
        assert!(agent_folders(&taken_out, &template).is_empty());
        let mut turn = template.clone();
        apply_coordinator_access(&taken_out, &mut turn);
        assert_eq!(turn["executionContext"]["additionalFolderPaths"], json!([]));
    }

    /// 23 Nov 2026 (Google's consumer terms, switch on): the coordinator's
    /// model list leaves Antigravity out and an agent's run on it is refused;
    /// another ACP agent stays.
    #[test]
    fn the_coordinator_never_gets_antigravity_as_a_worker() {
        if !codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let entry = |n: u8, agent: &str| json!({
            "schemaVersion":1,"requestId":format!("00000000-0000-4000-9000-00000000000{n}"),"agentId":agent,"label":"Agent",
            "registryRevision":null,"requestFingerprint":"a".repeat(64),"connectionId":format!("cvconn_00000000-0000-4000-8000-00000000000{n}"),"revision":1,
            "enabledForNewRuns":true,"state":"initialized","detached":false,
            "launch":{"command":"/opt/agent","args":["--acp"],"environment":{},"credentialConnectionId":null},
            "installation":null,
            "probe":{"protocolVersion":1,"agentInfo":{"name":"x","version":"1"},"agentCapabilities":{"loadSession":true},"authMethods":[],"observedAt":1,"sessionCreated":true},
            "error":null
        });
        std::fs::write(dir.path().join("acp-connections.json"),
            json!({"schemaVersion":1,"entries":[entry(1, "dedicated:antigravity"), entry(2, "dedicated:kimi-code")]}).to_string()).unwrap();
        let choice = |n: u8| json!({"connectionId":format!("cvconn_00000000-0000-4000-8000-00000000000{n}"),"driverId":"acp","harnessId":"acp","modelId":"m"});
        let row = |n: u8| resources::Entry {
            candidate_ref: format!("acp:m{n}"), model_id: format!("m{n}"), model_choice: choice(n), allowed: true,
            efforts: vec![], default_effort: None, fast: None, summary: json!({}),
        };
        let kept: Vec<String> = without_antigravity(dir.path(), vec![row(1), row(2)]).into_iter().map(|e| e.model_id).collect();
        assert_eq!(kept, ["m2"]);
        assert!(refuse_antigravity(dir.path(), &json!({"modelChoice": choice(1)})).is_err());
        assert!(refuse_antigravity(dir.path(), &json!({"modelChoice": choice(2)})).is_ok());
    }

    fn project(autonomy: &str) -> Project {
        serde_json::from_value::<codevalanche_missions::Settings>(json!({})).map(|settings| Project {
            workspace_id: "ws_1".into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            lifecycle: codevalanche_missions::Lifecycle::Active,
            model_id: None,
            settings,
            settings_revision: 0,
            autonomy: Some(json!({"mode": autonomy})),
            autonomy_revision: 0,
            data_policy: None,
            data_policy_revision: 0,
            coordinator_run_id: None,
            revision: 0,
            migrated_from: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        })
        .unwrap()
    }

    fn start(role: Role) -> RunStart {
        RunStart { role, key: "missions:a1:first".into(), conversation_id: "cwc_agent".into(), prompt: "Read it.".into(), display_prompt: "Read it.".into(), workspace_root: None, zone: Vec::new() }
    }

    #[test]
    fn the_usage_notice_follows_the_memory_block_and_stands_alone_without_one() {
        assert_eq!(joined(Some("memory".into()), Some("usage".into())).as_deref(), Some("memory\n\nusage"));
        assert_eq!(joined(None, Some("usage".into())).as_deref(), Some("usage"));
        assert_eq!(joined(Some("memory".into()), None).as_deref(), Some("memory"));
        assert_eq!(joined(None, None), None);
    }

    /// Owner, 9 Nov 2026: an agent asked for on a cheaper model ran on the
    /// coordinator's. Its run now carries its own model, tool and permission.
    #[test]
    fn an_agent_with_a_model_of_its_own_runs_on_it_with_that_tool_s_permission() {
        let coordinator = json!({
            "__rootRef": "local:/work/site",
            "selectedModelId": "claude:claude-sonnet-5-5",
            "modelChoice": {"connectionId": "c1", "driverId": "anthropic-cli", "modelId": "claude-sonnet-5-5", "harnessId": "claude-code"},
            "reasoningEffort": "high",
            "nativeParameter": {"name": "service_tier", "value": "fast"},
            "nativePermission": {"contractId": "claude-code", "value": "plan"},
        });
        let luna = json!({"selectedModelId": "codex:gpt-6-luna",
            "modelChoice": {"connectionId": "c2", "driverId": "codex", "modelId": "gpt-6-luna", "harnessId": "codex"}});
        let template = with_agent_target(coordinator.clone(), Some(&luna));
        let (start_payload, tool) = payloads(&project("automatic"), &template, &start(Role::Agent)).unwrap();
        assert_eq!(start_payload["engine"]["selectedModelId"], "codex:gpt-6-luna");
        assert_eq!(start_payload["engine"]["modelChoice"]["harnessId"], "codex");
        assert!(start_payload["engine"].get("reasoningEffort").is_none(), "the model's own default, not the coordinator's effort");
        let input = &tool["toolInput"];
        assert_eq!(input["selectedModelId"], "codex:gpt-6-luna");
        assert_eq!(input["modelChoice"]["connectionId"], "c2");
        assert!(input.get("reasoningEffort").is_none() && input.get("nativeParameter").is_none());
        // n10-NATIV: a project with an authorized folder runs full, in Codex's own words.
        assert_eq!(input["nativePermission"]["native"]["permissions"], ":danger-full-access", "Codex's profile, not Claude's");
        assert_eq!(input["workspaceRoot"], "/work/site");

        // With an effort of its own.
        let mut with_effort = luna.clone();
        with_effort["reasoningEffort"] = json!("low");
        let (_, tool) = payloads(&project("automatic"), &with_agent_target(coordinator.clone(), Some(&with_effort)), &start(Role::Agent)).unwrap();
        assert_eq!(tool["toolInput"]["reasoningEffort"], "low");

        // An agent without a model of its own is the coordinator's template, untouched.
        assert_eq!(with_agent_target(coordinator.clone(), None), coordinator);
        let (_, tool) = payloads(&project("automatic"), &coordinator, &start(Role::Agent)).unwrap();
        assert_eq!(tool["toolInput"]["selectedModelId"], "claude:claude-sonnet-5-5");
        assert_eq!(tool["toolInput"]["reasoningEffort"], "high");
    }
}