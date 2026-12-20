#[path = "fn4-native-host.rs"]
mod host_fixture;
use codevalanche_conversations::{host::NativeHost, services};
use codevalanche_desktop_shell::{
    host_capability,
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
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
struct Upstream {
    origin: String,
    calls: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Upstream {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (count, done) = (calls.clone(), stop.clone());
        let handle = thread::spawn(move || {
            while !done.load(Ordering::Acquire) {
                match listener.accept() {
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
                        let _=stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nNODE");
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("fixture accept: {e}"),
                }
            }
        });
        Self {
            origin,
            calls,
            stop,
            thread: Some(handle),
        }
    }
}
impl Drop for Upstream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.thread.take().unwrap().join().unwrap();
    }
}
fn request(proxy: &AuthenticatedProxy, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",host_capability(proxy.origin()).unwrap(),body.len()).unwrap();
    stream.write_all(body).unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|b| b == b"\r\n\r\n").unwrap();
    let code = std::str::from_utf8(&raw[9..12]).unwrap().parse().unwrap();
    (code, raw[split + 4..].to_vec())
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
        thread::sleep(Duration::from_millis(75));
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
