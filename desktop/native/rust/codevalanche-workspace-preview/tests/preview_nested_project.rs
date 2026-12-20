//! Audit 2026-11-07 (Voce / Browser / Preview): an agent's `preview_start`
//! resolves a project nested inside the registered workspace folder (a
//! monorepo `web/`) and hands the Preview owner a manifest whose `rootDir` is
//! that project. The Preview must run it while logs, metadata and admission
//! stay with the registered workspace, and Studio must see the same session.
use codevalanche_projects::{registry, ProjectsContext};
use codevalanche_workspace_preview::PreviewService;
use codevalanche_workspace_web_core::*;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
    time::{Duration, Instant},
};

/// The key an agent tool uses to keep the registered root of a nested project.
const REGISTERED_ROOT_DIR: &str = "codevalanchePreviewRegisteredRootDir";

struct Guard;
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
struct FixedClock;
impl Clock for FixedClock {
    fn now(&self) -> String {
        "2026-11-07T20:00:00.000Z".into()
    }
}
struct NoGeneration;
impl TextGeneration for NoGeneration {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: GenerationKind,
        _: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        panic!("preview must never launch generation")
    }
}
struct NoNode;
impl NodeRuntimeProvider for NoNode {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        panic!("a static preview must not resolve Node")
    }
}

fn free_port_base() -> u16 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(27100);
    loop {
        let base = NEXT.fetch_add(4, std::sync::atomic::Ordering::Relaxed) as u16;
        let Ok(a) = std::net::TcpListener::bind(("127.0.0.1", base)) else {
            continue;
        };
        let Ok(b) = std::net::TcpListener::bind(("127.0.0.1", base + 1)) else {
            continue;
        };
        drop((a, b));
        return base;
    }
}

fn fixture() -> (tempfile::TempDir, Context, Value) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .expect("crate is four levels below the repository root")
        .join(".fn6-tools/tmp");
    fs::create_dir_all(&base).unwrap();
    let temp = tempfile::tempdir_in(base).unwrap();
    let projects = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "synthetic-tenant".into(),
        owner_id: "synthetic-owner".into(),
        now: "2026-11-07T20:00:00.000Z".into(),
        authorization: None,
    };
    fs::create_dir_all(&projects.home_dir).unwrap();
    fs::create_dir_all(&projects.profile_dir).unwrap();
    let m = registry::handle(
        &projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Nested preview fixture","fidelityMode":"close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let ctx = Context {
        projects,
        processes: Arc::new(NativeProcessService),
        nodes: Arc::new(NoNode),
        github: None,
        git_executable: PathBuf::from("synthetic-unused-git"),
        secrets: None,
        environment: BTreeMap::from([
            (
                "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE".into(),
                free_port_base().to_string(),
            ),
            ("CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(), "2".into()),
        ]),
        locale: "en".into(),
        desktop_launch_token: "synthetic-token".into(),
        github_import_root: None,
        root_guard: Arc::new(Guard),
        clock: Arc::new(FixedClock),
        generation: Arc::new(NoGeneration),
        default_model_id: None,
    };
    (temp, ctx, m)
}

/// What `agents_tools_preview::resolve_project` hands the Preview owner for a
/// project nested in the registered folder.
fn nested_manifest(m: &Value, project: &Path) -> Value {
    let mut nested = m.clone();
    nested[REGISTERED_ROOT_DIR] = m["rootDir"].clone();
    nested["rootDir"] = json!(fs::canonicalize(project).unwrap().to_string_lossy());
    nested
}

fn settle(service: &PreviewService, ctx: &Context, m: &Value) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let session = service.session_manifest(ctx, m).unwrap();
        if !matches!(session["status"].as_str(), Some("installing" | "starting")) {
            return session;
        }
        assert!(Instant::now() < deadline, "preview never settled: {session}");
        std::thread::sleep(Duration::from_millis(20));
    }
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
    body
}

#[test]
fn agent_preview_of_a_nested_project_runs_and_is_the_workspace_preview() {
    let (_t, ctx, m) = fixture();
    let root = PathBuf::from(m["rootDir"].as_str().unwrap());
    let web = root.join("web");
    fs::create_dir(&web).unwrap();
    fs::write(
        web.join("index.html"),
        "<!doctype html><title>nested</title><p>nested-project-served</p>",
    )
    .unwrap();
    let service = PreviewService::new();
    let id = m["id"].as_str().unwrap();

    // The person first presses Start in Studio: the registered folder itself
    // has nothing runnable, so that launch ends as "not applicable".
    service.start_manifest(&ctx, &m, None, false).unwrap();
    assert_eq!(settle(&service, &ctx, &m)["status"], "stopped");

    // Then the agent's preview_start resolves the nested project.
    let nested = nested_manifest(&m, &web);
    let started = service
        .start_manifest(&ctx, &nested, None, true)
        .expect("the agent's nested project preview must start");
    assert_eq!(started["workspaceId"], id);
    let running = settle(&service, &ctx, &nested);
    assert_eq!(running["status"], "running", "{running}");
    let port = running["port"].as_u64().unwrap() as u16;
    assert!(get(port, "/").contains("nested-project-served"));

    // Logs stay with the registered workspace and are readable from both sides.
    let logs = service.logs_manifest(&ctx, &nested, 50).unwrap();
    assert_eq!(logs["launch"]["status"], "running");
    assert_eq!(service.logs_manifest(&ctx, &m, 50).unwrap()["launch"]["status"], "running");

    // Studio reads the registered workspace: it sees the agent's preview
    // instead of a "root identity changed" refusal, and its Start does not
    // launch a second server.
    let studio = service.session(&ctx, id).expect("Studio sees the nested preview");
    assert_eq!(studio["status"], "running");
    assert_eq!(studio["url"], running["url"]);
    assert_eq!(
        service.start_manifest(&ctx, &m, None, false).unwrap()["launchId"],
        running["launchId"]
    );

    // Studio's Stop retires it and releases the proxy port.
    let stopped = service.stop(&ctx, id, None).unwrap();
    assert_eq!(stopped["status"], "stopped");
    assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_ok());
    assert_eq!(service.session_manifest(&ctx, &nested).unwrap()["status"], "stopped");
}

