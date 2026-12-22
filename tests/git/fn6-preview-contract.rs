use codevalanche_projects::{registry, ProjectsContext};
use codevalanche_workspace_preview::PreviewAuthority;
use codevalanche_workspace_preview::{policy, PreviewService, ROUTES};
use codevalanche_workspace_web_core::*;
use serde_json::json;
use serde_json::Value;
use std::collections::BTreeMap;
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

/// The tests share one process and start children in parallel. On Unix a child
/// holds a copy of every open listener from its fork until its exec, so a port
/// that was just closed can look taken for a moment. A port that stays taken
/// still fails here.
fn port_released(port: u16) -> bool {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct Guard;
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
struct FixedClock;
impl Clock for FixedClock {
    fn now(&self) -> String {
        "2026-10-28T20:00:00.000Z".into()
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
        panic!("static preview must not resolve Node")
    }
}
struct NoSecondNode(Arc<std::sync::atomic::AtomicUsize>);
impl NodeRuntimeProvider for NoSecondNode {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Err(ProjectsError::new(
            500,
            "fixture_second_vite",
            "A second preview process was requested.",
        ))
    }
}
struct WorkspaceServer {
    port: u16,
    root: PathBuf,
}
impl PreviewAuthority for WorkspaceServer {
    fn workspace_dev_servers(
        &self,
        _: &Context,
        _: &str,
        root: &Path,
    ) -> WebResult<Vec<codevalanche_workspace_preview::WorkspaceDevServer>> {
        assert_eq!(
            fs::canonicalize(root).unwrap(),
            fs::canonicalize(&self.root).unwrap()
        );
        Ok(vec![codevalanche_workspace_preview::WorkspaceDevServer {
            port: self.port,
        }])
    }
    fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        Ok(())
    }
    fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
        Ok(())
    }
}

