use super::*;
use codevalanche_workspace_preview::detect_visual_proof;
use codevalanche_workspace_preview::{PreviewAuthority, WorkspaceDevServer};
use std::net::TcpListener;

struct NoAdoption;
impl PreviewAuthority for NoAdoption {
    fn workspace_dev_servers(
        &self,
        _: &Context,
        _: &str,
        _: &Path,
    ) -> WebResult<Vec<WorkspaceDevServer>> {
        panic!("adoption must not be attempted for a private launch");
    }
    fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        Ok(())
    }
    fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
        Ok(())
    }
}

struct LocalNode;
impl NodeRuntimeProvider for LocalNode {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        let path = std::env::var_os("FN6_PREVIEW_NODE")
            .or_else(|| std::env::var_os("FN6_NODE_EXECUTABLE"))
            .expect("supply the owned Node fixture via FN6_PREVIEW_NODE or FN6_NODE_EXECUTABLE");
        Ok(NodeRuntime {
            executable: path.into(),
            version: "fixture".into(),
            managed: false,
            env: BTreeMap::from([("Vite_App_Api_Url".into(), "http://127.0.0.1:1".into())]),
        })
    }
}

fn app(root: &Path, label: &str) {
    fs::create_dir_all(root.join("node_modules/vite/bin")).unwrap();
    fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"1.0.0"},"codevalanche":{"isolatedPreview":true}}"#).unwrap();
    fs::write(root.join("seed"), label).unwrap();
    fs::write(
        root.join(".env"),
        "VITE_APP_API_URL=http://127.0.0.1:1\nVITE_APP_ENABLE_API_MOCKING=true\n",
    )
    .unwrap();
    // Only the app is a fixture. The Windows job, command, port pair, proxy,
    // lifetime, simulated crash and HTTP traffic all use the real owners.
    fs::write(root.join("node_modules/vite/bin/vite.js"), r#"
const http=require('node:http'), fs=require('node:fs'), path=require('node:path');
const env=process.env, port=Number(process.argv[process.argv.indexOf('--port')+1]);
const data=env.CODEVALANCHE_PREVIEW_DATA_DIR;
const seed=fs.readFileSync('seed','utf8');
if (data) fs.writeFileSync(path.join(data,'row'),seed,{flag:'wx'});
fs.writeFileSync('observed.json',JSON.stringify({port,data,home:env.HOME,tmp:env.TEMP,api:env.VITE_APP_API_URL,origin:env.CODEVALANCHE_PREVIEW_URL}));
const server=http.createServer((req,res)=>{
 if(req.url.startsWith('/__codevalanche-preview-readiness/')) return res.end(fs.readFileSync('public'+req.url));
 if(req.url==='/main.js'){res.setHeader('content-type','text/javascript');return res.end('export {}')}
 if(req.url==='/data') return res.end(data?fs.readFileSync(path.join(data,'row')):'no private data');
 if(req.url==='/crash') return res.end('bye',()=>process.exit(19));
 if(req.url==='/release') return res.end('closed',()=>server.close());
 res.setHeader('content-type','text/html');res.end('<script type="module" src="/main.js"></script>');
});
server.listen(port,'127.0.0.1');setInterval(()=>{},60000)
"#).unwrap();
}

fn node_context() -> (tempfile::TempDir, Context, Value) {
    let (temp, mut ctx, m) = fixture();
    ctx.nodes = Arc::new(LocalNode);
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(value) = std::env::var(key) {
            ctx.environment.insert(key.into(), value);
        }
    }
    ctx.environment
        .insert("HOME".into(), temp.path().display().to_string());
    ctx.environment.insert(
        "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(),
        "12".into(),
    );
    (temp, ctx, m)
}

fn root(m: &Value) -> &Path {
    Path::new(m["rootDir"].as_str().unwrap())
}

fn observed(m: &Value) -> Value {
    serde_json::from_slice(&fs::read(root(m).join("observed.json")).unwrap()).unwrap()
}

fn running(service: &PreviewService, ctx: &Context, m: &Value) -> (u16, Value) {
    let session = settle(service, ctx, m);
    assert_eq!(session["status"], "running", "{session}");
    let port = session["port"].as_u64().unwrap() as u16;
    (port, observed(m))
}

