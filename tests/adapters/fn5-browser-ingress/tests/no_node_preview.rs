use base64::Engine;
use codevalanche_browser_runtime::BrowserAuthority;
use fn5_browser_ingress_contracts::{
    host_capability, native_guest_provenance,
    proxy::{
        browser::BrowserIngress,
        cookies::{SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
    register_real_browser_callback_fixture,
    sidecar_supervisor::{
        demand::{DemandConfig, DemandPhase, NodeDemand},
        SidecarSupervisor, SupervisorPolicy,
    },
    CallbackFixture,
};
use hmac::{Hmac, Mac};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[test]
fn actual_rust_ingress_preview_effects_pixels_consent_and_routes_do_not_start_node() {
    let fixture = NoNodeFixture::new();
    fixture.assert_dormant("before browser");
    fixture.publish_launch();
    let first = fixture.preview("observe", json!({"url":"/"}));
    assert_eq!(first["title"], "FN-5 browser fixture");
    assert_eq!(first["snapshot"]["sessionKey"], "fixture:e2e");
    let mut pixel_results = vec![];
    for (name, capture) in [("viewport.png", Some("viewport")), ("full-page.png", None)] {
        let mut body = json!({"url":format!("{}/",fixture.html.origin),"workspaceId":"fixture","width":480,"height":360});
        if let Some(capture) = capture {
            body["capture"] = json!(capture);
        }
        let response = fixture.public(
            "POST",
            "/api/codevalanche-desktop/browser/screenshot",
            &body,
        );
        assert_eq!(
            response.status,
            200,
            "{}",
            String::from_utf8_lossy(&response.body)
        );
        let receipt: Value = serde_json::from_slice(
            &base64::engine::general_purpose::STANDARD
                .decode(
                    response
                        .header("x-codevalanche-preview-evidence-receipt")
                        .unwrap(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(receipt["launchId"], fixture.launch_id);
        assert_eq!(receipt["workspaceId"], "fixture");
        assert_eq!(receipt["tenantId"], "local-dev");
        let sha = format!("{:x}", Sha256::digest(&response.body));
        assert_eq!(receipt["contentSha256"], sha);
        assert_eq!(
            response.header("x-codevalanche-preview-evidence-sha256"),
            Some(sha.as_str())
        );
        let expected = std::fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../audit/FN-5/baseline")
                .join(name),
        )
        .unwrap();
        pixel_results.push(compare_pixels(name, &expected, &response.body));
    }
    fixture.preview("navigate", json!({"url":"/actions"}));
    let typed=fixture.preview("type",json!({"selector":"#name","text":"Țară și browser","clear":true,"waitForText":"Țară și browser"}));
    assert!(typed["visibleText"]
        .as_str()
        .unwrap()
        .contains("Țară și browser"));
    let clicked = fixture.preview("click", json!({"selector":"#save"}));
    assert!(clicked["visibleText"].as_str().unwrap().contains("Salvat"));
    let deep = fixture.preview("click", json!({"selector":"#deep button"}));
    assert!(deep["visibleText"].as_str().unwrap().contains("Adânc OK"));
    let shadow = fixture.preview("click", json!({"selector":"#shadow-save"}));
    assert!(shadow["interactiveElements"]
        .as_array()
        .unwrap()
        .iter()
        .any(|element| element["text"] == "Shadow OK"));
    let frame=fixture.preview("click",json!({"selector":"iframe >> internal:control=enter-frame >> css=#framed","waitForText":"Cadru OK"}));
    assert!(frame["visibleText"].as_str().unwrap().contains("Cadru OK"));
    fixture.preview("navigate", json!({"url":"/next"}));
    let back = fixture.preview("history", json!({"direction":"back"}));
    assert_eq!(back["url"], format!("{}/actions", fixture.html.origin));
    assert_eq!(back["history"]["moved"], true);
    assert_eq!(fixture.public("POST","/api/codevalanche-desktop/browser/history",&json!({"workspaceId":"fixture","url":format!("{}/actions",fixture.html.origin),"title":"Native E2E"})).status,200);
    let history = fixture
        .public(
            "GET",
            "/api/codevalanche-desktop/browser/history?workspaceId=fixture",
            &Value::Null,
        )
        .json();
    assert!(!history["entries"].as_array().unwrap().is_empty());
    assert_eq!(
        fixture
            .public(
                "GET",
                "/api/codevalanche-desktop/browser/downloads",
                &Value::Null
            )
            .status,
        200
    );
    let reachability = fixture.public(
        "GET",
        &format!(
            "/api/codevalanche-desktop/browser-reachability?url={}",
            url::form_urlencoded::byte_serialize(fixture.html.origin.as_bytes())
                .collect::<String>()
        ),
        &Value::Null,
    );
    assert_eq!(
        reachability.status,
        200,
        "{}",
        String::from_utf8_lossy(&reachability.body)
    );
    assert_eq!(reachability.json()["reachable"], true);
    let bootstrap = fixture.public(
        "GET",
        "/api/codevalanche-desktop/browser/studio-bootstrap?workspaceId=fixture",
        &Value::Null,
    );
    assert_eq!(
        bootstrap.status,
        200,
        "{}",
        String::from_utf8_lossy(&bootstrap.body)
    );
    fixture.settings("ask");
    let mut permission = json!({"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:permission-run","runKey":"permission-run","runBoundLifetime":true,"url":"https://permission.example.test/path?token=synthetic","prepareOnly":true});
    let pending = fixture.handoff("previewCommand", permission.clone());
    assert_eq!(pending["result"]["pending"], true);
    let id = pending["result"]["requestId"].clone();
    let listed = fixture
        .public(
            "GET",
            "/api/codevalanche-desktop/browser/consent",
            &Value::Null,
        )
        .json();
    assert!(listed["requests"]
        .as_array()
        .unwrap()
        .iter()
        .any(|request| request["id"] == id));
    assert_eq!(
        fixture
            .public(
                "POST",
                "/api/codevalanche-desktop/browser/consent",
                &json!({"requestId":id,"decision":"allow_once"})
            )
            .status,
        200
    );
    permission.as_object_mut().unwrap().remove("prepareOnly");
    permission["requestId"] = id;
    let answered = fixture.handoff("previewCommand", permission);
    assert_eq!(answered["result"]["grantedBy"], "prompt: allowed once");
    fixture.assert_dormant("after browser effects and all six routes");
    fixture.preview("dispose", json!({"allRuns":true}));
    fixture.authority.retire_sessions();
    let observation = fixture.finish_observation(pixel_results);
    println!("{}", serde_json::to_string(&observation).unwrap());
}

struct Response {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}
impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|error| {
            panic!(
                "invalid response JSON: {error}: {}",
                String::from_utf8_lossy(&self.body)
            )
        })
    }
}
fn request(origin: &str, method: &str, path: &str, headers: &str, body: &[u8]) -> Response {
    let address = origin.strip_prefix("http://").unwrap();
    let mut socket = TcpStream::connect(address).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    write!(socket,"{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n",body.len()).unwrap();
    socket.write_all(body).unwrap();
    let mut bytes = vec![];
    socket.read_to_end(&mut bytes).unwrap();
    let split = bytes
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .expect("HTTP response headers");
    let head = String::from_utf8(bytes[..split].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers: HashMap<String, String> = lines
        .filter_map(|line| {
            line.split_once(':')
                .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().into()))
        })
        .collect::<HashMap<_, _>>();
    let mut body = bytes[split + 4..].to_vec();
    if headers
        .get("transfer-encoding")
        .is_some_and(|value| value.eq_ignore_ascii_case("chunked"))
    {
        let mut decoded = vec![];
        let mut offset = 0;
        loop {
            let end = body[offset..]
                .windows(2)
                .position(|part| part == b"\r\n")
                .unwrap()
                + offset;
            let size = usize::from_str_radix(
                std::str::from_utf8(&body[offset..end])
                    .unwrap()
                    .split(';')
                    .next()
                    .unwrap(),
                16,
            )
            .unwrap();
            offset = end + 2;
            if size == 0 {
                break;
            }
            decoded.extend_from_slice(&body[offset..offset + size]);
            offset += size + 2;
        }
        body = decoded;
    }
    Response {
        status,
        headers,
        body,
    }
}
struct HtmlServer {
    origin: String,
    stop: Arc<AtomicBool>,
    requests: Arc<AtomicUsize>,
    thread: Option<thread::JoinHandle<()>>,
}
impl HtmlServer {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let end = stop.clone();
        let requests = Arc::new(AtomicUsize::new(0));
        let counts = requests.clone();
        let thread = thread::spawn(move || {
            let mut clients = vec![];
            while !end.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut socket, _)) => {
                        let counts = counts.clone();
                        clients.push(thread::spawn(move||{socket.set_nonblocking(false).unwrap();socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();let mut bytes=vec![];let mut part=[0;2048];while !bytes.windows(4).any(|part|part==b"\r\n\r\n")&&bytes.len()<65536{match socket.read(&mut part){Ok(0)=>return,Ok(count)=>bytes.extend_from_slice(&part[..count]),Err(_)=>return}}if !bytes.windows(4).any(|part|part==b"\r\n\r\n"){return;}counts.fetch_add(1,Ordering::SeqCst);let request=String::from_utf8_lossy(&bytes);let mut body=include_str!("../../fn5-browser-fixture.html").to_owned();if request.starts_with("GET /actions "){body.push_str(r#"<script>document.querySelector('#name').addEventListener('input',()=>document.querySelector('#result').textContent=document.querySelector('#name').value);document.querySelector('iframe').srcdoc='<button id="framed" onclick="this.textContent=\'Cadru OK\';parent.document.querySelector(\'#result\').textContent=\'Cadru OK\'">Cadru</button>';</script>"#);}let _=write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());}));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("HTML listener error: {error}"),
                }
            }
            for client in clients {
                client.join().unwrap();
            }
        });
        Self {
            origin,
            stop,
            requests,
            thread: Some(thread),
        }
    }
}
impl Drop for HtmlServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}