#[test]
fn workspace_owned_server_is_adopted_without_second_node_process() {
    let (_temp, mut ctx, manifest) = fixture(true);
    let root = Path::new(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let public = root.join("public");
    fs::create_dir(&public).unwrap();
    fs::write(
        public.join("index.html"),
        r#"<!doctype html><script type="module" src="/main.js"></script>"#,
    )
    .unwrap();
    fs::write(public.join("main.js"), "document.body.dataset.ready='yes';").unwrap();
    let mut agent =
        codevalanche_static_preview::StaticPreviewServer::start(&public, 0, "agent-owned").unwrap();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    ctx.nodes = Arc::new(NoSecondNode(calls.clone()));
    let service = PreviewService::with_authority(Arc::new(WorkspaceServer {
        port: agent.port(),
        root: root.into(),
    }));
    service
        .start(&ctx, manifest["id"].as_str().unwrap(), None, false)
        .unwrap();
    let running = wait_running(&service, &ctx, &manifest);
    assert_eq!(running["runtimeKind"], "vite");
    assert_eq!(
        calls.load(Ordering::Relaxed),
        0,
        "adoption must precede Node discovery and spawn"
    );
    service
        .stop(&ctx, manifest["id"].as_str().unwrap(), None)
        .unwrap();
    assert!(
        TcpStream::connect(("127.0.0.1", agent.port())).is_ok(),
        "preview owns its proxy, not the agent server"
    );
    agent.shutdown().unwrap();
}

#[test]
fn unrelated_local_server_cannot_be_adopted_without_the_workspace_nonce() {
    let (_temp, mut ctx, manifest) = fixture(true);
    let root = Path::new(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let other = ctx.projects.home_dir.join("other");
    fs::create_dir(&other).unwrap();
    fs::write(
        other.join("index.html"),
        "<!doctype html><h1>Unrelated project</h1>",
    )
    .unwrap();
    let mut unrelated =
        codevalanche_static_preview::StaticPreviewServer::start(&other, 0, "unrelated").unwrap();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    ctx.nodes = Arc::new(NoSecondNode(calls.clone()));
    let service = PreviewService::with_authority(Arc::new(WorkspaceServer {
        port: unrelated.port(),
        root: root.into(),
    }));
    service
        .start(&ctx, manifest["id"].as_str().unwrap(), None, false)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let session = service
            .session(&ctx, manifest["id"].as_str().unwrap())
            .unwrap();
        if session["status"] == "failed" {
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        calls.load(Ordering::Relaxed),
        1,
        "an unrelated HTML listener is not workspace evidence"
    );
    unrelated.shutdown().unwrap();
}

#[test]
fn workspace_readiness_waits_for_the_first_module_dependencies() {
    let (_temp, mut ctx, manifest) = fixture(true);
    let root = Path::new(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let public = root.join("public");
    fs::create_dir(&public).unwrap();
    fs::write(
        public.join("index.html"),
        r#"<!doctype html><script type="module" src="/main.js"></script>"#,
    )
    .unwrap();
    fs::write(
        public.join("main.js"),
        "import './missing.js'; document.body.dataset.ready='yes';",
    )
    .unwrap();
    let mut agent =
        codevalanche_static_preview::StaticPreviewServer::start(&public, 0, "agent-owned").unwrap();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    ctx.nodes = Arc::new(NoSecondNode(calls.clone()));
    let service = PreviewService::with_authority(Arc::new(WorkspaceServer {
        port: agent.port(),
        root: root.into(),
    }));
    service
        .start(&ctx, manifest["id"].as_str().unwrap(), None, false)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let session = service
            .session(&ctx, manifest["id"].as_str().unwrap())
            .unwrap();
        if session["status"] != "installing" {
            assert_eq!(
                session["status"], "starting",
                "HTML and a marker alone cannot certify the first module graph"
            );
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    fs::write(public.join("missing.js"), "export const ready=true;").unwrap();
    wait_running(&service, &ctx, &manifest);
    assert_eq!(
        calls.load(Ordering::Relaxed),
        0,
        "warming the agent's server must not spawn another Vite"
    );
    service
        .stop(&ctx, manifest["id"].as_str().unwrap(), None)
        .unwrap();
    agent.shutdown().unwrap();
}

#[test]
fn large_application_graph_does_not_leave_a_ready_entry_starting_forever() {
    let (_temp, mut ctx, manifest) = fixture(true);
    let root = Path::new(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let public = root.join("public");
    fs::create_dir(&public).unwrap();
    fs::write(
        public.join("index.html"),
        r#"<!doctype html><script type="module" src="/main.js"></script>"#,
    )
    .unwrap();
    fs::write(public.join("main.js"), "import './dep0.js';").unwrap();
    for index in 0..300 {
        fs::write(
            public.join(format!("dep{index}.js")),
            if index == 299 {
                "export const ready=true;".into()
            } else {
                format!("import './dep{}.js';", index + 1)
            },
        )
        .unwrap();
    }
    let mut agent =
        codevalanche_static_preview::StaticPreviewServer::start(&public, 0, "agent-owned").unwrap();
    ctx.nodes = Arc::new(NoSecondNode(Arc::new(std::sync::atomic::AtomicUsize::new(
        0,
    ))));
    let service = PreviewService::with_authority(Arc::new(WorkspaceServer {
        port: agent.port(),
        root: root.into(),
    }));
    service
        .start(&ctx, manifest["id"].as_str().unwrap(), None, false)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let session = service
            .session(&ctx, manifest["id"].as_str().unwrap())
            .unwrap();
        if session["status"] == "running" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "readiness must not require the entire application graph: {session}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    service
        .stop(&ctx, manifest["id"].as_str().unwrap(), None)
        .unwrap();
    agent.shutdown().unwrap();
}

#[test]
fn workspace_owned_server_waits_for_a_delayed_public_marker() {
    use std::io::{BufRead, BufReader};
    let (_temp, mut ctx, manifest) = fixture(true);
    let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = Arc::new(AtomicBool::new(false));
    let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    struct Server(Arc<AtomicBool>, Option<std::thread::JoinHandle<()>>);
    impl Drop for Server {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
            self.1.take().unwrap().join().unwrap();
        }
    }
    let (stopping, hits, public) = (stop.clone(), requests.clone(), root.join("public"));
    let _server = Server(
        stop,
        Some(std::thread::spawn(move || {
            while !stopping.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                stream
                    .set_read_timeout(Some(Duration::from_millis(200)))
                    .unwrap();
                let mut request = String::new();
                let mut reader = BufReader::new(&stream);
                if reader.read_line(&mut request).unwrap_or(0) == 0 {
                    continue;
                }
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                }
                drop(reader);
                let path = request.split_whitespace().nth(1).unwrap_or("/");
                let (status, kind, body) = if path.starts_with("/__codevalanche-preview-readiness/")
                {
                    if hits.fetch_add(1, Ordering::Relaxed) == 0 {
                        (404, "text/html", "Not observed yet".into())
                    } else {
                        (
                            200,
                            "text/plain",
                            fs::read_to_string(public.join(path.trim_start_matches('/'))).unwrap(),
                        )
                    }
                } else if path == "/main.js" {
                    (
                        200,
                        "application/javascript",
                        "document.body.dataset.ready='yes';".into(),
                    )
                } else {
                    (
                        200,
                        "text/html",
                        r#"<!doctype html><script type="module" src="/main.js"></script>"#.into(),
                    )
                };
                let _ = write!(stream, "HTTP/1.1 {status} Result\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        })),
    );
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    ctx.nodes = Arc::new(NoSecondNode(calls.clone()));
    let service = PreviewService::with_authority(Arc::new(WorkspaceServer { port, root }));
    service
        .start(&ctx, manifest["id"].as_str().unwrap(), None, false)
        .unwrap();
    wait_running(&service, &ctx, &manifest);
    assert_eq!(
        calls.load(Ordering::Relaxed),
        0,
        "a public-file watcher race must not launch a second Vite"
    );
    assert!(requests.load(Ordering::Relaxed) >= 2);
    service
        .stop(&ctx, manifest["id"].as_str().unwrap(), None)
        .unwrap();
}
#[test]
fn owned_preview_proof_requires_current_exact_proxy_and_root() {
    let (_temp, ctx, manifest) = fixture(false);
    let wid = manifest["id"].as_str().unwrap();
    let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
    std::fs::write(root.join("index.html"), "<p>owned</p>").unwrap();
    let service = PreviewService::with_authority(Arc::new(Authority(Mutex::new(vec![]))));
    service.start(&ctx, &wid, None, true).unwrap();
    let session = wait_running(&service, &ctx, &manifest);
    let manifest = ctx.workspace(&wid, "workspace.preview").unwrap();
    let url = session["url"].as_str().unwrap();
    assert!(
        service
            .owned_browser(&ctx, &manifest, "synthetic-run", &root, url)
            .unwrap()
            .is_some(),
        "The running owner must issue a capability for its exact managed Preview"
    );
    assert!(service
        .owned_browser(
            &ctx,
            &manifest,
            "synthetic-run",
            &root,
            "https://example.invalid/"
        )
        .unwrap()
        .is_none());
    assert!(service
        .owned_browser(
            &ctx,
            &manifest,
            "synthetic-run",
            &root,
            "http://127.0.0.1:1/"
        )
        .unwrap()
        .is_none());
    assert!(service
        .owned_browser(&ctx, &manifest, "synthetic-run", &root.join("foreign"), url)
        .unwrap()
        .is_none());
    let mut foreign = ctx.clone();
    foreign.projects.owner_id = "other-user".into();
    assert!(!matches!(
        service.owned_browser(&foreign, &manifest, "synthetic-run", &root, url),
        Ok(Some(_))
    ));
    foreign.projects.tenant_id = "other-tenant".into();
    assert!(!matches!(
        service.owned_browser(&foreign, &manifest, "synthetic-run", &root, url),
        Ok(Some(_))
    ));
    let alias = url.replace("127.0.0.1", "127.1");
    assert!(service
        .owned_browser(&ctx, &manifest, "synthetic-run", &root, &alias)
        .unwrap()
        .is_none());
    service.stop(&ctx, &wid, None).unwrap();
    assert!(service
        .owned_browser(&ctx, &manifest, "synthetic-run", &root, url)
        .unwrap()
        .is_none());
}

#[test]
fn owned_preview_without_a_browser_stops_and_releases_its_port() {
    let (_temp, ctx, manifest) = fixture(false);
    let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("index.html"), "no browser fixture").unwrap();
    let service = PreviewService::new();
    let id = manifest["id"].as_str().unwrap();
    service.start(&ctx, id, None, true).unwrap();
    let running = wait_running(&service, &ctx, &manifest);
    let port = running["port"].as_u64().unwrap() as u16;
    assert_eq!(service.stop(&ctx, id, None).unwrap()["status"], "stopped");
    assert!(port_released(port));
}

#[test]
fn owned_preview_stop_revokes_registration_and_drains_pinned_work_before_close() {
    use codevalanche_workspace_preview::OwnedPreviewBrowser;
    use std::sync::{mpsc, Weak};
    struct Browser {
        service: Weak<PreviewService>,
        context: Context,
        id: String,
        port: u16,
        cancelled: mpsc::Sender<bool>,
        closed: mpsc::Sender<bool>,
    }
    impl OwnedPreviewBrowser for Browser {
        fn identity(&self) -> usize {
            1
        }
        fn cancel(&self) {
            // Reentrant read must not be called under the Preview owner mutex.
            let visible = self
                .service
                .upgrade()
                .unwrap()
                .session(&self.context, &self.id)
                .is_ok();
            self.cancelled.send(visible).unwrap();
        }
        fn close_confirmed(&self) -> WebResult<()> {
            self.closed
                .send(std::net::TcpListener::bind(("127.0.0.1", self.port)).is_err())
                .unwrap();
            Ok(())
        }
    }
    let (_temp, ctx, manifest) = fixture(false);
    let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("index.html"), "owned preview fixture").unwrap();
    let service = Arc::new(PreviewService::with_authority(Arc::new(
        Authority::default(),
    )));
    let id = manifest["id"].as_str().unwrap();
    service.start(&ctx, id, None, true).unwrap();
    let session = wait_running(&service, &ctx, &manifest);
    let port = session["port"].as_u64().unwrap() as u16;
    let proof = service
        .owned_browser(
            &ctx,
            &manifest,
            "pinned-run",
            &root,
            session["url"].as_str().unwrap(),
        )
        .unwrap()
        .unwrap();
    let (cancelled, observed_cancel) = mpsc::channel();
    let (closed, observed_close) = mpsc::channel();
    let browser = Arc::new(Browser {
        service: Arc::downgrade(&service),
        context: ctx.clone(),
        id: id.into(),
        port,
        cancelled,
        closed,
    });
    let pin = proof.enter(browser.clone(), || Ok(())).unwrap();
    std::thread::scope(|threads| {
        let stop = threads.spawn(|| service.stop(&ctx, id, None));
        let observed_reentry = observed_cancel.recv_timeout(Duration::from_secs(3));
        let late = proof.enter(browser.clone(), || panic!("revoked launch cannot publish"));
        let premature = observed_close.try_recv();
        let retained = std::net::TcpListener::bind(("127.0.0.1", port)).is_err();
        drop(pin);
        assert_eq!(stop.join().unwrap().unwrap()["status"], "stopped");
        assert!(observed_reentry.unwrap());
        assert!(late.is_err());
        assert!(matches!(premature, Err(mpsc::TryRecvError::Empty)));
        assert!(retained);
        assert!(observed_close.recv_timeout(Duration::from_secs(3)).unwrap());
    });
    assert!(port_released(port));
}

#[derive(Default)]
struct Authority(Mutex<Vec<String>>);

#[test]
fn owned_preview_stop_keeps_proxy_when_browser_close_is_unconfirmed() {
    struct CloseAuthority(AtomicBool);
    impl PreviewAuthority for CloseAuthority {
        fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
            Ok(())
        }
        fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
            if self.0.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err(ProjectsError::new(
                    503,
                    "browser_close_unconfirmed",
                    "Synthetic browser close is unconfirmed.",
                ))
            }
        }
    }
    let (_temp, ctx, manifest) = fixture(false);
    fs::write(
        Path::new(manifest["rootDir"].as_str().unwrap()).join("index.html"),
        "owned preview fixture",
    )
    .unwrap();
    let authority = Arc::new(CloseAuthority(AtomicBool::new(false)));
    let service = PreviewService::with_authority(authority.clone());
    let id = manifest["id"].as_str().unwrap();
    service.start(&ctx, id, None, true).unwrap();
    let running = wait_running(&service, &ctx, &manifest);
    let port = running["port"].as_u64().unwrap() as u16;
    let refused = service.stop(&ctx, id, None).is_err();
    let restart_refused = service.start(&ctx, id, None, true).is_err();
    let retained = std::net::TcpListener::bind(("127.0.0.1", port)).is_err();
    authority.0.store(true, Ordering::Release);
    service.stop(&ctx, id, None).unwrap();
    assert!(refused, "Stop must report an unconfirmed browser close");
    assert!(
        restart_refused,
        "a failed Stop cannot be replaced by a newer launch"
    );
    assert!(
        retained,
        "the owned proxy port must stay reserved until browser close confirms"
    );
}
impl PreviewAuthority for Authority {
    fn human_control(&self, _: &Context, _: &str, reason: &str) -> WebResult<()> {
        self.0.lock().unwrap().push(reason.into());
        Ok(())
    }
    fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
        self.0.lock().unwrap().push("dispose".into());
        Ok(())
    }
}

#[test]
fn ipv6_only_workspace_server_is_borrowed_for_http_modules_websocket_and_liveness() {
    use std::io::{BufRead, BufReader};
    let (_temp, mut ctx, manifest) = fixture(true);
    let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let listener = std::net::TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, 0))
        .expect("the test requires IPv6 loopback");
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(
        TcpStream::connect(("127.0.0.1", port)).is_err(),
        "the server must really be IPv6-only"
    );
    let stop = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(Vec::new()));
    struct Server(Arc<AtomicBool>, Option<std::thread::JoinHandle<()>>);
    impl Drop for Server {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
            self.1.take().unwrap().join().unwrap();
        }
    }
    let (stopping, requests, public) = (stop.clone(), seen.clone(), root.join("public"));
    let server = Server(
        stop,
        Some(std::thread::spawn(move || {
            while !stopping.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let mut host = String::new();
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                    if header.to_ascii_lowercase().starts_with("host:") {
                        host = header[5..].trim().to_string();
                    }
                }
                drop(reader);
                requests.lock().unwrap().push((path.clone(), host));
                if path == "/hmr" {
                    write!(stream, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").unwrap();
                    let mut payload = [0; 5];
                    if stream.read_exact(&mut payload).is_ok() {
                        assert_eq!(&payload, b"ping!");
                        stream.write_all(b"pong!").unwrap();
                    }
                    continue;
                }
                if path == "/redirect" {
                    write!(stream, "HTTP/1.1 302 Found\r\nLocation: http://[::1]:{port}/owned\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                let (kind, body) = if path.starts_with("/__codevalanche-preview-readiness/") {
                    (
                        "text/plain",
                        fs::read_to_string(public.join(path.trim_start_matches('/'))).unwrap(),
                    )
                } else if path == "/main.js" {
                    ("application/javascript", "import './dep.js';".into())
                } else if path == "/dep.js" {
                    ("application/javascript", "export const ready=true;".into())
                } else {
                    ("text/html", r#"<!doctype html><h1>Owned IPv6 app</h1><script type="module" src="/main.js"></script>"#.into())
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        })),
    );
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    ctx.nodes = Arc::new(NoSecondNode(calls.clone()));
    let service = PreviewService::with_authority(Arc::new(WorkspaceServer { port, root }));
    let id = manifest["id"].as_str().unwrap();
    service.start(&ctx, id, None, false).unwrap();
    let running = wait_running(&service, &ctx, &manifest);
    assert_eq!(
        calls.load(Ordering::Relaxed),
        0,
        "an IPv6-only agent server must not trigger a second Vite"
    );
    assert_eq!(
        service.session(&ctx, id).unwrap()["status"],
        "running",
        "borrowed liveness must use IPv6 too"
    );
    let proxy_port = running["port"].as_u64().unwrap() as u16;
    assert!(service
        .owned_browser(
            &ctx,
            &manifest,
            "borrowed",
            &PathBuf::from(manifest["rootDir"].as_str().unwrap()),
            running["url"].as_str().unwrap()
        )
        .unwrap()
        .is_none());
    assert!(http(proxy_port, "/", "").contains("Owned IPv6 app"));
    assert!(http(proxy_port, "/redirect", "")
        .to_ascii_lowercase()
        .contains("location: /owned\r\n"));
    let mut socket = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    write!(socket, "GET /hmr HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").unwrap();
    let mut head = vec![];
    let mut one = [0];
    while !head.ends_with(b"\r\n\r\n") {
        socket.read_exact(&mut one).unwrap();
        head.push(one[0]);
    }
    assert!(String::from_utf8(head).unwrap().contains("101"));
    socket.write_all(b"ping!").unwrap();
    let mut payload = [0; 5];
    if let Err(error) = socket.read_exact(&mut payload) {
        panic!(
            "IPv6 websocket response: {error}; requests {:?}",
            seen.lock().unwrap()
        );
    }
    assert_eq!(&payload, b"pong!");
    socket.shutdown(std::net::Shutdown::Both).unwrap();
    let requests = seen.lock().unwrap();
    for path in ["/main.js", "/dep.js", "/hmr"] {
        assert!(
            requests
                .iter()
                .any(|(p, h)| p == path && h == &format!("[::1]:{port}")),
            "missing IPv6 request for {path}: {requests:?}"
        );
    }
    drop(requests);
    drop(server);
    assert_eq!(
        service.session(&ctx, id).unwrap()["status"],
        "stopped",
        "losing the borrowed IPv6 listener ends its preview"
    );
}
pub(crate) fn fixture(external: bool) -> (tempfile::TempDir, Context, Value) {
    fixture_in(external, None)
}
fn fixture_in(external: bool, base: Option<PathBuf>) -> (tempfile::TempDir, Context, Value) {
    static NEXT_RANGE: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(25000);
    let task_port_base = loop {
        let base = NEXT_RANGE.fetch_add(4, Ordering::Relaxed) as u16;
        let Ok(a) = std::net::TcpListener::bind(("127.0.0.1", base)) else {
            continue;
        };
        let Ok(b) = std::net::TcpListener::bind(("127.0.0.1", base + 1)) else {
            continue;
        };
        drop(a);
        drop(b);
        break base;
    };
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "CARGO_TARGET_DIR must explicitly point outside the worktree before FN6 tests"
    );
    let base = base.unwrap_or_else(|| {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(4)
            .expect("fixture manifest is four levels below the repository root")
            .join(".fn6-tools/tmp")
    });
    fs::create_dir_all(&base).unwrap();
    let temp = tempfile::tempdir_in(base).unwrap();
    let projects = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "synthetic-tenant".into(),
        owner_id: "synthetic-owner".into(),
        now: "2026-10-28T20:00:00.000Z".into(),
        authorization: None,
    };
    fs::create_dir_all(&projects.home_dir).unwrap();
    fs::create_dir_all(&projects.profile_dir).unwrap();
    let mut request = json!({"name":"Native preview fixture","fidelityMode":"close"});
    if external {
        let root = projects.home_dir.join("adopted");
        fs::create_dir(&root).unwrap();
        request["rootDir"] = json!(root);
    }
    let m = registry::handle(&projects, "POST", None, &BTreeMap::new(), &request).unwrap()
        ["workspace"]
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
                task_port_base.to_string(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(),
                "2".into(),
            ),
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
fn params(m: &Value) -> Params {
    Params {
        workspace_id: Some(m["id"].as_str().unwrap().into()),
        number: None,
    }
}
fn request(m: &Value, method: &str, suffix: &str, body: &Value) -> Request {
    Request::json_request(
        method,
        &format!(
            "/api/codevalanche/workspaces/{}/{}",
            m["id"].as_str().unwrap(),
            suffix
        ),
        body,
    )
    .unwrap()
}
/// Asks until `ready` returns a value; `Err` says what is still being waited for.
fn poll<T>(seconds: u64, mut ready: impl FnMut() -> Result<T, String>) -> T {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        match ready() {
            Ok(value) => return value,
            Err(waiting) => assert!(Instant::now() < deadline, "timed out: {waiting}"),
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
pub(crate) fn wait_running(service: &PreviewService, ctx: &Context, m: &Value) -> Value {
    let s = poll(20, || {
        let s = service.session(ctx, m["id"].as_str().unwrap()).unwrap();
        match s["status"].as_str() {
            Some("installing" | "starting") => Err(format!("preview readiness: {s}")),
            _ => Ok(s),
        }
    });
    assert_eq!(
        s["status"],
        "running",
        "{s}\n{}",
        service.logs(ctx, m["id"].as_str().unwrap(), 120).unwrap()
    );
    s
}
fn http(port: u16, path: &str, extra: &str) -> String {
    let mut socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(
        socket,
        "GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n{extra}\r\n"
    )
    .unwrap();
    let mut body = String::new();
    socket.read_to_string(&mut body).unwrap();
    body
}

#[test]
fn static_lifecycle_is_native_external_metadata_and_inspector_survive() {
    let (_t, ctx, m) = fixture(true);
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(
        root.join("index.html"),
        "<!doctype html><html><head><title>Fixture</title></head><body>native proof</body></html>",
    )
    .unwrap();
    let hooks = Arc::new(Authority::default());
    let service = PreviewService::with_authority(hooks.clone());
    let id = m["id"].as_str().unwrap();
    let idle = service.session(&ctx, id).unwrap();
    assert_eq!(idle["status"], "idle");
    assert!(!root.join(".creator").exists());
    assert_eq!(
        service.logs(&ctx, id, 120).unwrap()["unavailableReason"],
        "missing_log_file"
    );
    let grant = json!({"kind":"codevalanche-studio-preview-start-approval:v2","verified":true,"workspaceId":id,"category":"browser_preview","source":"user_approved_once"});
    let initial = service.handle(
        &ctx,
        &request(
            &m,
            "POST",
            "preview",
            &json!({"action":"start","permissionGrant":grant}),
        ),
        &params(&m),
    );
    assert_eq!(initial.status, 200, "{:?}", initial.body);
    assert_eq!(initial.body["session"]["status"], "installing");
    let running = wait_running(&service, &ctx, &m);
    assert_eq!(running["runtimeKind"], "static");
    assert_eq!(running["pid"], Value::Null);
    let port = running["port"].as_u64().unwrap() as u16;
    let content = http(port, "/", "Origin: null\r\nCookie: unrelated=secret\r\n");
    assert!(content.contains("native proof"));
    assert!(content.contains("data-codevalanchev2-preview-inspector"));
    assert!(content.contains("content-security-policy: default-src 'self'"));
    assert!(content.contains("access-control-allow-origin: null"));
    assert!(http(port, "/.env", "").starts_with("HTTP/1.1 403"));
    assert_eq!(
        service.start(&ctx, id, None, false).unwrap()["launchId"],
        running["launchId"]
    );
    assert_eq!(
        service.stop(&ctx, id, Some("someone-else")).unwrap()["status"],
        "running"
    );
    let stopped = service.handle(
        &ctx,
        &request(&m, "POST", "preview", &json!({"action":"stop"})),
        &params(&m),
    );
    assert_eq!(stopped.body["session"]["status"], "stopped");
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(
        *hooks.0.lock().unwrap(),
        vec!["preview_start", "preview_stop", "dispose"]
    );
    assert!(!root.join(".creator").exists());
    eprintln!(
        "FN6_STATIC_PROOF {}",
        json!({"runtimeKind":"static","nodeResolved":false,"pid":running["pid"],"port":port,"stopped":true,"metadataExternal":true})
    );
}

#[test]
fn stale_approval_tenant_and_isolation_guards_precede_runtime() {
    let (_t, mut ctx, m) = fixture(false);
    let hooks = Arc::new(Authority::default());
    let service = PreviewService::with_authority(hooks.clone());
    let missing = service.handle(
        &ctx,
        &request(&m, "POST", "preview", &json!({"action":"start"})),
        &params(&m),
    );
    assert_eq!(missing.status, 403);
    assert_eq!(missing.body["permissionStatus"], "approval_required");
    assert!(hooks.0.lock().unwrap().is_empty());
    let stale = service.handle(
        &ctx,
        &request(
            &m,
            "POST",
            "preview?expectedWorkspaceId=other",
            &json!({"action":"start"}),
        ),
        &params(&m),
    );
    assert_eq!(stale.status, 409);
    assert_eq!(stale.body["code"], "workspace_authority_mismatch");
    ctx.environment.insert(
        "CODEVALANCHE_REQUIRE_PREVIEW_HARD_SANDBOX".into(),
        "1".into(),
    );
    assert!(service
        .start(&ctx, m["id"].as_str().unwrap(), None, false)
        .unwrap_err()
        .message
        .starts_with("preview_hard_sandbox_required"));
    ctx.projects.tenant_id = "other-tenant".into();
    assert!(service.session(&ctx, m["id"].as_str().unwrap()).is_err());
}

#[test]
fn log_reads_are_bounded_redacted_and_launch_bound() {
    let (_t, ctx, m) = fixture(false);
    let service = PreviewService::new();
    let id = m["id"].as_str().unwrap();
    let path = PathBuf::from(
        service.session(&ctx, id).unwrap()["logPath"]
            .as_str()
            .unwrap(),
    );
    let mut log = "x".repeat(70_000);
    log.push('\n');
    for i in 0..30 {
        log.push_str(&format!("line-{i}: TOKEN=sensitive ghp_abcdef\n"))
    }
    fs::write(path, log).unwrap();
    let logs = service.logs(&ctx, id, 10).unwrap();
    assert_eq!(logs["log"].as_str().unwrap().lines().count(), 9);
    assert!(!logs["log"].as_str().unwrap().contains("sensitive"));
    assert_eq!(logs["launch"]["workspaceId"], m["id"]);
    assert_eq!(logs["launch"]["launchId"], Value::Null);
}

#[test]
fn proxy_strips_credentials_response_state_and_rewrites_local_redirects() {
    use std::net::TcpListener;
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let target = listener.local_addr().unwrap().port();
    let received = Arc::new(Mutex::new(String::new()));
    let copy = received.clone();
    let server = std::thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let mut bytes = vec![];
        let mut one = [0];
        while !bytes.ends_with(b"\r\n\r\n") {
            s.read_exact(&mut one).unwrap();
            bytes.push(one[0]);
        }
        *copy.lock().unwrap() = String::from_utf8(bytes).unwrap();
        write!(s,"HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://127.0.0.1:{target}/next?a=1\r\nSet-Cookie: stolen=yes\r\nWWW-Authenticate: Basic\r\nContent-Security-Policy: unsafe\r\nConnection: close\r\n\r\n").unwrap();
    });
    let proxy = codevalanche_workspace_preview::proxy::PreviewProxy::start(
        target,
        Duration::from_secs(1),
        vec![],
    )
    .unwrap();
    let response=http(proxy.port(),"/","Cookie: profile=secret\r\nAuthorization: Bearer value\r\nX-Codevalanche-Desktop-Token: secret\r\nOrigin: null\r\n");
    server.join().unwrap();
    let headers = received.lock().unwrap().to_ascii_lowercase();
    assert!(!headers.contains("secret"));
    assert!(!headers.contains("authorization"));
    assert!(!response.to_ascii_lowercase().contains("set-cookie"));
    assert!(!response.contains("WWW-Authenticate"));
    assert!(response.contains("location: /next?a=1"));
    assert!(response.contains("form-action 'none'"));
}

#[test]
fn proxy_owns_pending_connections_and_compressed_html() {
    use std::net::TcpListener;
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let target = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let mut request = vec![];
        let mut one = [0];
        while !request.ends_with(b"\r\n\r\n") {
            s.read_exact(&mut one).unwrap();
            request.push(one[0]);
        }
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder
            .write_all(b"<html><head></head><body>compressed proof</body></html>")
            .unwrap();
        let bytes = encoder.finish().unwrap();
        write!(s,"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",bytes.len()).unwrap();
        s.write_all(&bytes).unwrap();
    });
    let mut proxy = codevalanche_workspace_preview::proxy::PreviewProxy::start(
        target,
        Duration::from_secs(1),
        vec![],
    )
    .unwrap();
    let port = proxy.port();
    let response = http(port, "/", "");
    server.join().unwrap();
    assert!(response.contains("compressed proof"), "{response}");
    assert!(response.contains("data-codevalanchev2-preview-inspector"));
    assert!(!response.contains("content-encoding: gzip"));
    let mut pending = TcpStream::connect(("127.0.0.1", port)).unwrap();
    pending.write_all(b"GET / HTTP/1.1\r\n").unwrap();
    let began = Instant::now();
    proxy.shutdown();
    assert!(began.elapsed() < Duration::from_secs(2));
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
}

