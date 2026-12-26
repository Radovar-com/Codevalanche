//! FN-7's host rows through the production proxy and ingress: the disk-cleanup
//! route of the process's cleanup owner and Node's terminal gateway, with an
//! upstream that counts every request Node would have received.
use crate::{
    proxy::host_capability_for_origin as host_capability,
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{HttpIngress, NativeRoutesConfig},
        AuthenticatedProxy, ProxyConfig,
    },
};
use serde_json::Value;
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

const SECRET: &str = "native-fn7-isolated-session-secret-32";

struct Upstream {
    origin: String,
    calls: Arc<AtomicUsize>,
    address: std::net::SocketAddr,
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
        // A blocking accept; Drop sets `stop` and connects once to wake it.
        let thread = thread::spawn(move || {
            loop {
                let accepted = listener.accept();
                if done.load(Ordering::Acquire) {
                    break;
                }
                match accepted {
                    Ok((mut stream, _)) => {
                        count.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nNODE");
                    }
                    Err(e) => panic!("fixture accept: {e}"),
                }
            }
        });
        Self {
            origin,
            calls,
            address,
            stop,
            thread: Some(thread),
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

fn request(
    proxy: &AuthenticatedProxy,
    method: &str,
    path: &str,
    extra: &str,
    body: &[u8],
) -> (u16, Vec<u8>) {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",host_capability(proxy.origin()).unwrap(),body.len()).unwrap();
    stream.write_all(body).unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|b| b == b"\r\n\r\n").unwrap();
    let code = std::str::from_utf8(&raw[9..12]).unwrap().parse().unwrap();
    (code, raw[split + 4..].to_vec())
}

#[test]
fn the_production_ingress_answers_fn7_host_rows_without_node() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let standalone = profile.join("standalone");
    std::fs::create_dir_all(&standalone).unwrap();
    let launch_token = "a".repeat(64);
    let environment: BTreeMap<String, String> = [
        ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie"),
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_SESSION_SECRET", SECRET),
        ("CODEVALANCHE_ENTITLEMENTS_ADAPTER", "local-dev"),
        ("CODEVALANCHE_DESKTOP_API_BACKEND", "rust"),
        (
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
            "/kernel-host-not-used-here",
        ),
        ("CODEVALANCHE_DESKTOP_FN7_NATIVE", "1"),
        ("CODEVALANCHE_DESKTOP_FN7_TERMINAL_NATIVE", "1"),
        ("CODEVALANCHE_DESKTOP_NATIVE_DISK_CLEANUP", "1"),
        ("CODEVALANCHE_DESKTOP_CURRENT_VERSION", "1.2.3"),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", launch_token.as_str()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .chain([(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
        profile.to_string_lossy().into_owned(),
    )])
    .collect();
    // The terminal record a launch publishes (`proxy::terminal_session`).
    std::fs::create_dir_all(profile.join("auth")).unwrap();
    let refs = environment
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    crate::fn7_host::cleanup::release();
    crate::fn7_host::cleanup::install(&refs, Arc::new(|| true), Arc::new(|| 0)).unwrap();
    let native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&standalone)).unwrap();
    let names: Vec<_> = native.extensions.routes.iter().map(|r| r.name).collect();
    for row in ["fn7", "fn7_terminal", "fn7_disk_cleanup"] {
        assert!(names.contains(&row), "{row} in {names:?}");
    }
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let upstream = Upstream::start();
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET)));
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(&upstream.origin, launch_token.clone())
            .with_http_ingress(Some(ingress.clone())),
        jar,
    )
    .unwrap();
    std::fs::write(
        profile.join("auth/terminal-session.json"),
        serde_json::to_vec(&serde_json::json!({
            "origin": upstream.origin, "proxyOrigin": proxy.origin(), "token": launch_token
        }))
        .unwrap(),
    )
    .unwrap();

    // Disk cleanup: the owner's report, its validation and its shared latch.
    let (code, body) = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/disk-cleanup",
        "",
        b"",
    );
    assert_eq!(code, 200, "{}", String::from_utf8_lossy(&body));
    let state: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        (state["ok"].clone(), state["enabled"].clone()),
        (Value::Bool(true), Value::Bool(true))
    );
    assert_eq!(state["usage"]["dryRun"], true);
    let (code, body) = request(
        &proxy,
        "POST",
        "/api/codevalanche-desktop/disk-cleanup",
        "",
        br#"{"action":"run"}"#,
    );
    assert_eq!(code, 200, "{}", String::from_utf8_lossy(&body));
    let run: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(run["report"]["dryRun"], false);
    let (code, body) = request(
        &proxy,
        "POST",
        "/api/codevalanche-desktop/disk-cleanup",
        "",
        br#"{"action":"nope"}"#,
    );
    assert_eq!(
        (code, body),
        (
            400,
            br#"{"ok":false,"error":"unsupported_action"}"#.to_vec()
        )
    );
    let (_, body) = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/disk-cleanup",
        "",
        b"",
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["last"],
        run["report"]
    );

    // Terminal gateway: everything the proxy relays carries the sidecar
    // origin and the session cookie, which Node's gateway refuses 403; the
    // native gateway answers the same, with or without a session.
    for (method, path, body) in [
        (
            "GET",
            "/api/codevalanche-desktop/terminal/api/codevalanche/workspaces",
            &b""[..],
        ),
        ("GET", "/api/codevalanche-desktop/terminal", b""),
        (
            "POST",
            "/api/codevalanche-desktop/terminal/open",
            br#"{"workspaceId":"w","conversationId":"c"}"#,
        ),
    ] {
        let (code, answer) = request(
            &proxy,
            method,
            path,
            &format!(
                "x-codevalanche-desktop-launch-token: {launch_token}\r\nOrigin: {}\r\n",
                proxy.origin()
            ),
            body,
        );
        assert_eq!(
            (code, answer),
            (403, br#"{"ok":false}"#.to_vec()),
            "{method} {path}"
        );
    }

    assert_eq!(
        upstream.calls.load(Ordering::SeqCst),
        0,
        "Node received nothing"
    );
    let native = ingress.native_routes().unwrap();
    assert!(
        native.relays.snapshot().is_empty(),
        "{:?}",
        native.relays.snapshot()
    );
    let answers = native.answers.snapshot();
    assert_eq!(answers.get("fn7_disk_cleanup"), Some(&4));
    assert_eq!(answers.get("fn7_terminal"), Some(&3));
    crate::fn7_host::cleanup::release();
}