#[test]
fn does_not_probe_the_other_copys_launch_json_port() {
    let (_temp, _, m) = fixture();
    let target = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = target.local_addr().unwrap().port();
    app(root(&m), "A");
    fs::create_dir_all(root(&m).join(".claude")).unwrap();
    fs::write(
        root(&m).join(".claude/launch.json"),
        json!({"configurations":[{"port":port}]}).to_string(),
    )
    .unwrap();
    assert_eq!(detect_visual_proof(root(&m), None), (true, None));
    target.set_nonblocking(true).unwrap();
    assert_eq!(
        target.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );

    // A real responding listener is still discoverable by an ordinary
    // project. Only the opt-in changes discovery, even at the same address.
    fs::write(root(&m).join("index.html"), "<p>other</p>").unwrap();
    let mut other =
        codevalanche_static_preview::StaticPreviewServer::start(root(&m), 0, "control").unwrap();
    let port = other.port();
    fs::write(
        root(&m).join(".claude/launch.json"),
        json!({"configurations":[{"port":port}]}).to_string(),
    )
    .unwrap();
    assert_eq!(detect_visual_proof(root(&m), None), (true, None));
    fs::write(
        root(&m).join("package.json"),
        r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"1.0.0"}}"#,
    )
    .unwrap();
    assert_eq!(
        detect_visual_proof(root(&m), None),
        (true, Some(format!("http://localhost:{port}/")))
    );
    other.shutdown().unwrap();
}

#[test]
fn two_copies_same_requested_port_then_crash_restart_and_stop() {
    let (temp, ctx, a) = node_context();
    let b = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Copy B","fidelityMode":"close"}),
    )
    .unwrap()["workspace"]
        .clone();
    app(root(&a), "alpha");
    app(root(&b), "bravo");
    let service = PreviewService::with_authority(Arc::new(NoAdoption));
    let asked = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let start = |m| {
        service
            .start_manifest_at(&ctx, m, Some("same-token"), false, Some(asked))
            .unwrap()
    };
    start(&a);
    start(&b);
    let (pa, ra) = running(&service, &ctx, &a);
    let (pb, rb) = running(&service, &ctx, &b);
    assert!(pa == asked || pb == asked);
    assert_ne!(pa, pb);
    assert_ne!(ra["port"], rb["port"]);
    for key in ["data", "home", "tmp"] {
        assert_ne!(ra[key], rb[key], "{key}");
        for info in [&ra, &rb] {
            let path = Path::new(info[key].as_str().unwrap());
            assert!(path.is_dir() && path.starts_with(temp.path()));
            assert!(!path.starts_with(root(&a)) && !path.starts_with(root(&b)));
        }
    }
    for (m, r) in [(&a, &ra), (&b, &rb)] {
        let path = Path::new(r["data"].as_str().unwrap()).parent().unwrap();
        let receipt: Value =
            serde_json::from_slice(&fs::read(path.join("launch.json")).unwrap()).unwrap();
        assert_eq!(receipt["workspaceId"], m["id"]);
        assert_eq!(receipt["launchId"], "same-token");
        assert_eq!(
            receipt["spaceId"],
            path.file_name().unwrap().to_str().unwrap()
        );
        assert!(service.logs_manifest(&ctx, m, 80).unwrap()["log"]
            .as_str()
            .unwrap()
            .contains(receipt["spaceId"].as_str().unwrap()));
    }
    for (p, r, label) in [(pa, &ra, "alpha"), (pb, &rb, "bravo")] {
        assert_eq!(r["origin"], format!("http://127.0.0.1:{p}"));
        assert_eq!(r["api"], r["origin"]);
        let answer = get(p, "/data");
        assert!(answer.ends_with(label), "{answer}");
        assert!(answer.contains("connect-src 'self';"));
        assert!(!answer.contains("http://127.0.0.1:1;"));
    }
    assert!(get(pa, "/crash").ends_with("bye"));
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let status = service.session_manifest(&ctx, &a).unwrap();
        if status["status"] == "failed" {
            break;
        }
        assert!(Instant::now() < deadline, "{status}");
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(TcpListener::bind(("127.0.0.1", pa)).is_ok());
    assert!(!Path::new(ra["home"].as_str().unwrap()).exists());
    assert!(Path::new(rb["home"].as_str().unwrap()).exists());
    fs::write(root(&a).join("seed"), "new-alpha").unwrap();
    start(&a);
    let (next, again) = running(&service, &ctx, &a);
    assert_ne!(ra["data"], again["data"]);
    assert!(get(next, "/data").ends_with("new-alpha"));
    assert!(get(pb, "/data").ends_with("bravo"));
    assert_eq!(
        fs::read_to_string(Path::new(ra["data"].as_str().unwrap()).join("row")).unwrap(),
        "alpha"
    );
    service.stop_manifest(&ctx, &a, None).unwrap();
    assert!(!Path::new(again["tmp"].as_str().unwrap()).exists());
    assert!(TcpListener::bind(("127.0.0.1", next)).is_ok());
    assert!(get(pb, "/data").ends_with("bravo"));
    service.stop_manifest(&ctx, &b, None).unwrap();
    assert!(TcpListener::bind(("127.0.0.1", pb)).is_ok());
    drop(service);
    // A fresh Preview owner with the same profile and workspace reuses
    // neither the ports as identity nor the retained result as input.
    let reopened = PreviewService::new();
    fs::write(root(&b).join("seed"), "new-bravo").unwrap();
    reopened
        .start_manifest_at(&ctx, &b, Some("same-token"), false, Some(pb))
        .unwrap();
    let (fresh, now) = running(&reopened, &ctx, &b);
    assert_eq!(fresh, pb);
    assert_ne!(now["data"], rb["data"]);
    assert!(get(fresh, "/data").ends_with("new-bravo"));
    reopened.stop_manifest(&ctx, &b, None).unwrap();
    eprintln!("requested {asked}, proxies {pa}/{pb}, restart {next}, values alpha/bravo then new-alpha/bravo");
}