#[test]
fn visual_proof_detection_and_cancelled_preparation_are_optional() {
    let (_t, ctx, m) = fixture(false);
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(root.join("index.html"), "static only").unwrap();
    assert_eq!(
        codevalanche_workspace_preview::detect_visual_proof(root, None),
        (false, None)
    );
    fs::write(
        root.join("package.json"),
        serde_json::to_vec(&json!({"scripts":{"dev":"vite"},"devDependencies":{"vite":"8.0.0"}}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        codevalanche_workspace_preview::detect_visual_proof(root, None),
        (true, None)
    );
    let service = PreviewService::new();
    let req = request(&m, "POST", "visual-proof", &json!({"enabled":true}));
    req.cancelled.store(true, Ordering::Release);
    let result = service.handle(&ctx, &req, &params(&m));
    assert_eq!(result.body, json!({"ok":true,"status":"unavailable"}));
    assert_eq!(
        service.session(&ctx, m["id"].as_str().unwrap()).unwrap()["status"],
        "idle"
    );
}

#[test]
fn real_vite_lifecycle_uses_supplied_human_node_and_owned_process() {
    let Some(source) = std::env::var_os("FN6_PREVIEW_VITE_FIXTURE") else {
        return;
    };
    let target = PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap());
    assert!(target.is_absolute());
    let (_t, mut ctx, m) = fixture_in(true, Some(target.join("tmp/vite-contract")));
    let root = Path::new(m["rootDir"].as_str().unwrap());
    // The synthetic package and node_modules fixture are explicitly supplied; no profile or auth discovery.
    fs::copy(
        Path::new(&source).join("package.json"),
        root.join("package.json"),
    )
    .unwrap();
    fs::copy(
        Path::new(&source).join("index.html"),
        root.join("index.html"),
    )
    .unwrap();
    fn copy_tree(source: &Path, target: &Path) {
        fs::create_dir_all(target).unwrap();
        for entry in fs::read_dir(source).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let dest = target.join(entry.file_name());
            if path.is_dir() {
                copy_tree(&path, &dest)
            } else {
                fs::copy(path, dest).unwrap();
            }
        }
    }
    copy_tree(
        &Path::new(&source).join("node_modules"),
        &root.join("node_modules"),
    );
    #[cfg(windows)]
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(value) = std::env::var(key) {
            ctx.environment.insert(key.into(), value);
        }
    }
    ctx.nodes=Arc::new(HumanNodeProvider{input:serde_json::from_value(json!({"framework":"vite","candidatePaths":[std::env::var("FN6_PREVIEW_NODE").expect("FN6_PREVIEW_NODE required with real Vite fixture")],"env":ctx.environment,"locale":"en"})).unwrap()});
    let qualified = ctx
        .nodes
        .resolve(NodePurpose::PreviewVite, &AtomicBool::new(false))
        .unwrap();
    let expected_node = std::env::var("FN6_PREVIEW_NODE_VERSION").unwrap_or_else(|_| "24.18.1".into());
    assert_eq!(qualified.version, expected_node);
    assert!(!qualified.managed);
    let vite: Value =
        serde_json::from_slice(&fs::read(root.join("node_modules/vite/package.json")).unwrap())
            .unwrap();
    let expected_vite = std::env::var("FN6_PREVIEW_VITE_VERSION").unwrap_or_else(|_| "8.0.0".into());
    assert_eq!(vite["version"], expected_vite);
    let service = PreviewService::with_authority(Arc::new(Authority::default()));
    let initial = service
        .start(&ctx, m["id"].as_str().unwrap(), None, false)
        .unwrap();
    let running = wait_running(&service, &ctx, &m);
    assert_eq!(running["runtimeKind"], "vite");
    assert_eq!(running["launchId"], initial["launchId"]);
    assert!(running["pid"].as_u64().unwrap() > 0);
    let port = running["port"].as_u64().unwrap() as u16;
    #[cfg(windows)]
    assert!(service
        .owned_browser(&ctx, &m, "real-vite-contract", root, running["url"].as_str().unwrap())
        .unwrap()
        .is_some(), "the real managed Vite listener can establish a guarded Preview");
    assert!(http(port, "/", "").contains("FN6 real Vite"));
    assert!(
        root.join("public/__codevalanche-preview-readiness")
            .exists()
            == false
    );
    assert!(!root.join(".creator").exists());
    let stopped = service.stop(&ctx, m["id"].as_str().unwrap(), None).unwrap();
    assert_eq!(stopped["status"], "stopped");
    // A parallel test can be given the freed port for a moment.
    poll(10, || match TcpStream::connect(("127.0.0.1", port)) {
        Ok(_) => Err(format!("the stopped Vite server still answers on port {port}")),
        Err(_) => Ok(()),
    });
    eprintln!(
        "FN6_VITE_PROOF {}",
        json!({"runtimeKind":"vite","nodeVersion":qualified.version,"managed":qualified.managed,"viteVersion":vite["version"],"pid":running["pid"],"port":port,"stopped":true,"metadataExternal":true})
    );
}

