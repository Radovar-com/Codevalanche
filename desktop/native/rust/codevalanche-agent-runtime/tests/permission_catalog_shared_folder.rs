//! 9 Nov 2026 (ui-1141, bug 5): two projects registered on ONE folder ("Sample
//! Shop" and "Sample Travel - West" on `Desktop\Sample Travel - West`). The
//! permissions route resolved the folder to the first project registered on it
//! and then refused the other project's own request
//! (`workspace_root_not_authorized`), so its composer could never read the
//! harness's permission modes and the picker stayed a red, dead control.
//! Each project now reads its own catalog; a foreign id is still refused.
use codevalanche_agent_runtime::{
    http::{
        metadata::{
            commands::{CommandAdapter, CommandFacts, CommandLease, CommandRequest, CommandService},
            companion::{CompanionFacts, CompanionService},
            dispatcher::MetadataService,
            permissions::{PermissionFacts, PermissionLease, PermissionSelection, PermissionService},
        },
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{atomic::AtomicBool, Arc};
use std::time::Instant;

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct Facts;
impl PermissionFacts for Facts {
    fn catalog_harness(&self, _: &AgentContext, _: &str, _: &str) -> AgentResult<Option<PermissionSelection>> {
        Ok(None)
    }
    fn lease(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Arc<dyn PermissionLease>> {
        unreachable!()
    }
    fn gemini_plan_enabled(&self, _: &AgentContext, _: &str) -> AgentResult<bool> {
        unreachable!()
    }
    fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
        unreachable!()
    }
    fn harness_mode(&self, _: &AgentContext, _: &str, _: &str, _: &str, _: &str, _: &AtomicBool, _: Instant) -> AgentResult<Option<Value>> {
        unreachable!()
    }
}
impl CommandFacts for Facts {
    fn bind(&self, _: &AgentContext, _: &CommandRequest, _: &AtomicBool, _: Instant) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)> {
        unreachable!()
    }
}
impl CompanionFacts for Facts {
    fn enabled(&self, _: &AgentContext) -> AgentResult<bool> {
        Ok(false)
    }
    fn conversations(&self, _: &AgentContext, _: &str) -> AgentResult<Vec<Value>> {
        unreachable!()
    }
    fn message_version(&self, _: &AgentContext, _: &str) -> AgentResult<String> {
        unreachable!()
    }
    fn messages_versioned(&self, _: &AgentContext, _: &str) -> AgentResult<(String, Vec<Value>)> {
        unreachable!()
    }
}

fn catalog_status(service: &MetadataService, ctx: &AgentContext, root: &str, workspace_id: &str) -> (u16, Value) {
    let request = AgentRequest {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/permissions".into(),
        query: BTreeMap::from([
            ("workspaceRoot".into(), root.into()),
            ("workspaceId".into(), workspace_id.into()),
            ("modelId".into(), "unknown".into()),
            ("harnessId".into(), "unknown".into()),
        ]),
        query_pairs: Vec::new(),
        headers: BTreeMap::new(),
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let response = service.dispatch(ctx, &request, Arc::new(Lease), None).unwrap();
    let steps = &response.headers[codevalanche_projects::answer_steps::STEPS_HEADER];
    let labels: Vec<_> = steps.split(',').map(|pair| {
        let (name, ms) = pair.split_once(':').unwrap();
        assert!(ms.parse::<u64>().is_ok());
        name
    }).collect();
    if response.status == 200 {
        assert_eq!(labels, ["workspace", "catalog_total", "caller"]);
    } else {
        assert_eq!(labels, ["workspace"]);
    }
    assert!(codevalanche_projects::answer_steps::finish().is_none());
    (response.status, serde_json::from_slice(&response.body).unwrap_or(Value::Null))
}

#[test]
fn each_project_on_a_shared_folder_reads_its_own_permission_catalog() {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new().prefix("shared-folder-").tempdir_in(base).unwrap();
    let folder = temp.path().join("home").join("Sample Travel - West");
    std::fs::create_dir_all(&folder).unwrap();
    let mut projects = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-09-24T12:35:56.608Z".into(),
        authorization: None,
    };
    // Each start request adopts the folder as a NEW project, as the 8 Nov
    // "Travel West" start did (its manifest carries a startRequestId).
    let create = |projects: &codevalanche_projects::ProjectsContext, name: &str| -> Value {
        let start = format!("csr_{}", name.to_lowercase().replace(|c: char| !c.is_ascii_alphanumeric(), ""));
        codevalanche_projects::registry::handle(projects, "POST", None, &BTreeMap::new(), &json!({"name":name,"rootDir":folder,"startRequestId":start}))
            .unwrap_or_else(|error| panic!("{name}: {error:?}"))["workspace"]
            .clone()
    };
    let first = create(&projects, "Sample Travel - West");
    projects.now = "2026-11-08T15:43:43.424Z".into();
    let second = create(&projects, "Travel West");
    let (first_id, second_id) = (first["id"].as_str().unwrap(), second["id"].as_str().unwrap());
    assert_ne!(first_id, second_id);
    let root = folder.to_string_lossy().into_owned();
    let ctx = AgentContext { projects, request_id: "r".into(), now: "2026-11-09T07:44:00Z".into() };
    let service = MetadataService {
        permissions: Arc::new(PermissionService::new(Arc::new(Facts))),
        commands: CommandService::new(Arc::new(Facts)),
        companion: CompanionService::new(Arc::new(Facts)),
    };
    for id in [first_id, second_id] {
        let (status, body) = catalog_status(&service, &ctx, &root, id);
        assert_eq!(status, 200, "project {id} reads its permission modes: {body}");
    }
    let (status, body) = catalog_status(&service, &ctx, &root, "cws_not_registered_here");
    assert_eq!((status, body["error"].as_str()), (400, Some("workspace_root_not_authorized")), "a foreign id is still refused");
}
