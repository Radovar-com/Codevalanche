//! 9 Nov 2026 (ui-1141, item 4): several projects may share ONE folder ("Sample
//! Shop" and "Sample Travel - West" on `Desktop\Sample Travel - West`); each
//! works by its own id and nothing crosses between them. The folder is only a
//! property, never the key.
//!
//! Before: a run start, its admission receipt and a phone attachment upload
//! resolved the FOLDER to the first project registered on it, so the second
//! project's receipt was never found (a lost start reply looked like no start)
//! and its attachments landed in the other project's store; a project id that
//! did not match the folder fell through to whichever project owned it.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{
        metadata::{
            commands::{CommandAdapter, CommandFacts, CommandLease, CommandRequest, CommandService},
            companion::{CompanionFacts, CompanionService},
            dispatcher::MetadataService,
            permissions::{PermissionFacts, PermissionLease, PermissionSelection, PermissionService},
        },
        runs::{admission_receipt as receipt, authorized_root, service::RunsService},
        AgentRequest, RequestLease,
    },
    runtime::admission_identity,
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

struct Projects {
    _temp: tempfile::TempDir,
    ctx: AgentContext,
    root: String,
    first: String,
    second: String,
    elsewhere: String,
}

/// Two projects on one folder, registered as the 8 Nov starts did, plus a
/// third project on a folder of its own.
fn projects() -> Projects {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::Builder::new().prefix("runs-shared-").tempdir_in(base).unwrap();
    let folder = temp.path().join("home").join("Sample Travel - West");
    let other = temp.path().join("home").join("Other");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let mut projects = codevalanche_projects::ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "t".into(),
        owner_id: "u".into(),
        now: "2026-09-24T12:35:56.608Z".into(),
        authorization: None,
    };
    let create = |projects: &codevalanche_projects::ProjectsContext, name: &str, root: &std::path::Path| -> String {
        let start = format!("csr_project_{}", name.to_lowercase().replace(|c: char| !c.is_ascii_alphanumeric(), ""));
        codevalanche_projects::registry::handle(projects, "POST", None, &BTreeMap::new(), &json!({"name":name,"rootDir":root,"startRequestId":start}))
            .unwrap_or_else(|error| panic!("{name}: {error:?}"))["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let first = create(&projects, "Sample Travel - West", &folder);
    projects.now = "2026-11-08T15:43:43.424Z".into();
    let second = create(&projects, "Travel West", &folder);
    let elsewhere = create(&projects, "Other", &other);
    assert_ne!(first, second);
    Projects {
        root: folder.to_string_lossy().into_owned(),
        ctx: AgentContext { projects, request_id: "r".into(), now: "2026-11-09T07:44:00Z".into() },
        _temp: temp,
        first,
        second,
        elsewhere,
    }
}

#[test]
fn a_run_start_on_a_shared_folder_binds_the_project_it_names_and_never_another() {
    let p = projects();
    let resolve = |id: Option<&str>| authorized_root::resolve(&p.ctx, &p.root, id, &Lease).map(|found| found.workspace_id);
    assert_eq!(resolve(Some(&p.first)), Ok(p.first.clone()));
    assert_eq!(resolve(Some(&p.second)), Ok(p.second.clone()), "the second project starts in itself");
    // A real project whose folder is NOT this one is refused: before, it fell
    // through to the first project registered on the folder.
    assert_eq!(resolve(Some(&p.elsewhere)), Err("workspace_root_not_authorized"));
    // No id, or one the registry does not know (the retired placeholder): the
    // folder alone answers, as before -- one of the projects registered on it.
    let folder_only = resolve(None).unwrap();
    assert!([&p.first, &p.second].contains(&&folder_only));
    assert_eq!(resolve(Some("desktop-workspace")), Ok(folder_only));
}

#[test]
fn the_admission_receipt_is_read_in_the_project_the_start_was_made_in() {
    let p = projects();
    let (_temp, runtime, _, _, _) = runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    // A start made in the SECOND project, whose reply was lost.
    let workspace = json!({"id":p.second,"rootRef":format!("local:{}", p.root),"conversationId":"conv_b"});
    let start = json!({"admissionRequestId":admission_identity("", &json!({"admissionKey":"key_b","workspace":workspace})),"actor":{"id":"u","kind":"local_user"},"workspace":workspace,"goal":"x","permissionSnapshot":[]});
    runtime.store.append("run_in_second", "run.started", &start, "2026-11-09T07:44:00.000Z").unwrap();
    let service = RunsService::new(runtime.clone());
    let ask = |workspace_id: Value| {
        let mut body = json!({"admissionKey":"key_b","workspaceRoot":p.root,"conversationId":"conv_b"});
        if !workspace_id.is_null() {
            body["workspaceId"] = workspace_id;
        }
        let request = AgentRequest {
            method: "POST".into(),
            path: receipt::RECEIPT_PATH.into(),
            query: Default::default(),
            query_pairs: vec![],
            headers: Default::default(),
            body: BodyState::Json(body),
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let response = service.dispatch(&p.ctx, &request, &Lease).expect("native receipt route");
        (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
    };
    let (status, found) = ask(json!(p.second));
    assert_eq!((status, found["status"].as_str(), found["runId"].as_str()), (200, Some("accepted"), Some("run_in_second")));
    // The other project on the same folder does not see it.
    assert_eq!(ask(json!(p.first)).1["status"], "not_found");
    assert_eq!(ask(json!(p.elsewhere)).0, 403, "a project on another folder is refused");
    assert_eq!(ask(json!("not an id!")).0, 400);
}

struct Facts;
impl PermissionFacts for Facts {
    fn catalog_harness(&self, _: &AgentContext, _: &str, _: &str) -> AgentResult<Option<PermissionSelection>> {
        unreachable!()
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

#[test]
fn a_phone_attachment_lands_in_the_project_it_names() {
    let p = projects();
    let service = MetadataService {
        permissions: Arc::new(PermissionService::new(Arc::new(Facts))),
        commands: CommandService::new(Arc::new(Facts)),
        companion: CompanionService::new(Arc::new(Facts)),
    };
    let call = |method: &str, query: BTreeMap<String, String>, body: BodyState| {
        let request = AgentRequest {
            method: method.into(),
            path: "/api/codevalanche-desktop/agent/chat-attachments".into(),
            query,
            query_pairs: Vec::new(),
            headers: BTreeMap::new(),
            body,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let response = service.dispatch(&p.ctx, &request, Arc::new(Lease), None).unwrap();
        let body = serde_json::from_slice::<Value>(&response.body).unwrap_or(Value::Null);
        (response.status, body)
    };
    let upload = |workspace_id: Option<&str>| {
        let mut body = json!({"workspaceRoot":p.root,"batchId":"batch_1","fileName":"note.txt","mimeType":"text/plain","contentBase64":"aGVsbG8="});
        if let Some(id) = workspace_id {
            body["workspaceId"] = json!(id);
        }
        call("POST", BTreeMap::new(), BodyState::Json(body))
    };
    let read = |workspace_id: &str, attachment_id: &str| {
        call("GET", BTreeMap::from([("workspaceId".into(), workspace_id.into()), ("attachmentId".into(), attachment_id.into())]), BodyState::Absent).0
    };
    let (status, made) = upload(Some(&p.second));
    assert_eq!(status, 201, "{made}");
    let id = made["attachment"]["id"].as_str().unwrap().to_owned();
    assert_eq!(read(&p.second, &id), 200, "the second project's run reads its attachment");
    assert_ne!(read(&p.first, &id), 200, "the other project on the folder never sees it");
    // A real project on another folder is refused, never redirected.
    assert_eq!(upload(Some(&p.elsewhere)).0, 403);
    // Without an id the folder alone answers, as before: the project the
    // folder resolves to.
    let folder_only = authorized_root::resolve(&p.ctx, &p.root, None, &Lease).unwrap().workspace_id;
    let (status, made) = upload(None);
    assert_eq!(status, 201, "{made}");
    assert_eq!(read(&folder_only, made["attachment"]["id"].as_str().unwrap()), 200);
}