#[cfg(windows)]
#[test]
fn managed_preview_refuses_a_foreign_replacement_before_forwarding_bytes() {
    use std::net::TcpListener;

    struct FixtureNode(PathBuf);
    impl NodeRuntimeProvider for FixtureNode {
        fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
            Ok(NodeRuntime {
                executable: self.0.clone(),
                version: "synthetic".into(),
                managed: false,
                env: BTreeMap::new(),
            })
        }
    }
    let (_temp, mut ctx, manifest) = fixture(false);
    let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
    let id = manifest["id"].as_str().unwrap();
    let node = PathBuf::from(
        std::env::var_os("FN6_PREVIEW_NODE")
            .or_else(|| std::env::var_os("FN6_NODE_EXECUTABLE"))
            .expect("supply the owned Node fixture via FN6_PREVIEW_NODE or FN6_NODE_EXECUTABLE"),
    );
    assert!(node.is_absolute() && node.is_file());
    ctx.nodes = Arc::new(FixtureNode(node));
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(value) = std::env::var(key) {
            ctx.environment.insert(key.into(), value);
        }
    }
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
    let bin = root.join("node_modules/vite/bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("vite.js"), r#"
const http = require('node:http');
const fs = require('node:fs');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/__codevalanche-preview-readiness/')) {
    res.end(fs.readFileSync('public' + req.url));
  } else if (req.url === '/main.js') {
    res.setHeader('content-type', 'text/javascript');
    res.end('export {}');
  } else if (req.url === '/close-listener') {
    res.end('released');
    server.close(() => fs.writeFileSync('released.txt', 'yes'));
  } else {
    res.setHeader('content-type', 'text/html');
    res.end('<h1>MANAGED_OWNER</h1><script type="module" src="/main.js"></script>');
  }
});
server.listen(port, '127.0.0.1', () => fs.writeFileSync('target-port.txt', String(port)));
setInterval(() => {}, 60000);
"#).unwrap();
    // A second preview starts a child while the first still owns its port.
    // The child must not keep the first listener alive after shutdown.
    let mut neighbor = codevalanche_workspace_preview::proxy::PreviewProxy::start(
        1, Duration::from_secs(1), vec![],
    ).unwrap();
    let neighbor_port = neighbor.port();
    let mut server =
        codevalanche_static_preview::StaticPreviewServer::start(&root, 0, "neighbor").unwrap();
    let server_port = server.port();
    let service = PreviewService::with_authority(Arc::new(Authority::default()));
    service.start(&ctx, id, None, false).unwrap();
    let running = wait_running(&service, &ctx, &manifest);
    neighbor.shutdown();
    server.shutdown().unwrap();
    let server_released = port_released(server_port);
    let released = port_released(neighbor_port);
    let proxy_port = running["port"].as_u64().unwrap() as u16;
    let target_port: u16 = fs::read_to_string(root.join("target-port.txt")).unwrap().parse().unwrap();
    assert!(service.owned_browser(&ctx, &manifest, "connected-proof", &root, running["url"].as_str().unwrap()).unwrap().is_some());
    assert!(http(proxy_port, "/", "").contains("MANAGED_OWNER"));
    assert!(http(proxy_port, "/close-listener", "").contains("released"));
    let deadline = Instant::now() + Duration::from_secs(3);
    let replacement = loop {
        if root.join("released.txt").is_file() {
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", target_port)) {
                break listener;
            }
        }
        assert!(Instant::now() < deadline, "the fixture must rebind the same upstream port");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(service.session(&ctx, id).unwrap()["pid"], running["pid"]);
    assert_eq!(service.session(&ctx, id).unwrap()["status"], "running", "the original launcher stays alive");
    replacement.set_nonblocking(true).unwrap();
    std::thread::scope(|scope| {
        let received = scope.spawn(|| {
            let mut bytes = Vec::new();
            for _ in 0..2 {
                let deadline = Instant::now() + Duration::from_secs(3);
                let mut peer = loop {
                    match replacement.accept() {
                        Ok((peer, _)) => break peer,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "proxy connection expected");
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(error) => panic!("{error}"),
                    }
                };
                peer.set_nonblocking(false).unwrap();
                peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut first = [0; 1];
                match peer.read(&mut first) {
                    Ok(0) => {}
                    Ok(_) => {
                        bytes.push(first[0]);
                        let _ = peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nFOREIGN");
                    }
                    Err(error) if matches!(error.kind(), std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted) => {}
                    Err(error) => panic!("{error}"),
                }
            }
            bytes
        });
        let http_response = http(proxy_port, "/", "");
        let mut websocket = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        websocket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        write!(websocket, "GET /socket HTTP/1.1\r\nHost: localhost:{proxy_port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").unwrap();
        let mut websocket_response = String::new();
        websocket.read_to_string(&mut websocket_response).unwrap();
        assert!(received.join().unwrap().is_empty(), "foreign upstream received request bytes");
        assert!(http_response.starts_with("HTTP/1.1 502"));
        assert!(websocket_response.starts_with("HTTP/1.1 502"));
    });
    service.stop(&ctx, id, None).unwrap();
    assert!(released, "the running preview inherited another preview's listener");
    assert!(server_released, "the running preview inherited the static server's listener");
}