#[derive(Clone, Serialize)]
struct ChildProcess {
    pid: u32,
    parent: u32,
    name: String,
}
#[cfg(windows)]
fn descendants(root: u32) -> Vec<ChildProcess> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        assert!(snapshot != INVALID_HANDLE_VALUE);
        let mut entry = std::mem::zeroed::<PROCESSENTRY32W>();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut all = vec![];
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                all.push(ChildProcess {
                    pid: entry.th32ProcessID,
                    parent: entry.th32ParentProcessID,
                    name: String::from_utf16_lossy(&entry.szExeFile[..end]),
                });
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
        let mut parents = vec![root];
        let mut found = vec![];
        while let Some(parent) = parents.pop() {
            for process in all
                .iter()
                .filter(|process| process.parent == parent && process.pid != root)
            {
                if !found
                    .iter()
                    .any(|seen: &ChildProcess| seen.pid == process.pid)
                {
                    parents.push(process.pid);
                    found.push(process.clone());
                }
            }
        }
        found
    }
}
#[cfg(not(windows))]
fn descendants(root: u32) -> Vec<ChildProcess> {
    let mut all = vec![];
    for entry in fs::read_dir("/proc").unwrap().flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|value| value.parse::<u32>().ok())
        else {
            continue;
        };
        let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some((name, rest)) = stat.split_once(") ") else {
            continue;
        };
        let fields = rest.split_whitespace().collect::<Vec<_>>();
        if let Some(parent) = fields.get(1).and_then(|value| value.parse().ok()) {
            all.push(ChildProcess {
                pid,
                parent,
                name: name.split_once('(').unwrap().1.into(),
            });
        }
    }
    let mut parents = vec![root];
    let mut found = vec![];
    while let Some(parent) = parents.pop() {
        for process in all
            .iter()
            .filter(|process| process.parent == parent && process.pid != root)
        {
            if !found
                .iter()
                .any(|seen: &ChildProcess| seen.pid == process.pid)
            {
                parents.push(process.pid);
                found.push(process.clone());
            }
        }
    }
    found
}
struct Census {
    stop: Arc<AtomicBool>,
    history: Arc<Mutex<HashMap<String, ChildProcess>>>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Census {
    fn new() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let end = stop.clone();
        let history = Arc::new(Mutex::new(HashMap::new()));
        let store = history.clone();
        let root = std::process::id();
        let thread = thread::spawn(move || {
            while !end.load(Ordering::SeqCst) {
                for process in descendants(root) {
                    store
                        .lock()
                        .unwrap()
                        .insert(format!("{}:{}", process.pid, process.name), process);
                }
                thread::sleep(Duration::from_millis(25));
            }
        });
        Self {
            stop,
            history,
            thread: Some(thread),
        }
    }
    fn observed(&self) -> Vec<ChildProcess> {
        self.history.lock().unwrap().values().cloned().collect()
    }
}
impl Drop for Census {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}
fn is_node(process: &ChildProcess) -> bool {
    matches!(
        process.name.to_ascii_lowercase().as_str(),
        "node" | "node.exe"
    )
}
fn is_chrome(process: &ChildProcess) -> bool {
    let name = process.name.to_ascii_lowercase();
    name.contains("chrome") || name.contains("chromium")
}