#[test]
fn nested_siblings_do_not_share_a_session_or_authority() {
    let (_temp, ctx, m) = node_context();
    let first = root(&m).join("first");
    let second = root(&m).join("second");
    app(&first, "first");
    app(&second, "second");
    let a = nested_manifest(&m, &first);
    let b = nested_manifest(&m, &second);
    let service = PreviewService::new();
    service.start_manifest(&ctx, &a, None, false).unwrap();
    assert!(service.start_manifest(&ctx, &b, None, false).is_err());
    let (pa, _) = running(&service, &ctx, &a);
    assert!(service.session_manifest(&ctx, &b).is_err());
    assert!(service.stop_manifest(&ctx, &b, None).is_err());
    assert!(service.logs_manifest(&ctx, &b, 30).is_err());
    assert!(get(pa, "/data").ends_with("first"));
    assert_eq!(service.session_manifest(&ctx, &m).unwrap()["port"], pa);
    service.stop_manifest(&ctx, &m, None).unwrap();
    service.start_manifest(&ctx, &b, None, false).unwrap();
    let (pb, _) = running(&service, &ctx, &b);
    assert!(get(pb, "/data").ends_with("second"));
    service.stop_manifest(&ctx, &m, None).unwrap();
}

#[test]
fn malformed_opt_in_never_launches_an_ordinary_server() {
    let (_temp, ctx, m) = fixture();
    fs::write(
        root(&m).join("package.json"),
        r#"{"scripts":{"dev":"vite"},"codevalanche":{"isolatedPreview":"yes"}}"#,
    )
    .unwrap();
    let service = PreviewService::new();
    service.start_manifest(&ctx, &m, None, false).unwrap();
    assert_eq!(settle(&service, &ctx, &m)["status"], "failed");
}

#[test]
fn a_new_listener_cannot_take_over_an_isolated_server() {
    let (_temp, ctx, m) = node_context();
    app(root(&m), "only");
    let service = PreviewService::new();
    service.start_manifest(&ctx, &m, None, false).unwrap();
    let (p, r) = running(&service, &ctx, &m);
    assert!(get(p, "/release").ends_with("closed"));
    let child = r["port"].as_u64().unwrap() as u16;
    let deadline = Instant::now() + Duration::from_secs(3);
    let replacement = loop {
        if let Ok(l) = TcpListener::bind(("127.0.0.1", child)) {
            break l;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    };
    replacement.set_nonblocking(true).unwrap();
    let answer = std::thread::spawn(move || get(p, "/data"));
    let mut received = vec![];
    while !answer.is_finished() {
        assert!(Instant::now() < deadline);
        if let Ok((mut socket, _)) = replacement.accept() {
            socket
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut buf = [0; 512];
            if let Ok(n) = socket.read(&mut buf) {
                received.extend_from_slice(&buf[..n]);
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(answer.join().unwrap().starts_with("HTTP/1.1 502"));
    assert!(received.is_empty(), "no request may reach the replacement");
    service.stop_manifest(&ctx, &m, None).unwrap();
}