#[test]
fn next_and_angular_use_native_cli_plans_and_exact_readiness_tokens() {
    use codevalanche_static_preview::StaticPreviewServer;
    struct FakeNode(NodePurpose);
    impl NodeRuntimeProvider for FakeNode {
        fn resolve(&self, p: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
            assert_eq!(p, self.0);
            Ok(NodeRuntime {
                executable: PathBuf::from(if cfg!(windows) {
                    r"C:\synthetic-node.exe"
                } else {
                    "/synthetic-node"
                }),
                version: "24.18.1".into(),
                managed: false,
                env: BTreeMap::new(),
            })
        }
    }
    struct Owned(StaticPreviewServer, Arc<std::sync::atomic::AtomicI32>);
    impl RunningProcess for Owned {
        fn id(&self) -> u32 {
            4242
        }
        fn try_wait(&mut self) -> WebResult<Option<i32>> {
            let code = self.1.load(Ordering::Acquire);
            Ok(if code == i32::MIN { None } else { Some(code) })
        }
        fn stop(&mut self) -> WebResult<()> {
            self.0.shutdown()?;
            Ok(())
        }
    }
    struct Process {
        kind: &'static str,
        args: Arc<Mutex<Vec<String>>>,
        exit: Arc<std::sync::atomic::AtomicI32>,
    }
    impl ProcessService for Process {
        fn run(&self, _: &CommandSpec, _: &AtomicBool) -> WebResult<CommandOutput> {
            panic!("fixture dependencies already installed")
        }
        fn spawn(&self, spec: &CommandSpec, _: &Path) -> WebResult<Box<dyn RunningProcess>> {
            *self.args.lock().unwrap() = spec.args.clone();
            let p = spec.args.iter().position(|s| s == "--port").unwrap();
            let port = spec.args[p + 1].parse().unwrap();
            let asset = if self.kind == "angular" {
                "src"
            } else {
                "public"
            };
            Ok(Box::new(Owned(
                StaticPreviewServer::start(spec.cwd.join(asset), port, "synthetic-server")?,
                self.exit.clone(),
            )))
        }
    }
    for (kind, script, bin, purpose) in [
        (
            "next",
            "next dev",
            "node_modules/next/dist/bin/next",
            NodePurpose::PreviewNext,
        ),
        (
            "angular",
            "ng serve",
            "node_modules/@angular/cli/bin/ng.js",
            NodePurpose::PreviewAngular,
        ),
    ] {
        let (_t, mut ctx, m) = fixture(false);
        let root = Path::new(m["rootDir"].as_str().unwrap());
        fs::write(
            root.join("package.json"),
            serde_json::to_vec(&json!({"scripts":{"dev":script}})).unwrap(),
        )
        .unwrap();
        let binary = root.join(bin);
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(binary, "synthetic").unwrap();
        let args = Arc::new(Mutex::new(vec![]));
        let exit = Arc::new(std::sync::atomic::AtomicI32::new(i32::MIN));
        ctx.processes = Arc::new(Process {
            kind,
            args: args.clone(),
            exit: exit.clone(),
        });
        ctx.nodes = Arc::new(FakeNode(purpose));
        let service = PreviewService::with_authority(Arc::new(Authority::default()));
        service
            .start(&ctx, m["id"].as_str().unwrap(), None, false)
            .unwrap();
        let running = wait_running(&service, &ctx, &m);
        assert_eq!(running["runtimeKind"], kind);
        let args = args.lock().unwrap();
        assert!(args.contains(&if kind == "next" {
            "--hostname".into()
        } else {
            "--host".into()
        }));
        assert!(args.contains(&"127.0.0.1".into()));
        assert!(!args.iter().any(|s| s == "run" || s.contains("&&")));
        exit.store(if kind == "next" { 17 } else { 0 }, Ordering::Release);
        let ended = service.session(&ctx, m["id"].as_str().unwrap()).unwrap();
        assert_eq!(
            ended["status"],
            if kind == "next" { "failed" } else { "stopped" }
        );
        assert_eq!(ended["url"], Value::Null);
        if kind == "next" {
            assert_eq!(
                ended["error"],
                "Preview process exited unexpectedly (code=17, signal=null)"
            );
        } else {
            assert_eq!(ended["error"], Value::Null);
        }
        service.shutdown();
    }
}