struct UnusedUpstream {
    origin: String,
    requests: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl UnusedUpstream {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let end = stop.clone();
        let thread = thread::spawn(move || {
            while !end.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut socket, _)) => {
                        count.fetch_add(1, Ordering::SeqCst);
                        let _ = socket.set_nonblocking(false);
                        let _ = socket.set_read_timeout(Some(Duration::from_millis(100)));
                        let mut bytes = [0; 4096];
                        let _ = socket.read(&mut bytes);
                        let _=socket.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("upstream counter failed: {error}"),
                }
            }
        });
        Self {
            origin,
            requests,
            stop,
            thread: Some(thread),
        }
    }
}
impl Drop for UnusedUpstream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}
struct NoNodeFixture {
    root: tempfile::TempDir,
    html: HtmlServer,
    authority: Arc<BrowserAuthority>,
    proxy: AuthenticatedProxy,
    callback: CallbackFixture,
    launch_id: String,
    starts: Arc<AtomicUsize>,
    upstream: UnusedUpstream,
    _supervisor: SidecarSupervisor,
    demand: Arc<NodeDemand>,
    census: Census,
}
impl NoNodeFixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let html = HtmlServer::new();
        let workspace = root.path().join("workspaces/local-dev/fixture");
        fs::create_dir_all(workspace.join(".creator")).unwrap();
        fs::create_dir_all(root.path().join("profile")).unwrap();
        fs::write(workspace.join(".creator/workspace.json"),json!({"id":"fixture","tenantId":"local-dev","ownerId":"local-user","name":"No Node native ingress fixture","slug":"fixture","templateId":"old_web_template","fidelityMode":"close","brief":"Synthetic browser application","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":workspace,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
        let secret = "synthetic-no-node-preview-session-secret";
        let environment = HashMap::from([
            ("NODE_ENV".into(), "test".into()),
            (
                "CODEVALANCHE_IDENTITY_ADAPTER".into(),
                "desktop-cookie".into(),
            ),
            (
                "CODEVALANCHE_ENTITLEMENTS_ADAPTER".into(),
                "local-dev".into(),
            ),
            ("CODEVALANCHE_SESSION_SECRET".into(), secret.into()),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                root.path().join("profile").display().to_string(),
            ),
            (
                "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
                root.path()
                    .join("profile/settings.json")
                    .display()
                    .to_string(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_ROOT".into(),
                root.path().join("workspaces").display().to_string(),
            ),
            (
                "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
                root.path().join("browser-temp").display().to_string(),
            ),
            (
                "CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(),
                std::env::var("FN5_CHROMIUM").expect("explicit fixture Chromium"),
            ),
        ]);
        fs::write(root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":"block"}}).to_string()).unwrap();
        let starts = Arc::new(AtomicUsize::new(0));
        let count = starts.clone();
        let supervisor = SidecarSupervisor::dormant(
            Arc::new(move |_| {
                count.fetch_add(1, Ordering::SeqCst);
                Err("unexpected Node demand in browser test".into())
            }),
            SupervisorPolicy::default(),
            DemandConfig {
                enabled: true,
                idle_timeout: Duration::from_secs(60),
                wait_timeout: Duration::from_secs(1),
            },
        );
        let demand = supervisor.node_demand().unwrap();
        let upstream = UnusedUpstream::new();
        let authority = BrowserAuthority::from_values(&environment).unwrap();
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(secret)));
        let proxy = AuthenticatedProxy::start(
            ProxyConfig::new(upstream.origin.clone(), "synthetic-no-node-launch")
                .with_browser(Some(BrowserIngress::new(authority.clone(), &environment)))
                .with_node_demand(Some(demand.clone())),
            jar,
        )
        .unwrap();
        let callback = register_real_browser_callback_fixture(&proxy);
        let launch_id = uuid::Uuid::new_v4().to_string();
        let census = Census::new();
        Self {
            root,
            html,
            authority,
            proxy,
            callback,
            launch_id,
            starts,
            upstream,
            _supervisor: supervisor,
            demand,
            census,
        }
    }
    fn public(&self, method: &str, path: &str, body: &Value) -> Response {
        let body = if method == "GET" {
            vec![]
        } else {
            serde_json::to_vec(body).unwrap()
        };
        request(
            self.proxy.origin(),
            method,
            path,
            &format!(
                "x-codevalanche-proxy-host-capability: {}\r\nOrigin: {}\r\n",
                host_capability(self.proxy.origin()).unwrap(),
                self.proxy.origin()
            ),
            &body,
        )
    }
    fn handoff(&self, kind: &str, mut payload: Value) -> Value {
        payload["expectedSubject"] = json!({"tenantId":"local-dev","userId":"local-user"});
        let body=serde_json::to_vec(&json!({"action":"browserHandoff","request":{"generation":self.callback.harness.bootstrap["sidecarGeneration"],"operationId":uuid::Uuid::new_v4(),"kind":kind,"payload":payload}})).unwrap();
        let key = self.callback.harness.bootstrap["capability"]
            .as_str()
            .unwrap();
        let key = (0..key.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&key[at..at + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
        mac.update(b"codevalanche-backend-lifecycle-v1\0");
        mac.update(&body);
        let signature = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let response = request(
            self.proxy.origin(),
            "POST",
            "/__codevalanche_native/run-lifecycle/v1",
            &format!("x-codevalanche-backend-signature: {signature}\r\n"),
            &body,
        );
        assert_eq!(
            response.status,
            200,
            "{}",
            String::from_utf8_lossy(&response.body)
        );
        assert!(response
            .header("x-codevalanche-backend-response-signature")
            .is_some());
        let answer = response.json();
        assert_eq!(answer["ok"], true, "{answer}");
        answer
    }
    fn publish_launch(&self) {
        self.handoff("launch",json!({"workspaceId":"fixture","launchId":self.launch_id,"url":format!("{}/",self.html.origin),"status":"running","launchRevision":1}));
        assert!(native_guest_provenance(self.proxy.jar()));
    }
    fn preview(&self, action: &str, extra: Value) -> Value {
        let mut payload = json!({"action":action,"workspaceId":"fixture","runKey":"e2e","expectedLaunchId":self.launch_id,"viewport":{"width":480,"height":360}});
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        self.handoff("previewCommand", payload)["result"].clone()
    }
    fn settings(&self, mode: &str) {
        fs::write(self.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":mode,"downloads":"block"}}).to_string()).unwrap();
    }
    fn assert_dormant(&self, stage: &str) {
        assert_eq!(
            self.starts.load(Ordering::SeqCst),
            0,
            "Node starter called: {stage}"
        );
        assert_eq!(
            self.demand.phase(),
            DemandPhase::Dormant,
            "Node demand changed: {stage}"
        );
        assert_eq!(
            self.upstream.requests.load(Ordering::SeqCst),
            0,
            "upstream used: {stage}"
        );
        assert!(
            !self.census.observed().iter().any(is_node),
            "owned Node descendant: {stage}"
        );
    }
    fn finish_observation(&self, pixels: Vec<Value>) -> Value {
        self.assert_dormant("final");
        let deadline = Instant::now() + Duration::from_secs(4);
        while descendants(std::process::id()).iter().any(is_chrome) {
            assert!(Instant::now() < deadline, "owned Chromium did not close");
            thread::sleep(Duration::from_millis(25));
        }
        let children = self.census.observed();
        let chrome = children.iter().filter(|process| is_chrome(process)).count();
        assert!(chrome > 0, "census must actually observe owned Chromium");
        assert!(self.html.requests.load(Ordering::SeqCst) > 0);
        let observation = json!({"schema":"native-browser-no-node-e2e@1","testPid":std::process::id(),"nodeStarts":self.starts.load(Ordering::SeqCst),"upstreamRequests":self.upstream.requests.load(Ordering::SeqCst),"nodeDescendants":children.iter().filter(|process|is_node(process)).count(),"ownedChromiumObserved":chrome,"ownedProcesses":children,"htmlRequests":self.html.requests.load(Ordering::SeqCst),"callback":self.callback.statistics(),"pixels":pixels});
        fs::write(
            self.root.path().join("no-node-observation.json"),
            serde_json::to_vec_pretty(&observation).unwrap(),
        )
        .unwrap();
        observation
    }
}
impl Drop for NoNodeFixture {
    fn drop(&mut self) {
        self.authority.retire_sessions();
        self.callback.harness.stop();
    }
}
fn compare_pixels(name: &str, expected: &[u8], actual: &[u8]) -> Value {
    fn decode(bytes: &[u8]) -> (u32, u32, Vec<u8>) {
        let mut decoder = png::Decoder::new(bytes);
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
        let mut reader = decoder.read_info().unwrap();
        let mut buffer = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buffer).unwrap();
        buffer.truncate(info.buffer_size());
        let rgba = match info.color_type {
            png::ColorType::Rgba => buffer,
            png::ColorType::Rgb => buffer
                .chunks_exact(3)
                .flat_map(|pixel| [pixel[0], pixel[1], pixel[2], 255])
                .collect(),
            kind => panic!("unexpected screenshot color type {kind:?}"),
        };
        (info.width, info.height, rgba)
    }
    let (ew, eh, expected) = decode(expected);
    let (aw, ah, actual) = decode(actual);
    assert_eq!((ew, eh), (aw, ah));
    let different = expected
        .chunks_exact(4)
        .zip(actual.chunks_exact(4))
        .filter(|(expected, actual)| expected != actual)
        .count();
    let total = (ew as usize) * (eh as usize);
    let ratio = different as f64 / total as f64;
    assert!(
        ratio <= 0.001,
        "{name}: {different}/{total} different pixels ({ratio})"
    );
    json!({"name":name,"width":aw,"height":ah,"differentPixels":different,"totalPixels":total,"ratio":ratio})
}
