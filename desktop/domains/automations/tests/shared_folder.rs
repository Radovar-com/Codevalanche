//! ui-1141 item 5 (9 Nov 2026): several projects may share ONE folder and each
//! works by its own id; nothing crosses between them. A delivery authority is
//! keyed by the FOLDER's digest and the automation id, and the domain took the
//! folder for the project: the first project registered on it drained the
//! other's run results into its own ledgers, and its tick retired the other
//! project's automations as "missing". The routes resolved a folder to its
//! first project too, so the second project could not create or read its own.
use codevalanche_automation_delivery::{CompletionOutcomeV1, DeliveryLeaseV1};
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
const NOW: i64 = 1_800_000_000_000;

/// Two projects on one folder, each with its own metadata store.
struct Projects(Vec<Workspace>);
impl ProjectsAuthority for Projects {
    fn resolve(&self, c: &AdmittedContext, r: &str) -> Result<Workspace> {
        self.resolve_named(c, r, None)
    }
    fn resolve_named(&self, _: &AdmittedContext, r: &str, id: Option<&str>) -> Result<Workspace> {
        self.0
            .iter()
            .find(|w| w.root == r && id.is_none_or(|id| w.id == id))
            .cloned()
            .ok_or_else(|| DomainError::new(403, "workspace_root_not_authorized"))
    }
    fn enumerate(&self, _: &AdmittedContext) -> Result<Vec<Workspace>> {
        Ok(self.0.clone())
    }
}
#[derive(Default)]
struct Agent {
    starts: Mutex<Vec<ExecutionRequest>>,
    terminals: Mutex<Vec<ExecutionTerminal>>,
}
impl AgentExecution for Agent {
    fn start(&self, r: &ExecutionRequest) -> Result<ExecutionAccepted> {
        self.starts.lock().unwrap().push(r.clone());
        Ok(ExecutionAccepted {
            conversation_id: Some(format!("conversation-{}", r.lease.run_id)),
            agent_run_id: format!("agent-{}", r.lease.run_id),
            run_metadata: serde_json::Map::new(),
        })
    }
    fn cancel(&self, _: &AdmittedContext, _: &Workspace, _: &Value) -> Result<()> {
        Ok(())
    }
    fn observe(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> Result<ExecutionObservation> {
        Ok(self
            .terminals
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.run_id == lease.run_id)
            .cloned()
            .map(|terminal| ExecutionObservation::Terminal(Box::new(terminal)))
            .unwrap_or(ExecutionObservation::Unknown))
    }
}
struct Beat;
impl BeatCollaborator for Beat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        Ok(json!({"archived":0,"considered":0}))
    }
    fn background_health(&self) -> Value {
        json!({"running":false})
    }
}
fn req(c: &AdmittedContext, method: &str, path: &str, body: Value, now: i64) -> RouteRequest {
    RouteRequest { context: c.clone(), method: method.into(), path: path.into(), query: vec![], body, now_ms: now }
}

#[test]
fn two_projects_on_one_folder_keep_their_own_automations_runs_and_authorities() {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/.tmp").join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&p).unwrap();
    let root = p.join("Sample Travel - West").to_string_lossy().into_owned();
    let project = |id: &str| Workspace {
        id: id.into(),
        root: root.clone(),
        metadata_root: p.join(id).join(".creator"),
        time_zone: "Europe/Helsinki".into(),
    };
    let (first, second) = (project("cws_first"), project("cws_second"));
    let agent = Arc::new(Agent::default());
    let c = AdmittedContext { tenant_id: "tenant".into(), session_id: "s".into(), user_id: "u".into() };
    let d = AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(vec![first.clone(), second.clone()])),
        agent.clone(),
        Arc::new(Beat),
    )
    .unwrap();
    let create = |w: &Workspace, name: &str| -> String {
        let body = json!({"workspaceRoot":root,"workspaceId":w.id,"name":name,"instructions":"prompt","modelId":"model-exact","connectionId":"account-exact","harnessId":"grok","trigger":{"type":"manual"},"enabled":false});
        let r = d.handle(req(&c, "POST", "/api/codevalanche-desktop/automations", body, NOW));
        assert_eq!(r.status, 200, "{}", r.body);
        r.body["automation"]["id"].as_str().unwrap().into()
    };
    let in_first = create(&first, "first's job");
    let in_second = create(&second, "second's job");
    let listed = |w: &Workspace| -> Vec<String> {
        let r = d.handle(RouteRequest {
            query: vec![("workspaceRoot".into(), root.clone()), ("workspaceId".into(), w.id.clone())],
            ..req(&c, "GET", "/api/codevalanche-desktop/automations", Value::Null, NOW)
        });
        assert_eq!(r.status, 200, "{}", r.body);
        r.body["items"].as_array().unwrap().iter().map(|i| i["automation"]["id"].as_str().unwrap().to_owned()).collect()
    };
    assert_eq!(listed(&first), [in_first.clone()], "each project lists only its own");
    assert_eq!(listed(&second), [in_second.clone()]);

    // The second project runs its automation and the run finishes.
    let run = d.handle(req(
        &c,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{in_second}/run"),
        json!({"workspaceRoot":root,"workspaceId":second.id}),
        NOW + 1,
    ));
    assert_eq!(run.status, 200, "{}", run.body);
    let started = agent.starts.lock().unwrap()[0].clone();
    assert_eq!(started.workspace.id, second.id, "the run starts in the project that owns it");
    agent.terminals.lock().unwrap().push(ExecutionTerminal {
        run_id: started.lease.run_id.clone(),
        delivery_id: started.lease.delivery_id.clone(),
        outcome: CompletionOutcomeV1::Success,
        effect_proof_id: "durable-native-receipt".into(),
        selected_model_id: "model-exact".into(),
        run_metadata: serde_json::Map::new(),
        summary: Some("done".into()),
        findings: vec![],
        changed_paths: vec![],
        pending_diff_approval_id: None,
    });
    // A whole beat: it polls (the first project on the folder comes first) and
    // ticks every project, each retiring what it no longer defines.
    let tick = d.tick(&c, NOW + 2).unwrap();
    assert_eq!(tick["automationErrors"], json!([]), "{tick}");
    let runs_of = |w: &Workspace| -> Vec<Value> { WorkspaceStore::open(w).unwrap().lock().unwrap().runs().unwrap() };
    let second_runs = runs_of(&second);
    assert_eq!(second_runs.len(), 1, "the run's result lands in its own project");
    assert_eq!(second_runs[0]["runId"], json!(started.lease.run_id));
    assert_ne!(second_runs[0]["outcome"], "running", "and is finished there: {}", second_runs[0]);
    assert!(runs_of(&first).is_empty(), "nothing crosses into the other project");
    let snapshot = d.custody_snapshot().unwrap();
    assert!(snapshot.projections.is_empty(), "every result was drained");
    // Retiring removes an authority (and drops its undelivered results).
    for kept in [&in_first, &in_second] {
        assert!(
            snapshot.authorities.values().any(|r| &r.projection.automation_id == kept),
            "{kept} keeps its authority: no project's tick retires another's automation"
        );
    }
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}