#[test]
fn stop_waits_for_cancelled_boot_and_cannot_retire_a_replacement() {
    struct WaitingNode(std::sync::mpsc::SyncSender<()>);
    impl NodeRuntimeProvider for WaitingNode {
        fn resolve(&self, _: NodePurpose, cancel: &AtomicBool) -> WebResult<NodeRuntime> {
            self.0.send(()).unwrap();
            while !cancel.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(2))
            }
            Err(ProjectsError::new(499, "cancelled", "synthetic cancelled"))
        }
    }
    let (_t, mut ctx, m) = fixture(false);
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(
        root.join("package.json"),
        "{\"scripts\":{\"dev\":\"vite\"}}",
    )
    .unwrap();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    ctx.nodes = Arc::new(WaitingNode(tx));
    let service = PreviewService::with_authority(Arc::new(Authority::default()));
    let first = service
        .start(&ctx, m["id"].as_str().unwrap(), None, false)
        .unwrap();
    rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let stopped = service.stop(&ctx, m["id"].as_str().unwrap(), None).unwrap();
    assert_eq!(stopped["status"], "stopped");
    assert_ne!(stopped["launchId"], first["launchId"]);
    assert_eq!(
        service
            .stop(&ctx, m["id"].as_str().unwrap(), first["launchId"].as_str())
            .unwrap(),
        stopped
    );
    assert_eq!(
        service.logs(&ctx, m["id"].as_str().unwrap(), 120).unwrap()["launch"]["error"],
        Value::Null
    );
}

#[test]
fn giant_raw_text_head_streams_and_keeps_inspector() {
    let mut stream = codevalanche_workspace_preview::html::ClassicScripts::with_inspector(
        b"<script data-codevalanchev2-preview-inspector>__FN6__</script>".to_vec(),
    );
    let mut out = stream.write(b"<html><head><title>", false);
    for _ in 0..160 {
        let chunk = stream.write(&vec![b'x'; 8192], false);
        assert!(!chunk.is_empty(), "raw head bytes must stream");
        out.extend(chunk);
    }
    out.extend(stream.write(b"</title></head><body>proof</body></html>", true));
    let text = String::from_utf8(out).unwrap();
    assert!(text
        .contains("</title><script data-codevalanchev2-preview-inspector>__FN6__</script></head>"));
    assert_eq!(
        text.matches("data-codevalanchev2-preview-inspector")
            .count(),
        1
    );
}

#[test]
fn diagnostics_keep_findings_and_runtime_fix_candidates() {
    let (_t, ctx, m) = fixture(false);
    let service = PreviewService::new();
    let id = m["id"].as_str().unwrap();
    let path = PathBuf::from(
        service.session(&ctx, id).unwrap()["logPath"]
            .as_str()
            .unwrap(),
    );
    fs::write(
        path,
        "GET /error 200\nError: SyntaxError in app/page.tsx\nWarning: deprecated in src/foo.ts\n",
    )
    .unwrap();
    let report = service.diagnostic(&ctx, id, 120).unwrap();
    assert_eq!(report["status"], "blocked");
    assert_eq!(report["errorCount"], 1);
    assert_eq!(report["warningCount"], 1);
    assert_eq!(report["fixPlan"]["issueCount"], 2);
    assert_eq!(
        report["fixPlan"]["candidatePaths"],
        json!(["app/page.tsx", "src/foo.ts"])
    );
    assert_eq!(report["fixPlan"]["issues"][0]["category"], "syntax");
}

#[test]
fn invalid_preview_json_matches_bounded_route_issues_and_edit_denial() {
    let (_t, mut ctx, m) = fixture(false);
    let service = PreviewService::with_authority(Arc::new(Authority::default()));
    for (body, code, message, path) in [
        (
            json!(null),
            "invalid_type",
            "Invalid input: expected object, received null",
            json!([]),
        ),
        (
            json!({}),
            "invalid_enum_value",
            "Invalid enum value. Expected 'start' | 'stop'.",
            json!(["action"]),
        ),
    ] {
        let response = service.handle(&ctx, &request(&m, "POST", "preview", &body), &params(&m));
        assert_eq!(response.status, 400);
        assert_eq!(
            response.body["issues"],
            json!([{"code":code,"path":path,"message":message}])
        );
    }
    let mut malformed = request(&m, "POST", "preview", &json!({}));
    malformed.raw_body = b"{".to_vec();
    let response = service.handle(&ctx, &malformed, &params(&m));
    assert_eq!(
        response.body["issues"],
        json!([{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}])
    );
    struct ReadOnly;
    impl codevalanche_projects::WorkspaceAuthorization for ReadOnly {
        fn authorize(&self, _: &ProjectsContext, _: &Value, action: &str) -> WebResult<()> {
            if action == "workspace.edit" {
                Err(ProjectsError::new(403, "forbidden", "Read only fixture"))
            } else {
                Ok(())
            }
        }
    }
    ctx.projects.authorization = Some(Arc::new(ReadOnly));
    assert_eq!(
        service
            .handle(
                &ctx,
                &request(&m, "GET", "preview", &Value::Null),
                &params(&m)
            )
            .status,
        200
    );
    assert_eq!(
        service
            .handle(
                &ctx,
                &request(&m, "POST", "preview", &json!({"action":"stop"})),
                &params(&m)
            )
            .status,
        403
    );
}

