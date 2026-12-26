//! I3 adapter: proposals stay in Missions, scheduling remains in FN7.
use super::{agents_automations, missions};
use codevalanche_agent_runtime::AgentContext;
use codevalanche_desktop_domain_api::automations::{self as domain};
use codevalanche_missions::{
    routines::RoutineProposal, MissionsError, MissionsResult, Ports, Project, Role, RunStart,
};
use serde_json::{json, Value};

fn error(error: domain::DomainError) -> MissionsError {
    MissionsError::new(error.status, "missions_routine_engine_failed", error.code)
}
fn unavailable() -> MissionsError {
    MissionsError::conflict(
        "missions_routine_engine_unavailable",
        "The existing automation engine is not available.",
    )
}
fn workspace(ports: &missions::ShellPorts, project: &Project) -> MissionsResult<domain::Workspace> {
    let context = ports.context(project, "req_missions_routine");
    let root = ports.workspace_root(project)?;
    domain::ProjectsAuthority::resolve_named(
        &agents_automations::NativeProjects::new(context.projects.clone()),
        &domain::AdmittedContext {
            tenant_id: project.tenant_id.clone(),
            user_id: project.owner_id.clone(),
            session_id: "missions-routine".into(),
        },
        &requested_root(&root.to_string_lossy()),
        Some(&project.workspace_id),
    )
    .map_err(error)
}

/// n11696 (Maintainer's re-grade on 1.1.69.5: `missions_list_routines` answered
/// `workspace_root_not_authorized` in the Creator project): the project's
/// root comes canonicalized, which on Windows is `\\?\C:\...`. The
/// authorization refuses any root starting with `\\` (network shares), so
/// the local drive path is given in its plain spelling. A verbatim network
/// path (`\\?\UNC\...`) stays as it is and is still refused.
pub fn requested_root(root: &str) -> String {
    match root.strip_prefix(r"\\?\") {
        Some(rest) if rest.len() >= 3 && rest.as_bytes()[0].is_ascii_alphabetic() && &rest.as_bytes()[1..3] == b":\\" => rest.to_owned(),
        _ => root.to_owned(),
    }
}

#[cfg(test)]
mod n11696_tests {
    use super::requested_root;

    /// The Creator project's root as Windows canonicalizes it, and the
    /// spelling the authorization accepts.
    #[test]
    fn n11696_list_routines_asks_with_the_plain_drive_root() {
        assert_eq!(requested_root(r"\\?\C:\Users\dev\Desktop\SampleApp"), r"C:\Users\dev\Desktop\SampleApp");
        assert_eq!(requested_root(r"C:\Users\dev\Desktop\SampleApp"), r"C:\Users\dev\Desktop\SampleApp");
        assert_eq!(requested_root(r"\\?\UNC\server\share\x"), r"\\?\UNC\server\share\x", "a network share stays refused");
        assert_eq!(requested_root("/home/p/Creator"), "/home/p/Creator");
    }
}
pub fn list(ports: &missions::ShellPorts, project: &Project) -> MissionsResult<Vec<Value>> {
    agents_automations::domain()
        .ok_or_else(unavailable)?
        .list_mission_routines(&workspace(ports, project)?, ports.now_ms())
        .map_err(error)
}
pub fn create(
    ports: &missions::ShellPorts,
    project: &Project,
    proposal: &RoutineProposal,
) -> MissionsResult<Value> {
    let engine = agents_automations::domain().ok_or_else(unavailable)?;
    let workspace = workspace(ports, project)?;
    let mut template = ports.template(project)?;
    missions::apply_coordinator_access(project, &mut template);
    let mut trigger = serde_json::to_value(&proposal.schedule)
        .map_err(|e| MissionsError::new(500, "missions_routine_data_invalid", e.to_string()))?;
    trigger["type"] = json!("schedule");
    let draft = routine_draft(&template, proposal, trigger);
    let automation = engine
        .create_mission_routine(&workspace, &proposal.request_id, &draft, ports.now_ms())
        .map_err(error)?;
    Ok(json!({"id":automation.id}))
}

