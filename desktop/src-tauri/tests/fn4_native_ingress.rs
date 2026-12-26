//! FN-4 chat and REST through the production proxy and ingress, with the
//! native conversation services installed. An integration test, so it has its
//! own process: the installation is process-wide and the other FN-4 tests need
//! a process without it.
#[path = "../../../tests/chat/fn4-native-host-fixture.rs"]
#[allow(dead_code)]
mod host_fixture;
use codevalanche_conversations::{host::NativeHost, services};
use codevalanche_desktop_shell::{
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{HttpIngress, NativeRoutesConfig},
        AuthenticatedProxy, ProxyConfig,
    },
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc,
    },
    thread,
    time::Duration,
};
struct Upstream {
    origin: String,
    calls: Arc<AtomicUsize>,
    /// One message for every request that reaches the fixture Node.
    reached: mpsc::Receiver<()>,
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Upstream {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let origin = format!("http://{address}");
        let calls = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (count, done) = (calls.clone(), stop.clone());
        let (reach, reached) = mpsc::channel();
        // A blocking accept; Drop sets `stop` and connects once to wake it.
        let handle = thread::spawn(move || {
            loop {
                let accepted = listener.accept();
                if done.load(Ordering::Acquire) {
                    break;
                }
                match accepted {
                    Ok((mut stream, _)) => {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        let mut header = Vec::new();
                        let mut byte = [0];
                        while !header.ends_with(b"\r\n\r\n") && header.len() < 65536 {
                            if stream.read_exact(&mut byte).is_err() {
                                break;
                            }
                            header.push(byte[0]);
                        }
                        count.fetch_add(1, Ordering::SeqCst);
                        let _ = reach.send(());
                        let _=stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nNODE");
                    }
                    Err(e) => panic!("fixture accept: {e}"),
                }
            }
        });
        Self {
            origin,
            calls,
            reached,
            address,
            stop,
            thread: Some(handle),
        }
    }
}
impl Drop for Upstream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.address);
        self.thread.take().unwrap().join().unwrap();
    }
}
/// Through the proxy as a host authority does: the shell's own client adds
/// the host capability, which only the crate itself can read.
fn request(proxy: &AuthenticatedProxy, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
    let body: Option<Value> = match method {
        "GET" => None,
        "POST" => Some(serde_json::from_slice(body).unwrap()),
        other => panic!("unsupported method {other}"),
    };
    let answer = codevalanche_desktop_shell::commands::authorities::sidecar_http::request_json(
        proxy.origin(),
        path,
        body.as_ref(),
        Some(Duration::from_secs(20)),
    )
    .unwrap();
    let bytes = answer.body.map(|value| serde_json::to_vec(&value).unwrap()).unwrap_or_default();
    (answer.status, bytes)
}
#[test]
fn real_registered_ingress_serves_native_rest_and_chat_without_an_upstream_request() {
    let (temp, ctx, host) = host_fixture::ingress_fixture();
    let host: Arc<NativeHost> = Arc::new(host);
    let default_host = std::env::var_os("FN4_DEFAULT_NATIVE_HOST").is_some();
    if !default_host {
        services::install(host.clone()).unwrap();
    }
    let made = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Native ingress fixture","templateId":"general_code_project"}),
    )
    .unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap();
    let standalone = temp.path().join("standalone");
    std::fs::create_dir_all(&standalone).unwrap();
    std::fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
    let environment = BTreeMap::from([
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("NODE_ENV".into(), "production".into()),
        (
            "CODEVALANCHE_SESSION_SECRET".into(),
            "native-fn4-isolated-session-secret-32".into(),
        ),
        (
            "CODEVALANCHE_ENTITLEMENTS_ADAPTER".into(),
            "local-dev".into(),
        ),
        ("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "rust".into()),
        (
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
            std::env::var("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH")
                .expect("prepare isolated native authority"),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            ctx.projects.profile_dir.to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            ctx.projects
                .storage_root
                .join("normalization-only")
                .join("..")
                .to_string_lossy()
                .into_owned(),
        ),
        (
            "CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),
            ctx.projects.home_dir.to_string_lossy().into_owned(),
        ),
        ("CODEVALANCHE_NATIVE_ROUTES_FN4".into(), "1".into()),
    ]);
    let native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&standalone)).unwrap();
    assert_eq!(
        native
            .extensions
            .routes
            .iter()
            .filter(|r| r.name == "fn4")
            .count(),
        1
    );
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let upstream = Upstream::start();
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
        "native-fn4-isolated-session-secret-32",
    )));
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(&upstream.origin, "a".repeat(64)).with_http_ingress(Some(ingress.clone())),
        jar,
    )
    .unwrap();
    let conversationPath = format!("/api/codevalanche/workspaces/{wid}/conversations");
    let (code, body) = request(
        &proxy,
        "POST",
        &conversationPath,
        br#"{"title":"Native chat"}"#,
    );
    assert_eq!(
        code,
        201,
        "{}; relays {:?}",
        String::from_utf8_lossy(&body),
        ingress.native_routes().unwrap().relays.snapshot()
    );
    let conversation: Value = serde_json::from_slice(&body).unwrap();
    let cid = conversation["conversation"]["id"].as_str().unwrap();
    let messages = format!("{conversationPath}/{cid}/messages");
    let(code,body)=request(&proxy,"POST",&messages,br#"{"messages":[{"id":"native-input","role":"user","title":"Input","body":"Native hello","createdAt":"2026-10-29T12:00:00.000Z"}]}"#);
    assert_eq!(code, 201, "{}", String::from_utf8_lossy(&body));
    let mut trace = vec![
        "/api/codevalanche-desktop/import/status".to_owned(),
        "/api/codevalanche-desktop/voice/engine".into(),
        "/api/codevalanche-desktop/voice/synthesis".into(),
        conversationPath.clone(),
        format!("{conversationPath}/search?q=Native"),
    ];
    if default_host {
        trace.push(format!(
            "/api/codevalanche/workspaces/{wid}/conversation?conversationId={cid}"
        ));
    }
    for _ in 0..3 {
        for path in &trace {
            let (code, body) = request(&proxy, "GET", path, &[]);
            assert_eq!(code, 200, "{path}: {}", String::from_utf8_lossy(&body));
            assert_ne!(body, b"NODE");
        }
        // A quiet window between rounds: a request that reaches Node ends it
        // at once and fails the test.
        assert_eq!(
            upstream.reached.recv_timeout(Duration::from_millis(75)),
            Err(RecvTimeoutError::Timeout),
            "a request reached Node between rounds"
        );
    }
    assert_eq!(upstream.calls.load(Ordering::SeqCst), 0);
    assert!(ingress
        .native_routes()
        .unwrap()
        .relays
        .snapshot()
        .is_empty());
    assert_eq!(
        ingress
            .native_routes()
            .unwrap()
            .answers
            .snapshot()
            .get("fn4"),
        Some(&((trace.len() * 3 + 2) as u64))
    );
    host.shutdown().unwrap();
}