#[test]
fn configured_port_range_claims_are_conserved_and_released() {
    use std::net::TcpListener;
    let base = loop {
        let a = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p = a.local_addr().unwrap().port();
        if p < 65535 {
            if let Ok(b) = TcpListener::bind(("127.0.0.1", p + 1)) {
                drop(b);
                drop(a);
                break p;
            }
        }
    };
    let (_t, mut ctx, m) = fixture(false);
    let root = Path::new(m["rootDir"].as_str().unwrap());
    fs::write(root.join("index.html"), "configured range").unwrap();
    ctx.environment.insert(
        "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE".into(),
        base.to_string(),
    );
    ctx.environment.insert(
        "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(),
        "2suffix".into(),
    );
    let a = PreviewService::with_authority(Arc::new(Authority::default()));
    let b = PreviewService::with_authority(Arc::new(Authority::default()));
    let id = m["id"].as_str().unwrap();
    a.start(&ctx, id, None, false).unwrap();
    let running = wait_running(&a, &ctx, &m);
    assert_eq!(running["port"], base + 1);
    b.start(&ctx, id, None, false).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let s = b.session(&ctx, id).unwrap();
        if s["status"] == "failed" {
            assert!(s["error"]
                .as_str()
                .unwrap()
                .starts_with("No free preview port"));
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    a.stop(&ctx, id, None).unwrap();
    b.start(&ctx, id, None, false).unwrap();
    assert_eq!(wait_running(&b, &ctx, &m)["port"], base + 1);
}

#[test]
fn authorized_collaborator_reads_the_same_tenant_workspace_launch() {
    struct Shared(String);
    impl codevalanche_projects::WorkspaceAuthorization for Shared {
        fn authorize(&self, _: &ProjectsContext, m: &Value, action: &str) -> WebResult<()> {
            if m["id"] == self.0 && matches!(action, "workspace.read" | "workspace.preview") {
                Ok(())
            } else {
                Err(ProjectsError::new(
                    403,
                    "forbidden",
                    "Synthetic shared read denied",
                ))
            }
        }
    }
    let (_t, ctx, m) = fixture(false);
    fs::write(
        Path::new(m["rootDir"].as_str().unwrap()).join("index.html"),
        "shared synthetic preview",
    )
    .unwrap();
    let service = PreviewService::with_authority(Arc::new(Authority::default()));
    let id = m["id"].as_str().unwrap();
    service.start(&ctx, id, None, false).unwrap();
    let running = wait_running(&service, &ctx, &m);
    let mut collaborator = ctx.clone();
    collaborator.projects.owner_id = "synthetic-collaborator".into();
    assert!(service.session(&collaborator, id).is_err());
    collaborator.projects.authorization = Some(Arc::new(Shared(id.into())));
    assert_eq!(
        service.session(&collaborator, id).unwrap()["launchId"],
        running["launchId"]
    );
    assert!(service.stop(&collaborator, id, None).is_err());
}

#[test]
fn trusted_projects_cleanup_releases_owned_runtime_after_root_admission_is_revoked() {
    struct Revoked;
    impl RootGuard for Revoked {
        fn check(&self, _: &ProjectsContext, _: &Path, _: Option<&str>) -> WebResult<()> {
            Err(ProjectsError::new(
                403,
                "root_revoked",
                "Synthetic root admission revoked",
            ))
        }
    }
    let (_t, mut ctx, m) = fixture(false);
    fs::write(
        Path::new(m["rootDir"].as_str().unwrap()).join("index.html"),
        "synthetic cleanup",
    )
    .unwrap();
    let hooks = Arc::new(Authority::default());
    let service = PreviewService::with_authority(hooks.clone());
    let id = m["id"].as_str().unwrap();
    service.start(&ctx, id, None, false).unwrap();
    let running = wait_running(&service, &ctx, &m);
    let port = running["port"].as_u64().unwrap() as u16;
    ctx.root_guard = Arc::new(Revoked);
    assert!(service.stop(&ctx, id, None).is_err());
    service.dispose_workspace(&ctx, id);
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(*hooks.0.lock().unwrap(), vec!["dispose"]);
}

type BulkKey = (String, String);
struct BulkAuthority {
    expected: Mutex<std::collections::HashMap<BulkKey, (String, PathBuf, u16)>>,
    calls: Mutex<Vec<BulkKey>>,
    entered: std::sync::mpsc::SyncSender<BulkKey>,
    release: (Mutex<bool>, std::sync::Condvar),
}
impl BulkAuthority {
    fn release(&self) {
        *self.release.0.lock().unwrap() = true;
        self.release.1.notify_all();
    }
}
impl PreviewAuthority for BulkAuthority {
    fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        Ok(())
    }
    fn dispose_browser_sessions(&self, ctx: &Context, id: &str) -> WebResult<()> {
        let key = (ctx.projects.tenant_id.clone(), id.to_string());
        let (owner, profile, port) = self
            .expected
            .lock()
            .unwrap()
            .get(&key)
            .cloned()
            .expect("cleanup must retain the original trusted workspace scope");
        assert_eq!(ctx.projects.owner_id, owner);
        assert_eq!(ctx.projects.profile_dir, profile);
        assert!(
            ctx.github.is_none(),
            "cleanup must not retain GitHub credentials"
        );
        assert!(ctx.secrets.is_none());
        assert!(
            ctx.environment.is_empty(),
            "cleanup must not retain arbitrary environment values"
        );
        assert!(
            std::net::TcpListener::bind(("127.0.0.1", port)).is_err(),
            "preview port was released before browser disposal"
        );
        self.calls.lock().unwrap().push(key.clone());
        let _ = self.entered.send(key);
        let mut release = self.release.0.lock().unwrap();
        while !*release {
            release = self.release.1.wait(release).unwrap();
        }
        assert!(
            std::net::TcpListener::bind(("127.0.0.1", port)).is_err(),
            "preview port must remain held until browser disposal returns"
        );
        Ok(())
    }
}
struct ReleaseBulk(Arc<BulkAuthority>);
impl Drop for ReleaseBulk {
    fn drop(&mut self) {
        self.0.release();
    }
}
fn bulk_fixtures() -> (
    Vec<tempfile::TempDir>,
    Vec<(Context, Value, u16, Arc<std::sync::atomic::AtomicUsize>)>,
    Arc<PreviewService>,
    Arc<BulkAuthority>,
    std::sync::mpsc::Receiver<BulkKey>,
) {
    struct CountRoot(Arc<std::sync::atomic::AtomicUsize>);
    impl RootGuard for CountRoot {
        fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
            self.0.fetch_add(1, Ordering::SeqCst);
            codevalanche_projects::fs::assert_physical_directory(root)
        }
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(8);
    let hooks = Arc::new(BulkAuthority {
        expected: Mutex::new(std::collections::HashMap::new()),
        calls: Mutex::new(vec![]),
        entered: tx,
        release: (Mutex::new(false), std::sync::Condvar::new()),
    });
    let service = Arc::new(PreviewService::with_authority(hooks.clone()));
    let mut temps = vec![];
    let mut fixtures = vec![];
    for index in 0..3 {
        let (temp, mut ctx, mut manifest) = fixture(false);
        if index == 2 {
            ctx.projects.tenant_id = "synthetic-other-tenant".into();
            manifest = registry::handle(
                &ctx.projects,
                "POST",
                None,
                &BTreeMap::new(),
                &json!({"name":"Other tenant cleanup","fidelityMode":"close"}),
            )
            .unwrap()["workspace"]
                .clone();
        }
        let checks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        ctx.root_guard = Arc::new(CountRoot(checks.clone()));
        ctx.github = Some(GithubAccess {
            executable: PathBuf::from("synthetic-unused-gh"),
            token: "synthetic-private-token".into(),
        });
        ctx.environment.insert(
            "SYNTHETIC_PRIVATE_SECRET".into(),
            "must-not-be-retained-for-cleanup".into(),
        );
        fs::write(
            Path::new(manifest["rootDir"].as_str().unwrap()).join("index.html"),
            "synthetic bulk cleanup",
        )
        .unwrap();
        let id = manifest["id"].as_str().unwrap();
        service.start(&ctx, id, None, false).unwrap();
        let running = wait_running(&service, &ctx, &manifest);
        let port = running["port"].as_u64().unwrap() as u16;
        hooks.expected.lock().unwrap().insert(
            (ctx.projects.tenant_id.clone(), id.into()),
            (
                ctx.projects.owner_id.clone(),
                ctx.projects.profile_dir.clone(),
                port,
            ),
        );
        checks.store(0, Ordering::SeqCst);
        fixtures.push((ctx, manifest, port, checks));
        temps.push(temp);
    }
    (temps, fixtures, service, hooks, rx)
}
#[test]
fn bulk_tenant_cleanup_disposes_each_browser_before_ports_and_retains_other_tenant() {
    let (_temps, fixtures, service, hooks, entered) = bulk_fixtures();
    let _release = ReleaseBulk(hooks.clone());
    let worker = {
        let service = service.clone();
        std::thread::spawn(move || service.dispose_tenant("synthetic-tenant"))
    };
    let first = entered
        .recv_timeout(Duration::from_secs(2))
        .expect("tenant cleanup must call the supplied browser disposer");
    assert_eq!(first.0, "synthetic-tenant");
    assert_eq!(hooks.calls.lock().unwrap().len(), 1);
    for (_, _, port, _) in &fixtures {
        assert!(std::net::TcpListener::bind(("127.0.0.1", *port)).is_err());
    }
    let (other, manifest, _, _) = &fixtures[2];
    assert_eq!(
        service
            .session(other, manifest["id"].as_str().unwrap())
            .unwrap()["status"],
        "running"
    );
    hooks.release();
    worker.join().unwrap();
    assert_eq!(hooks.calls.lock().unwrap().len(), 2);
    for (_, _, port, checks) in &fixtures[..2] {
        assert_eq!(
            checks.load(Ordering::SeqCst),
            0,
            "cleanup must not reread revoked root authority"
        );
        assert!(port_released(*port));
    }
    assert!(std::net::TcpListener::bind(("127.0.0.1", fixtures[2].2)).is_err());
    service.dispose_tenant("synthetic-tenant");
    assert_eq!(hooks.calls.lock().unwrap().len(), 2);
    service.shutdown();
    let calls = hooks.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 3);
    let unique: std::collections::BTreeSet<_> = calls.into_iter().collect();
    assert_eq!(unique.len(), 3);
    drop(service);
    assert_eq!(hooks.calls.lock().unwrap().len(), 3);
}
#[test]
fn bulk_shutdown_disposes_every_browser_once_before_releasing_ports() {
    let (_temps, fixtures, service, hooks, entered) = bulk_fixtures();
    let _release = ReleaseBulk(hooks.clone());
    let worker = {
        let service = service.clone();
        std::thread::spawn(move || service.shutdown())
    };
    entered
        .recv_timeout(Duration::from_secs(2))
        .expect("shutdown must call the supplied browser disposer");
    assert_eq!(hooks.calls.lock().unwrap().len(), 1);
    for (_, _, port, _) in &fixtures {
        assert!(std::net::TcpListener::bind(("127.0.0.1", *port)).is_err());
    }
    hooks.release();
    worker.join().unwrap();
    for (_, _, port, checks) in &fixtures {
        assert_eq!(checks.load(Ordering::SeqCst), 0);
        assert!(port_released(*port));
    }
    let calls = hooks.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 3);
    let unique: std::collections::BTreeSet<_> = calls.into_iter().collect();
    assert_eq!(unique.len(), 3);
    service.shutdown();
    drop(service);
    assert_eq!(hooks.calls.lock().unwrap().len(), 3);
}