/// The definition only says what the Coordinator had when the owner agreed: the run takes its
/// choice of that moment. On Automatic it names no model, and the definition says "auto".
fn routine_draft(template: &Value, proposal: &RoutineProposal, trigger: Value) -> Value {
    let choice = &template["modelChoice"];
    json!({"name":proposal.title,"instructions":proposal.prompt,"trigger":trigger,
        "modelId":template["selectedModelId"].as_str().unwrap_or("auto"),
        "connectionId":choice.get("connectionId").or_else(||choice.get("driverId")),
        "harnessId":choice["harnessId"],"reasoningEffort":template["reasoningEffort"],
        "nativePermission":template["nativePermission"],"enabled":true,"misfirePolicy":"run_once"})
}

pub struct PreparedRoutine {
    pub context: AgentContext,
    pub start: Value,
    pub tool: Value,
    pub conversation_id: String,
}

/// The durable native payload, scoped to the exact project/delivery/run. A
/// generic automation can never opt into inherited model or pending custody.
pub fn saved_execution(
    workspace: &domain::Workspace,
    lease: &domain::delivery::DeliveryLeaseV1,
) -> domain::Result<Option<(Value, Value)>> {
    if !domain::is_mission_routine_id(
        lease
            .authority_id
            .as_str()
            .rsplit(':')
            .next()
            .unwrap_or_default(),
    ) {
        return Ok(None);
    }
    let engine =
        missions::engine().ok_or_else(|| domain::DomainError::new(503, "missions_unavailable"))?;
    engine
        .store
        .routine_run_payloads(
            &workspace.id,
            &agents_automations::delivery_run_id(&lease.delivery_id),
            &lease.delivery_id,
        )
        .map_err(|e| domain::DomainError::new(503, e.to_string()))
}

/// Empty: the Coordinator was on Automatic, whose run names no model. Without
/// it the delivery could never end, and it holds every other automation.
pub fn receipt_selected_model(saved: &(Value, Value)) -> domain::Result<String> {
    let engine = &saved.0["engine"];
    if engine.get("selectedModelId").is_none() && engine["modelChoice"]["kind"] == "agent_default" {
        return Ok(String::new());
    }
    engine["selectedModelId"]
        .as_str()
        .filter(|model| !model.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| domain::DomainError::new(503, "mission_routine_receipt_invalid"))
}

/// Reuse the coordinator's REAL payload builder, including folders, target,
/// native permission and effort; do not translate it through another binding.
pub fn execution(
    request: &domain::ExecutionRequest,
    run_id: &str,
) -> domain::Result<PreparedRoutine> {
    let failed = |message: String| domain::DomainError::new(503, message);
    let engine = missions::engine().ok_or_else(|| failed("missions_unavailable".into()))?;
    let ports = missions::ports().ok_or_else(|| failed("missions_unavailable".into()))?;
    let project = engine
        .store
        .project(&request.workspace.id)
        .map_err(|e| failed(e.to_string()))?
        .filter(|p| p.tenant_id == request.context.tenant_id)
        .ok_or_else(|| domain::DomainError::new(404, "mission_routine_project_missing"))?;
    // F04: the last look before the start. The owner's own "Run now" goes on.
    if !matches!(request.lease.identity, domain::delivery::DeliveryIdentityV1::Manual { .. }) && missions::engine().is_some_and(|m| m.starts_nothing(&project.workspace_id)) {
        return Err(failed("mission_project_paused".into()));
    }
    if let Some((start, tool)) = engine
        .store
        .routine_run_payloads(&project.workspace_id, run_id, &request.lease.delivery_id)
        .map_err(|e| failed(e.to_string()))?
    {
        let conversation_id = start["workspace"]["conversationId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        return Ok(PreparedRoutine {
            context: ports.context(&project, "req_missions_routine_replay"),
            start,
            tool,
            conversation_id,
        });
    }
    let mut template = ports
        .template(&project)
        .map_err(|e| failed(e.to_string()))?;
    let prompt = request.definition["instructions"]
        .as_str()
        .unwrap_or_default();
    let (start, tool) = coordinator_payloads(
        &project,
        &mut template,
        &request.workspace.root,
        prompt,
        &request.lease.delivery_id,
        run_id,
        request.run["triggerFired"] == "catch_up",
    )
    .map_err(|e| failed(e.to_string()))?;
    let (start, tool) = engine
        .store
        .prepare_routine_run(
            &project.workspace_id,
            run_id,
            request.definition["automationId"]
                .as_str()
                .unwrap_or_default(),
            &request.lease.delivery_id,
            &start,
            &tool,
        )
        .map_err(|e| failed(e.to_string()))?;
    Ok(PreparedRoutine {
        context: ports.context(&project, "req_missions_routine_start"),
        conversation_id: start["workspace"]["conversationId"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        start,
        tool,
    })
}