#[test]
fn a_nested_project_must_stay_inside_the_registered_workspace() {
    let (t, ctx, m) = fixture();
    let outside = t.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("index.html"), "<p>outside</p>").unwrap();
    let service = PreviewService::new();

    // rootDir outside the registered folder.
    let escaped = nested_manifest(&m, &outside);
    assert!(service.start_manifest(&ctx, &escaped, None, true).is_err());

    // A registered root that is not the registry's own root.
    let mut forged = escaped.clone();
    forged[REGISTERED_ROOT_DIR] = json!(fs::canonicalize(t.path()).unwrap().to_string_lossy());
    assert!(service.start_manifest(&ctx, &forged, None, true).is_err());
    assert_eq!(
        service.session(&ctx, m["id"].as_str().unwrap()).unwrap()["status"],
        "idle"
    );
}

/// Owner incident 12 Nov 2026: the person asked for the preview on port 4004
/// and it came up on 3400. A free port asked for is the preview's address; a
/// busy one falls back to the range, and the session says the real port.
#[test]
fn a_preview_runs_on_the_port_asked_for_when_it_is_free() {
    let (_t, ctx, m) = fixture();
    let root = PathBuf::from(m["rootDir"].as_str().unwrap());
    fs::write(root.join("index.html"), "<!doctype html><p>asked-port-served</p>").unwrap();
    let service = PreviewService::new();
    let id = m["id"].as_str().unwrap();
    let asked = {
        let probe = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        probe.local_addr().unwrap().port()
    };
    service.start_manifest_at(&ctx, &m, None, true, Some(asked)).unwrap();
    let running = settle(&service, &ctx, &m);
    assert_eq!(running["status"], "running", "{running}");
    assert_eq!(running["port"], asked);
    assert_eq!(running["url"], format!("http://127.0.0.1:{asked}"));
    assert!(get(asked, "/").contains("asked-port-served"));
    // Already running: the port it has is kept.
    assert_eq!(service.start_manifest_at(&ctx, &m, None, true, Some(asked.wrapping_add(1))).unwrap()["port"], asked);
    service.stop(&ctx, id, None).unwrap();

    let busy = std::net::TcpListener::bind(("127.0.0.1", asked)).unwrap();
    service.start_manifest_at(&ctx, &m, None, true, Some(asked)).unwrap();
    let fallback = settle(&service, &ctx, &m);
    assert_eq!(fallback["status"], "running", "{fallback}");
    let port = fallback["port"].as_u64().unwrap() as u16;
    assert_ne!(port, asked);
    assert!(get(port, "/").contains("asked-port-served"));
    drop(busy);
    service.stop(&ctx, id, None).unwrap();
}

/// DRUM-ZI-28n: a project deletion (54 s on 28 Nov) stops the project's
/// preview, and closing its in-app browser tab may wait up to 30 s. The
/// slow-answer line must name that wait, apart from the boot's end.
struct SlowBrowserClose(Duration);
impl codevalanche_workspace_preview::PreviewAuthority for SlowBrowserClose {
    fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        Ok(())
    }
    fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
        std::thread::sleep(self.0);
        Ok(())
    }
}

#[test]
fn stopping_a_project_preview_names_how_long_the_browser_took_to_close() {
    let (_t, ctx, m) = fixture();
    let root = PathBuf::from(m["rootDir"].as_str().unwrap());
    fs::write(root.join("index.html"), "<!doctype html><p>steps</p>").unwrap();
    let service = PreviewService::with_authority(Arc::new(SlowBrowserClose(Duration::from_millis(400))));
    service.start_manifest_at(&ctx, &m, None, true, None).unwrap();
    assert_eq!(settle(&service, &ctx, &m)["status"], "running");
    codevalanche_projects::answer_steps::begin();
    service.dispose_workspace(&ctx, m["id"].as_str().unwrap());
    let steps = codevalanche_projects::answer_steps::finish().expect("the stop timed its steps");
    let closed: u64 = steps
        .split(',')
        .find_map(|step| step.strip_prefix("preview_browser_closed:"))
        .expect("the browser close is named")
        .parse()
        .unwrap();
    assert!(closed >= 400, "{steps}");
    assert!(steps.contains("preview_boot_ended:"), "{steps}");
}

#[cfg(windows)]
#[path = "preview_nested_project/isolation.rs"]
mod isolation;
