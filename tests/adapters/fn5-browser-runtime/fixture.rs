pub(crate) use codevalanche_browser_runtime::{
    BrowserAnswer, BrowserAuthority, BrowserRequest, BrowserSubject, PreviewLaunch,
};
pub(crate) use serde_json::{json, Value};
pub(crate) use std::{
    collections::HashMap,
    io::{Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

pub(crate) struct Fixture {
    pub(crate) root: tempfile::TempDir,
    pub(crate) authority: Arc<BrowserAuthority>,
    #[allow(dead_code)] // Exercised by integration flows; lifecycle tests share this fixture.
    pub(crate) origin: String,
    pub(crate) stop: Arc<AtomicBool>,
    #[allow(dead_code)] // Integration-only network observation.
    pub(crate) pulses: Arc<AtomicUsize>,
    #[allow(dead_code)] // Integration-only request/cookie observation.
    pub(crate) requests: Arc<Mutex<Vec<String>>>,
    pub(crate) server: Option<thread::JoinHandle<()>>,
}
impl Fixture {
    pub(crate) fn new() -> Self {
        Self::with_background(false)
    }
    pub(crate) fn with_background(background: bool) -> Self {
        Self::with_script(background, "")
    }
    pub(crate) fn with_script(background: bool, script: &str) -> Self {
        Self::with_browser(background, script, false)
    }
    pub(crate) fn with_browser(background: bool, script: &str, headed: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let workspace = root
            .path()
            .join("workspaces")
            .join("local-dev")
            .join("cws_preview");
        std::fs::create_dir_all(workspace.join(".creator")).unwrap();
        std::fs::create_dir_all(root.path().join("profile")).unwrap();
        std::fs::write(workspace.join(".creator/workspace.json"),serde_json::to_vec_pretty(&json!({"id":"cws_preview","tenantId":"local-dev","ownerId":"local-user","name":"Fixture project","slug":"fixture","templateId":"old_web_template","fidelityMode":"close","brief":"Build a small tool.","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":workspace,"gitInitialized":false,"gitManagement":"codevalanche"})).unwrap()).unwrap();
        std::fs::write(root.path().join("profile/settings.json"),serde_json::to_vec_pretty(&json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":"block"}})).unwrap()).unwrap();
        let context = browser_bootstrap::Context {
            storage_root: root.path().join("workspaces"),
            profile_dir: Some(root.path().join("profile")),
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            pc_name: "Fixture".into(),
            browser_policy: false,
            now: None,
        };
        browser_bootstrap::read_workspace(&context, "cws_preview")
            .expect("fixture workspace must resolve before browser tests");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let done = stop.clone();
        let pulses = Arc::new(AtomicUsize::new(0));
        let pulse_count = pulses.clone();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        let script = script.to_owned();
        let server = thread::spawn(move || {
            let mut connections = vec![];
            while !done.load(Ordering::Acquire) {
                if let Ok((mut socket, _)) = listener.accept() {
                    let recorded = recorded.clone();
                    let pulse_count = pulse_count.clone();
                    let script = script.clone();
                    connections.push(thread::spawn(move||{
                    socket.set_nonblocking(false).unwrap();socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    let mut bytes=vec![];let mut chunk=[0;2048];
                    while !bytes.windows(4).any(|part|part==b"\r\n\r\n")&&bytes.len()<65536{match socket.read(&mut chunk){Ok(0)=>return,Ok(count)=>bytes.extend_from_slice(&chunk[..count]),Err(_)=>return}}
                    if !bytes.windows(4).any(|part|part==b"\r\n\r\n"){return;}
                    let count=bytes.len();
                    recorded
                        .lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&bytes[..count]).into_owned());
                    if String::from_utf8_lossy(&bytes[..count]).starts_with("GET /delayed-image ") {
                        thread::sleep(Duration::from_millis(500));
                        let image =
                            b"<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'></svg>";
                        let _=write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: image/svg+xml\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",image.len());
                        let _ = socket.write_all(image);
                        return;
                    }
                    if String::from_utf8_lossy(&bytes[..count])
                        .starts_with("GET /fixture-download ")
                    {
                        let _=socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=fixture.txt\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfixture ");
                        let _ = socket.flush();
                        thread::sleep(Duration::from_millis(400));
                        let _ = socket.write_all(b"bytes");
                        return;
                    }
                    if String::from_utf8_lossy(&bytes[..count])
                        .starts_with("GET /truncated-download ")
                    {
                        let _=socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=interrupted.txt\r\nContent-Length: 1000000\r\nConnection: close\r\n\r\npartial fixture bytes");
                        let _ = socket.flush();
                        thread::sleep(Duration::from_millis(200));
                        return;
                    }
                    if String::from_utf8_lossy(&bytes[..count]).starts_with("GET /slow ") {
                        thread::sleep(Duration::from_millis(500));
                    }
                    if String::from_utf8_lossy(&bytes).starts_with("GET /pulse ") {
                        pulse_count.fetch_add(1, Ordering::AcqRel);
                    }
                    let mut body=include_str!("../fn5-browser-fixture.html").replace("document.querySelector('#result').textContent='Salvat'","document.querySelector('#result').textContent=document.querySelector('#name').value");
                    if background {
                        body.push_str("<script>setTimeout(()=>fetch('/pulse'),800)</script>");
                    }
                    if !script.is_empty() {
                        body.push_str(&format!("<script>{script}</script>"));
                    }
                    let _=write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                    }));
                } else {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            for connection in connections {
                connection.join().unwrap();
            }
        });
        let env = HashMap::from([
            (
                "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
                root.path()
                    .join("profile/settings.json")
                    .to_str()
                    .unwrap()
                    .into(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_ROOT".into(),
                root.path().join("workspaces").to_str().unwrap().into(),
            ),
            (
                "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
                root.path().join("browser-temp").to_str().unwrap().into(),
            ),
            (
                "CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(),
                std::env::var(if headed {
                    "FN5_CHROMIUM_HEADED"
                } else {
                    "FN5_CHROMIUM"
                })
                .expect("set the requested fixture Chromium executable"),
            ),
            (
                "CODEVALANCHE_DESKTOP_COMPUTER_USE_CAPABILITY".into(),
                "a".repeat(64),
            ),
            ("CODEVALANCHE_DESKTOP_PLATFORM".into(), "win32".into()),
        ]);
        let authority = BrowserAuthority::from_values(&env).unwrap();
        authority.publish_launch(PreviewLaunch {
            tenant_id: "local-dev".into(),
            workspace_id: "cws_preview".into(),
            launch_id: "fixture-launch".into(),
            url: format!("{origin}/"),
            status: "running".into(),
        });
        Self {
            root,
            authority,
            origin,
            stop,
            pulses,
            requests,
            server: Some(server),
        }
    }
    pub(crate) fn command(&self, action: &str, extra: Value) -> BrowserRequest {
        let mut input = json!({"action":action,"workspaceId":"cws_preview","viewport":{"width":480,"height":360}});
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        BrowserRequest {
            method: "POST".into(),
            path: "/api/codevalanche-desktop/browser/preview".into(),
            query: vec![],
            headers: vec![],
            body: serde_json::to_vec(&input).unwrap(),
            subject: BrowserSubject {
                tenant_id: "local-dev".into(),
                user_id: "local-user".into(),
                roles: vec!["owner".into()],
                disabled_actions: vec![],
            },
            app_origin: "http://127.0.0.1:3000".into(),
        }
    }
    pub(crate) fn raw_call(&self, action: &str, extra: Value) -> BrowserAnswer {
        self.authority.answer(self.command(action, extra))
    }
    #[allow(dead_code)] // Integration-only cross-artifact setup.
    pub(crate) fn create_artifact_workspace(&self, id: &str) -> std::path::PathBuf {
        let other = self.root.path().join("workspaces/local-dev").join(id);
        std::fs::create_dir_all(other.join(".creator")).unwrap();
        let mut manifest: Value = serde_json::from_slice(
            &std::fs::read(
                self.root
                    .path()
                    .join("workspaces/local-dev/cws_preview/.creator/workspace.json"),
            )
            .unwrap(),
        )
        .unwrap();
        manifest["id"] = json!(id);
        manifest["rootDir"] = json!(other);
        std::fs::write(
            other.join(".creator/workspace.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        other
    }
    #[allow(dead_code)] // Integration-only HTTP route composition.
    pub(crate) fn route(&self, method: &str, path: &str, body: Value) -> Value {
        let mut input = self.command("observe", json!({}));
        input.method = method.into();
        input.path = path.into();
        input.body = serde_json::to_vec(&body).unwrap();
        let answer = self.authority.answer(input);
        assert_eq!(
            answer.status,
            200,
            "{}",
            String::from_utf8_lossy(&answer.body)
        );
        serde_json::from_slice(&answer.body).unwrap()
    }
    pub(crate) fn call(&self, action: &str, extra: Value) -> Result<Value, Value> {
        let response = self.raw_call(action, extra);
        let value: Value = serde_json::from_slice(&response.body).unwrap();
        if response.status == 200 {
            Ok(value["result"].clone())
        } else {
            Err(value)
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.authority.retire_sessions();
        self.stop.store(true, Ordering::Release);
        if let Some(server) = self.server.take() {
            server.join().unwrap();
        }
    }
}