pub fn coordinator_payloads(
    project: &Project,
    template: &mut Value,
    root: &str,
    prompt: &str,
    delivery: &str,
    run_id: &str,
    delayed: bool,
) -> MissionsResult<(Value, Value)> {
    template["__rootRef"] = json!(format!("local:{root}"));
    let model_prompt=format!("{prompt}\n\n[Scheduled task; {}. Follow the coordinator's current native permission mode.]",
        if delayed {"one delayed execution after missed slots"} else {"scheduled execution"});
    let run = RunStart {
        role: Role::Coordinator,
        key: format!("routine:{delivery}"),
        conversation_id: project.coordinator_conversation_id.clone(),
        prompt: model_prompt,
        display_prompt: prompt.into(),
        workspace_root: None,
        // n10-G2b: the Coordinator's turn covers the whole folder, as its other turns do.
        zone: Vec::new(),
    };
    let (mut start, mut tool) = missions::payloads(project, template, &run)?;
    start["serverRunId"] = json!(run_id);
    start["admissionKey"] = json!(format!("automation:{delivery}"));
    tool["toolCallId"] = json!(format!("automation_external_{run_id}"));
    Ok((start, tool))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn project() -> Project {
        let dir = tempfile::tempdir().unwrap().keep();
        let (store, _) = codevalanche_store::Store::open(
            dir.join("test.sqlite"),
            codevalanche_store::StoreOptions {
                backup_interval: None,
                ..Default::default()
            },
        )
        .unwrap();
        codevalanche_missions::MissionsStore::new(std::sync::Arc::new(store))
            .ensure_project(codevalanche_missions::NewProject {
                workspace_id: "synthetic-project".into(),
                tenant_id: "synthetic-tenant".into(),
                owner_id: "synthetic-owner".into(),
                coordinator_conversation_id: "existing-coordinator".into(),
                model_id: Some("codex:chosen-model".into()),
                settings: Default::default(),
                migrated_from: None,
            })
            .unwrap()
    }
    fn template() -> Value {
        json!({"selectedModelId":"codex:chosen-model","modelChoice":{"driverId":"codex","connectionId":"user-connection","modelId":"chosen-model","harnessId":"codex"},"reasoningEffort":"high","nativePermission":{"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}}})
    }
    #[test]
    fn n10_i3_saved_binding_is_exact_and_a_malformed_receipt_never_falls_back() {
        let saved = (
            json!({"engine":{"selectedModelId":"opaque-current-choice"}}),
            json!({}),
        );
        assert_eq!(
            receipt_selected_model(&saved).unwrap(),
            "opaque-current-choice"
        );
        for start in [
            json!({}),
            json!({"engine":{"selectedModelId":null}}),
            json!({"engine":{"selectedModelId":""}}),
        ] {
            assert!(receipt_selected_model(&(start, json!({}))).is_err());
        }
    }
    /// 26 Dec 2026: agreed to while the Coordinator was on Automatic, it was refused.
    #[test]
    fn a_coordinator_on_automatic_can_have_a_routine() {
        let proposal: RoutineProposal = serde_json::from_value(json!({"requestId":"mrr_1","title":"Check","prompt":"Check it","state":"pending","atMs":0,
            "schedule":{"preset":"hourly"}})).unwrap();
        let workspace = domain::Workspace { id: "w".into(), root: "/work".into(), metadata_root: "/work".into(), time_zone: "UTC".into() };
        let saved = |template: &Value| domain::create_definition(&workspace,
            &routine_draft(template, &proposal, json!({"type":"schedule","preset":"hourly"})), &[], 0).unwrap().model_id;
        assert_eq!(saved(&template()), "codex:chosen-model");
        let automatic = json!({"modelChoice":{"kind":"agent_default","connectionId":"cvconn_0123","driverId":"codex","harnessId":"codex"},
            "nativePermission":template()["nativePermission"]});
        assert_eq!(saved(&automatic), "auto");
    }
    /// 25 Dec 2026: a routine made on a chosen model, run after the Coordinator went to Automatic.
    #[test]
    fn a_routine_of_a_coordinator_on_automatic_has_a_receipt() {
        for (driver, harness) in [("codex", "codex"), ("anthropic-cli", "claude-code")] {
            let choice = json!({"kind":"agent_default","connectionId":"cvconn_0123","driverId":driver,"harnessId":harness});
            let chosen = template()["modelChoice"].clone();
            let mut template = json!({"modelChoice":choice,"nativePermission":template()["nativePermission"]});
            let saved = coordinator_payloads(&project(), &mut template, "/work", "Check", "delivery", "run", false).unwrap();
            assert_eq!(receipt_selected_model(&saved).unwrap(), "");
            // Beside a field that names nothing, or with a model's own choice, it stays malformed.
            for engine in [json!({"selectedModelId":"","modelChoice":choice}), json!({"modelChoice":chosen})] {
                assert!(receipt_selected_model(&(json!({"engine":engine}), json!({}))).is_err());
            }
        }
    }
    #[test]
    fn n10_i3_06_scheduled_run_keeps_coordinator_model_effort_and_native_mode() {
        let (start, tool) = coordinator_payloads(
            &project(),
            &mut template(),
            "C:/synthetic project",
            "Exact approved prompt",
            "delivery",
            "run_automation_test",
            false,
        )
        .unwrap();
        assert_eq!(start["workspace"]["conversationId"], "existing-coordinator");
        assert_eq!(start["workspace"]["rootRef"], "local:C:/synthetic project");
        assert_eq!(start["engine"]["selectedModelId"], "codex:chosen-model");
        assert_eq!(tool["toolInput"]["reasoningEffort"], "high");
        assert_eq!(
            tool["toolInput"]["nativePermission"]["value"],
            ":danger-full-access"
        );
        assert_eq!(start["serverRunId"], "run_automation_test");
        assert_eq!(start["admissionKey"], "automation:delivery");
    }
    #[test]
    fn n10_i3_07_scheduled_run_has_no_preapproved_actions_and_preserves_ask_mode() {
        let mut input = template();
        input["nativePermission"] = json!({"contractId":"codex","value":":workspace-write","native":{"permissions":":workspace-write"}});
        let mut project = project();
        project.settings.local_access = false;
        let (_, tool) = coordinator_payloads(
            &project,
            &mut input,
            "C:/project",
            "A task mentioning push",
            "delivery",
            "run",
            false,
        )
        .unwrap();
        assert_eq!(
            tool["toolInput"]["nativePermission"]["value"],
            ":workspace-write"
        );
        assert!(tool["toolInput"].get("savedApprovals").is_none());
        assert!(tool["toolInput"].get("approval").is_none());
    }
    #[test]
    fn n10_i3_delayed_context_is_model_facing_and_owner_prompt_stays_exact() {
        let prompt = "  Păstrează exact instrucțiunile.\r\n";
        let (start, tool) = coordinator_payloads(
            &project(),
            &mut template(),
            "C:/proiect Știință",
            prompt,
            "delivery",
            "run",
            true,
        )
        .unwrap();
        assert_eq!(start["acceptedPrompt"], prompt);
        assert_eq!(tool["toolInput"]["displayPrompt"], prompt);
        assert!(tool["toolInput"]["prompt"]
            .as_str()
            .unwrap()
            .contains("one delayed execution"));
    }
}
