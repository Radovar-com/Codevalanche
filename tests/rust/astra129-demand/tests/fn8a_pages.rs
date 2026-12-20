//! The actual authenticated host must never forward known static Flight gaps.
use astra129_demand::{
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        studio_static::StaticStudio,
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{demand::DemandConfig, SidecarSupervisor, SupervisorPolicy},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

#[test]
fn authenticated_pages_segments_and_missing_flight_never_wake_node() {
    let root = std::env::temp_dir().join(format!("fn8a-http-{}", std::process::id()));
    fs::create_dir_all(root.join("studio/quick-ask")).unwrap();
    let mut documents = serde_json::Map::new();
    let mut assets = serde_json::Map::new();
    let policy = include_str!("../../../../desktop/src-tauri/src/proxy/studio_static_policy.txt")
        .trim()
        .replace("@SCRIPT_SOURCES@", "'self' 'wasm-unsafe-eval'");
    for (url, file) in [
        ("/studio", "studio.html"),
        ("/account", "account.html"),
        ("/404", "404.html"),
        ("/studio/quick-ask", "studio/quick-ask.html"),
    ] {
        fs::write(root.join(file), url).unwrap();
        documents.insert(url.into(), json!({"file":file,"sha256":format!("{:x}",Sha256::digest(url.as_bytes())),"scriptSrc":["'self'"],"contentSecurityPolicy":policy}));
    }
    for (url, file, body) in [
        ("/404.txt", "404.txt", "not-found-flight"),
        (
            "/studio/__next._full.txt",
            "studio/__next._full.txt",
            "studio-flight",
        ),
        (
            "/studio/quick-ask/__next._full.txt",
            "studio/quick-ask/__next._full.txt",
            "quick-ask-flight",
        ),
    ] {
        fs::write(root.join(file), body).unwrap();
        assets.insert(url.into(),json!({"file":file,"sha256":format!("{:x}",Sha256::digest(body.as_bytes())),"contentType":"text/x-component"}));
    }
    fs::write(root.join("studio-static-manifest.json"),json!({"schemaVersion":1,"entrypoint":"/studio.html","documents":documents,"assets":assets}).to_string()).unwrap();
    let app = StaticStudio::load(&root).unwrap();
    app.set_quick_ask_enabled(false);
    let launches = Arc::new(AtomicUsize::new(0));
    let count = launches.clone();
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            Err("unexpected Node launch".into())
        }),
        SupervisorPolicy::default(),
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_secs(1),
        },
    );
    let config = ProxyConfig::new("http://127.0.0.1:1", "a".repeat(64))
        .supervised_by(supervisor.status())
        .with_node_demand(supervisor.node_demand())
        .with_static_studio(Some(Arc::new(app)));
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "fn8a-isolated-fixture-secret-over-32-bytes",
        ))),
    )
    .unwrap();
    let capability = astra129_demand::host_capability(proxy.origin()).unwrap();
    for (path, status) in [
        ("/account", 200),
        ("/account.txt", 503),
        ("/account/__next._missing.txt", 503),
        ("/studio/quick-ask/__next._full.txt", 404),
        ("/studio/__next._full.txt?tab=bad", 404),
        ("/studio/?workspaceId=fixture", 308),
        ("/browser-remote", 404),
        ("/studio/browser-remote", 404),
    ] {
        let address = proxy.origin().trim_start_matches("http://");
        let mut socket = TcpStream::connect(address).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(socket,"GET {path} HTTP/1.1\r\nHost: {address}\r\nx-codevalanche-proxy-host-capability: {capability}\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        assert!(
            response.starts_with(&format!("HTTP/1.1 {status} ")),
            "{path}: {response}"
        );
        if status == 404 && path.contains(".txt") {
            assert!(response.contains("not-found-flight"));
        }
    }
    assert_eq!(launches.load(Ordering::SeqCst), 0);
    drop(proxy);
    fs::remove_dir_all(root).unwrap();
}
