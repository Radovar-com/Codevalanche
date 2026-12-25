//! Exercise the actual tool request and Studio session without installing or running Node.
use super::{app, call, container, request, with_markup, Host, WebServices};
use codevalanche_projects::{registry, ProjectsContext, ProjectsError};
use codevalanche_workspace_web_core::{
    Clock, Context, GeneratedText, GenerationKind, NativeProcessService, NodePurpose, NodeRuntime,
    NodeRuntimeProvider, RootGuard, TextGeneration, WebResult,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{atomic::AtomicBool, Arc};
use std::time::Duration;

struct StaticOnly;
impl RootGuard for StaticOnly {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
impl Clock for StaticOnly {
    fn now(&self) -> String {
        "2026-11-07T20:00:00.000Z".into()
    }
}
impl TextGeneration for StaticOnly {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: GenerationKind,
        _: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        panic!("no model should be involved in preview selection")
    }
}
impl NodeRuntimeProvider for StaticOnly {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        Err(ProjectsError::new(
            409,
            "node_runtime_missing",
            "Node is disabled in this fixture.",
        ))
    }
}

fn fixture(dir: &Path) -> Host {
    let projects = ProjectsContext {
        storage_root: dir.join("storage"),
        profile_dir: dir.join("profile"),
        home_dir: dir.join("home"),
        tenant_id: "synthetic-tenant".into(),
        owner_id: "synthetic-owner".into(),
        now: StaticOnly.now(),
        authorization: None,
    };
    fs::create_dir_all(&projects.home_dir).unwrap();
    fs::create_dir_all(&projects.profile_dir).unwrap();
    let manifest = registry::handle(
        &projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Preview selection","fidelityMode":"close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let ctx = Context {
        projects,
        processes: Arc::new(NativeProcessService),
        nodes: Arc::new(StaticOnly),
        github: None,
        git_executable: PathBuf::from("synthetic-unused-git"),
        secrets: None,
        environment: BTreeMap::from([
            (
                "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE".into(),
                port.to_string(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(),
                "2".into(),
            ),
        ]),
        locale: "en".into(),
        desktop_launch_token: "synthetic".into(),
        github_import_root: None,
        root_guard: Arc::new(StaticOnly),
        clock: Arc::new(StaticOnly),
        generation: Arc::new(StaticOnly),
        default_model_id: None,
    };
    Host {
        services: Arc::new(WebServices::new()),
        ctx,
        manifest,
    }
}

fn run(host: &Host, name: &str) -> Value {
    let mut tool = call(name, json!({}));
    tool.workspace_id = host.manifest["id"].as_str().unwrap().into();
    tool.workspace_root = PathBuf::from(host.manifest["rootDir"].as_str().unwrap());
    request(host, &tool, None)
}

fn get(port: u16, path: &str) -> String {
    let mut socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(
        socket,
        "GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut body = String::new();
    socket.read_to_string(&mut body).unwrap();
    assert!(body.starts_with("HTTP/1.1 200"), "{body}");
    body
}

#[test]
fn preview_start_serves_root_and_studio_reports_the_same_launch() {
    let temp = tempfile::tempdir().unwrap();
    let host = fixture(temp.path());
    let root = Path::new(host.manifest["rootDir"].as_str().unwrap());
    app(&root.join("demo"));
    with_markup(
        root,
        r#"<!-- <script src="retired.js"></script> --><script src="active.js"></script>"#,
    );
    let response = run(&host, "preview_start");
    assert_eq!(response["ok"], true, "{response}");
    let result = &response["result"];
    assert_eq!(result["executionMode"], "static");
    assert_eq!(result["projectRoot"], host.manifest["rootDir"]);
    let session = &result["session"];
    assert_eq!(session["status"], "running", "{result}");
    let id = host.manifest["id"].as_str().unwrap();
    let studio = host.services.preview.session(&host.ctx, id).unwrap();
    assert!(session["launchId"].is_string());
    assert_eq!(studio["launchId"], session["launchId"]);
    assert_eq!(studio["url"], session["url"]);
    let port = studio["port"].as_u64().unwrap() as u16;
    let page = get(port, "/");
    assert!(page.contains("<main>ROOT</main>"));
    assert!(!page.contains("OTHER APP"));
    assert!(get(port, "/active.js").contains("CURRENT ROOT"));
    let stopped = run(&host, "preview_stop");
    assert_eq!(stopped["ok"], true, "{stopped}");
    assert_eq!(stopped["result"]["session"]["status"], "stopped");
}

#[test]
fn preview_start_asks_for_a_project_before_any_launch() {
    let temp = tempfile::tempdir().unwrap();
    let host = fixture(temp.path());
    let root = Path::new(host.manifest["rootDir"].as_str().unwrap());
    app(&root.join("demo"));
    app(&root.join("products/shop"));
    container(root);
    let response = run(&host, "preview_start");
    assert_eq!(response["ok"], false, "{response}");
    let message = response["error"].as_str().unwrap();
    assert!(
        message.starts_with("preview_project_root_ambiguous:"),
        "{message}"
    );
    assert!(message.contains("demo, products/shop"), "{message}");
}