#[test]
fn bulk_cleanup_coordinates_with_a_runtime_still_owned_by_the_boot_worker() {
    struct ReadyNode(PathBuf);
    impl NodeRuntimeProvider for ReadyNode {
        fn resolve(&self, purpose: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
            assert_eq!(purpose, NodePurpose::PreviewNext);
            Ok(NodeRuntime {
                executable: self.0.clone(),
                version: "24.18.1".into(),
                managed: false,
                env: BTreeMap::new(),
            })
        }
    }
    type BootGate = Arc<(Mutex<bool>, std::sync::Condvar)>;
    struct ReleaseBoot(BootGate);
    impl Drop for ReleaseBoot {
        fn drop(&mut self) {
            *self.0 .0.lock().unwrap() = true;
            self.0 .1.notify_all();
        }
    }
    struct BootProcess {
        server: codevalanche_static_preview::StaticPreviewServer,
        gate: BootGate,
        entered: Option<std::sync::mpsc::SyncSender<()>>,
        stopped: Option<std::sync::mpsc::SyncSender<()>>,
    }
    impl RunningProcess for BootProcess {
        fn id(&self) -> u32 {
            4242
        }
        fn try_wait(&mut self) -> WebResult<Option<i32>> {
            if let Some(entered) = self.entered.take() {
                let _ = entered.send(());
                let mut released = self.gate.0.lock().unwrap();
                while !*released {
                    released = self.gate.1.wait(released).unwrap();
                }
            }
            Ok(None)
        }
        fn stop(&mut self) -> WebResult<()> {
            if let Some(stopped) = self.stopped.take() {
                let _ = stopped.send(());
            }
            self.server.shutdown()?;
            Ok(())
        }
    }
    struct BootProcesses {
        gate: BootGate,
        entered: std::sync::mpsc::SyncSender<()>,
        stopped: std::sync::mpsc::SyncSender<()>,
    }
    impl ProcessService for BootProcesses {
        fn run(&self, _: &CommandSpec, _: &AtomicBool) -> WebResult<CommandOutput> {
            panic!("synthetic framework dependencies are already present")
        }
        fn spawn(&self, spec: &CommandSpec, _: &Path) -> WebResult<Box<dyn RunningProcess>> {
            let index = spec.args.iter().position(|s| s == "--port").unwrap();
            let port = spec.args[index + 1].parse().unwrap();
            Ok(Box::new(BootProcess {
                server: codevalanche_static_preview::StaticPreviewServer::start(
                    spec.cwd.join("public"),
                    port,
                    "synthetic-boot",
                )?,
                gate: self.gate.clone(),
                entered: Some(self.entered.clone()),
                stopped: Some(self.stopped.clone()),
            }))
        }
    }
    for shutdown in [false, true] {
        let (_temp, mut ctx, m) = fixture(false);
        let root = Path::new(m["rootDir"].as_str().unwrap());
        fs::write(
            root.join("package.json"),
            "{\"scripts\":{\"dev\":\"next dev\"}}",
        )
        .unwrap();
        let binary = root.join("node_modules/next/dist/bin/next");
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(binary, "synthetic, never executed").unwrap();
        ctx.nodes = Arc::new(ReadyNode(root.join("synthetic-node-never-executed")));
        let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let _boot_release = ReleaseBoot(gate.clone());
        let (boot_tx, boot_entered) = std::sync::mpsc::sync_channel(1);
        let (stop_tx, stopped) = std::sync::mpsc::sync_channel(1);
        ctx.processes = Arc::new(BootProcesses {
            gate: gate.clone(),
            entered: boot_tx,
            stopped: stop_tx,
        });
        let (entered_tx, browser_entered) = std::sync::mpsc::sync_channel(2);
        let hooks = Arc::new(BulkAuthority {
            expected: Mutex::new(std::collections::HashMap::new()),
            calls: Mutex::new(vec![]),
            entered: entered_tx,
            release: (Mutex::new(false), std::sync::Condvar::new()),
        });
        let _browser_release = ReleaseBulk(hooks.clone());
        let id = m["id"].as_str().unwrap().to_string();
        let proxy_port = ctx.environment["CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE"]
            .parse::<u16>()
            .unwrap()
            + 1;
        hooks.expected.lock().unwrap().insert(
            (ctx.projects.tenant_id.clone(), id.clone()),
            (
                ctx.projects.owner_id.clone(),
                ctx.projects.profile_dir.clone(),
                proxy_port,
            ),
        );
        let service = Arc::new(PreviewService::with_authority(hooks.clone()));
        service.start(&ctx, &id, None, false).unwrap();
        boot_entered.recv_timeout(Duration::from_secs(2)).unwrap();
        let cleanup = {
            let service = service.clone();
            std::thread::spawn(move || {
                if shutdown {
                    service.shutdown()
                } else {
                    service.dispose_tenant("synthetic-tenant")
                }
            })
        };
        browser_entered
            .recv_timeout(Duration::from_secs(2))
            .unwrap();
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        assert!(
            matches!(
                stopped.recv_timeout(Duration::from_millis(150)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ),
            "boot worker must not stop its local process while browser disposal is still pending"
        );
        assert!(std::net::TcpListener::bind(("127.0.0.1", proxy_port)).is_err());
        hooks.release();
        cleanup.join().unwrap();
        stopped.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(port_released(proxy_port));
        assert_eq!(hooks.calls.lock().unwrap().len(), 1);
        service.shutdown();
        drop(service);
        assert_eq!(hooks.calls.lock().unwrap().len(), 1);
    }
}

#[test]
fn proxy_stream_body_and_websocket_have_no_post_handshake_idle_deadline() {
    use std::net::TcpListener;
    for websocket in [false, true] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let target = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut head = vec![];
            let mut one = [0];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut one).unwrap();
                head.push(one[0]);
            }
            if websocket {
                write!(s,"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: bad=yes\r\n\r\n").unwrap();
                let mut ping = [0; 4];
                s.read_exact(&mut ping).unwrap();
                assert_eq!(&ping, b"ping");
                s.write_all(b"pong").unwrap();
            } else {
                write!(s,"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nhead\r\n").unwrap();
                std::thread::sleep(Duration::from_millis(300));
                s.write_all(b"4\r\ntail\r\n0\r\n\r\n").unwrap();
            }
        });
        let mut proxy = codevalanche_workspace_preview::proxy::PreviewProxy::start(
            target,
            Duration::from_millis(100),
            vec![],
        )
        .unwrap();
        let port = proxy.port();
        if websocket {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            write!(s,"GET / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").unwrap();
            let mut head = vec![];
            let mut one = [0];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut one).unwrap();
                head.push(one[0]);
            }
            let head = String::from_utf8(head).unwrap();
            assert!(head.starts_with("HTTP/1.1 101"), "{head}");
            assert!(!head.to_ascii_lowercase().contains("set-cookie"));
            std::thread::sleep(Duration::from_millis(300));
            s.write_all(b"ping").unwrap();
            let mut pong = [0; 4];
            s.read_exact(&mut pong).unwrap();
            assert_eq!(&pong, b"pong");
        } else {
            assert!(http(port, "/", "").ends_with("headtail"));
        }
        server.join().unwrap();
        proxy.shutdown();
    }
}

#[test]
fn route_contract_and_workspace_approval_are_native() {
    let _service = PreviewService::default();
    assert_eq!(ROUTES.len(), 3);
    assert_eq!(ROUTES[0].action("GET"), Some("workspace.preview"));
    assert_eq!(ROUTES[0].action("POST"), Some("workspace.edit"));
    assert_eq!(ROUTES[1].action("GET"), Some("workspace.read"));
    assert!(policy::preview_approval(
        &json!({"kind":"codevalanche-studio-preview-start-approval:v2","verified":true,"workspaceId":"a","category":"browser_preview","source":"user_approved_once"}),
        "a"
    ));
    assert!(!policy::preview_approval(
        &json!({"verified":true,"workspaceId":"b"}),
        "a"
    ));
}

#[test]
fn package_policy_preserves_supported_commands_and_refusals() {
    for (script, kind) in [
        ("vite", "vite"),
        ("vite --host localhost", "vite"),
        ("next dev", "next"),
        ("ng serve", "angular"),
    ] {
        assert_eq!(
            policy::inspect_package(&json!({"scripts":{"dev":script}}))
                .unwrap()
                .kind
                .as_str(),
            kind
        );
    }
    for bad in [
        json!({"scripts":{"dev":"vite && steal"}}),
        json!({"scripts":{"postinstall":"steal"}}),
        json!({"dependencies":{"foo":"file:../secret"}}),
        json!({"scripts":{"dev":"next dev"},"dependencies":{"foo":"1"}}),
    ] {
        assert!(policy::inspect_package(&bad).is_err(), "{bad}");
    }
}

#[test]
fn environment_log_limit_and_redaction_match_studio_contract() {
    let env = policy::spawn_env(&BTreeMap::from([
        ("Path".into(), "supplied".into()),
        ("OPENAI_API_KEY".into(), "secret".into()),
        ("NODE_OPTIONS".into(), "--require evil".into()),
        ("HOME".into(), "synthetic".into()),
    ]));
    assert_eq!(env.len(), 2);
    assert_eq!(policy::line_limit(Some("3")), 10);
    assert_eq!(policy::line_limit(Some("Infinity")), 120);
    assert_eq!(policy::line_limit(Some("999")), 400);
    assert_eq!(policy::line_limit(Some("  ")), 10);
    assert_eq!(policy::line_limit(Some("0x10")), 16);
    assert_eq!(
        policy::redact("üTOKEN=secret üsk-abcdef"),
        "üTOKEN=[REDACTED] ü[REDACTED]"
    );
    assert_eq!(
        policy::redact("API_KEY=abc ghp_abcdef sk-abcdef AIza0123456789"),
        "API_KEY=[REDACTED] [REDACTED] [REDACTED] [REDACTED]"
    );
}

#[test]
fn preview_proxy_stop_finishes_with_an_open_hmr_peer() {
    use codevalanche_workspace_preview::proxy::PreviewProxy;
    use std::io::{BufRead, BufReader};
    use std::net::{Ipv4Addr, TcpListener};
    use std::sync::mpsc;
    let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let target_port = upstream.local_addr().unwrap().port();
    let (release, held) = mpsc::channel::<()>();
    let peer = std::thread::spawn(move || {
        let (mut socket, _) = upstream.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut request = BufReader::new(socket.try_clone().unwrap());
        let mut line = String::new();
        loop {
            line.clear();
            assert_ne!(
                request.read_line(&mut line).unwrap(),
                0,
                "client closed before HMR request headers"
            );
            if line == "\r\n" {
                break;
            }
        }
        socket.write_all(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").unwrap();
        let mut payload = [0];
        request.read_exact(&mut payload).unwrap();
        assert_eq!(payload, [42]);
        socket.write_all(&payload).unwrap();
        // Stay open through shutdown; only the test's observation releases us.
        let _ = held.recv();
    });
    let mut proxy = PreviewProxy::start(target_port, Duration::from_secs(3), vec![]).unwrap();
    let address = std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, proxy.port()));
    let socket = TcpStream::connect(address).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut client = BufReader::new(socket);
    write!(
        client.get_mut(),
        "GET /hmr HTTP/1.1\r\nHost: {address}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
    )
    .unwrap();
    let mut status = String::new();
    client.read_line(&mut status).unwrap();
    assert!(status.starts_with("HTTP/1.1 101"), "{status}");
    let mut line = String::new();
    loop {
        line.clear();
        assert_ne!(
            client.read_line(&mut line).unwrap(),
            0,
            "proxy closed before HMR response headers"
        );
        if line == "\r\n" {
            break;
        }
    }
    client.get_mut().write_all(&[42]).unwrap();
    let mut echoed = [0];
    client.read_exact(&mut echoed).unwrap();
    assert_eq!(
        echoed,
        [42],
        "both real proxy copy directions must be active"
    );
    let (done, result) = mpsc::channel();
    let stopping = std::thread::spawn(move || {
        proxy.shutdown();
        let _ = done.send(proxy.alive());
    });
    let observed = result.recv_timeout(Duration::from_secs(1));
    drop(release);
    peer.join().unwrap();
    assert!(
        observed.is_ok(),
        "proxy shutdown did not join its workers while the HMR peer remained open"
    );
    assert!(!observed.unwrap());
    stopping.join().unwrap();
    assert!(
        TcpStream::connect_timeout(&address, Duration::from_millis(100)).is_err(),
        "proxy listener must actually close"
    );
}
