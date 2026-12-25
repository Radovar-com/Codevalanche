use crate::{
    native_route_extensions::{ai_connections, REGISTERED},
    proxy::{
        host_capability_for_origin as host_capability,
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{HttpIngress, NativeRoutesConfig},
        AuthenticatedProxy, ProxyConfig,
    },
};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

fn environment(root: &std::path::Path) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
    ] {
        env.insert(key.into(), root.to_str().unwrap().into());
    }
    env.extend([
        ("NODE_ENV".into(), "production".into()),
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        (
            "CODEVALANCHE_SESSION_SECRET".into(),
            "fn2-isolated-ingress-session-secret".into(),
        ),
        (
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
            root.join("kernel.exe").to_str().unwrap().into(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.join("workspaces").to_str().unwrap().into(),
        ),
    ]);
    env
}

#[test]
fn fn2_registration_is_default_off_and_body_methods_have_one_mib() {
    let root = tempfile::tempdir().unwrap();
    let mut env = environment(root.path());
    env.insert("OPENAI_API_KEY".into(), "default-off-synthetic".into());
    assert_eq!(
        env.get("OPENAI_API_KEY").map(String::as_str),
        Some("default-off-synthetic")
    );
    let native = NativeRoutesConfig::from_values(Some("1"), &env, None).unwrap();
    assert!(native.extensions.routes.is_empty());
    // The FN-2 flag also opens the shell-private connections runtime door
    // (3e1ca10874), and nothing else.
    assert_eq!(
        REGISTERED
            .iter()
            .filter(|r| r.flag == ai_connections::FLAG)
            .map(|r| r.name)
            .collect::<Vec<_>>(),
        ["ai_connections", "connections_runtime"]
    );
    env.insert(ai_connections::FLAG.into(), "1".into());
    let native = NativeRoutesConfig::from_values(Some("1"), &env, None).unwrap();
    let route = native
        .extensions
        .route_for("/api/codevalanche-desktop/plugins")
        .unwrap();
    for method in [http::Method::POST, http::Method::DELETE] {
        assert_eq!(
            route.handler.max_body(&method, "desktop.settings_write"),
            1024 * 1024
        );
    }
    assert_eq!(
        route
            .handler
            .max_body(&http::Method::GET, "desktop.settings_read"),
        0
    );
    assert!(
        !root.path().join("Local State").exists(),
        "registration must not mint custody material"
    );
}

#[test]
#[cfg(windows)]
fn native_reload_updates_the_registered_owner_without_a_node_socket() {
    use codevalanche_ai_connections::{
        native_custody::{secrets_store, NativeCustody},
        SecretCustody,
    };
    let root = tempfile::tempdir().unwrap();
    let mut env = environment(root.path());
    env.insert(
        "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(),
        "fn2-test-launch".into(),
    );
    env.insert(ai_connections::FLAG.into(), "1".into());
    env.insert("OPENAI_API_KEY".into(), "native-boot-synthetic".into());
    assert!(ai_connections::native_reloader(root.path(), "fn2-test-launch").is_none());
    let values = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let runtime = ai_connections::prepare(&values).unwrap();
    let second = ai_connections::prepare(&values).unwrap();
    assert!(Arc::ptr_eq(&runtime, &second));
    assert_eq!(
        runtime.snapshot().context.env("OPENAI_API_KEY"),
        Some("native-boot-synthetic")
    );
    let custody = NativeCustody::open(root.path(), true).unwrap();
    let entry = secrets_store::StoredSecret::new(
        "openai".into(),
        custody.encrypt("fn2-synthetic-provider-value").unwrap(),
        None,
    );
    secrets_store::write_store(root.path(), &[entry]).unwrap();
    let reload = ai_connections::native_reloader(root.path(), "fn2-test-launch").unwrap();
    assert!(ai_connections::native_reloader(root.path(), "wrong-launch").is_none());
    assert!(reload("set", "openai"));
    assert_eq!(
        runtime.snapshot().context.env("OPENAI_API_KEY"),
        Some("fn2-synthetic-provider-value")
    );
    assert!(reload("delete", "openai"));
    assert_eq!(runtime.snapshot().context.env("OPENAI_API_KEY"), None);
    let legacy_calls = Arc::new(AtomicUsize::new(0));
    let observed = legacy_calls.clone();
    let composed = ai_connections::compose_reloader(
        root.path(),
        "fn2-test-launch",
        Arc::new(move |_, _| {
            observed.fetch_add(1, Ordering::SeqCst);
            false
        }),
        // The mode the shell picks while connections still have a Node owner.
        ai_connections::ReloadMode::NativeAndLegacy,
    );
    assert!(
        !composed("set", "openai"),
        "failed legacy reload must keep restart_required"
    );
    assert_eq!(
        legacy_calls.load(Ordering::SeqCst),
        1,
        "preserve exactly the existing legacy reload"
    );
    assert_eq!(
        runtime.snapshot().context.env("OPENAI_API_KEY"),
        Some("fn2-synthetic-provider-value")
    );
}

#[test]
#[cfg(windows)]
fn native_provider_key_lookup_matches_the_windows_node_environment() {
    let node = std::env::var_os("CODEVALANCHE_TEST_NODE").unwrap();
    for spelling in ["OPENAI_API_KEY", "openai_api_key", "OpenAI_API_Key"] {
        let root = tempfile::tempdir().unwrap();
        let mut env = environment(root.path());
        env.insert(spelling.into(), "fn2-cased-synthetic".into());
        for key in ["SystemRoot", "WINDIR"] {
            if let Some(value) = std::env::var_os(key) {
                env.insert(key.into(), value.to_string_lossy().into_owned());
            }
        }
        let output = std::process::Command::new(&node)
            .args(["-e", "process.stdout.write(process.env.OPENAI_API_KEY??'')"])
            .env_clear()
            .envs(&env)
            .output()
            .unwrap();
        assert!(output.status.success());
        let expected = String::from_utf8(output.stdout).unwrap();
        let values = env
            .iter()
            .map(|(key, value)| (key.as_str(), value.as_str()))
            .collect();
        let owner = ai_connections::prepare(&values).unwrap();
        assert_eq!(
            owner.snapshot().context.env("OPENAI_API_KEY"),
            Some(expected.as_str()),
            "{spelling}"
        );
        assert!(ai_connections::native_reloader(root.path(), "").unwrap()(
            "delete", "openai"
        ));
        assert!(
            !owner
                .snapshot()
                .context
                .env
                .keys()
                .any(|key| key.eq_ignore_ascii_case("OPENAI_API_KEY")),
            "a case alias must not retain a cleared key"
        );
    }
}

#[test]
fn every_fn2_method_bypasses_the_upstream() {
    let root = tempfile::tempdir().unwrap();
    let mut env = environment(root.path());
    env.insert(ai_connections::FLAG.into(), "1".into());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let upstream = format!("http://{}", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    std::thread::spawn(move || {
        for mut socket in listener.incoming().flatten() {
            seen.fetch_add(1, Ordering::SeqCst);
            let mut input = [0; 16384];
            let _ = socket.read(&mut input);
            let _ = socket.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnode",
            );
        }
    });
    let native = NativeRoutesConfig::from_values(Some("1"), &env, None).unwrap();
    let ingress = HttpIngress::from_values(Some("1"), &env)
        .unwrap()
        .with_native_routes(Some(native));
    let jar = SessionCookieJar::new(SessionAuthority::local_owner(
        "fn2-isolated-ingress-session-secret",
    ));
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(&upstream, "a".repeat(64)).with_http_ingress(Some(ingress.clone())),
        Arc::new(jar),
    )
    .unwrap();
    let call = |method: &str, path: &str, body: &[u8]| {
        let authority = proxy.origin().strip_prefix("http://").unwrap();
        let mut socket = TcpStream::connect(authority).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(60)))
            .unwrap();
        write!(socket, "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nx-codevalanche-desktop-launch-token: {}\r\nSec-Fetch-Site: same-origin\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", host_capability(proxy.origin()).unwrap(), "a".repeat(64), body.len()).unwrap();
        socket.write_all(body).unwrap();
        let mut answer = String::new();
        if let Err(error) = socket.read_to_string(&mut answer) {
            panic!("{method} {path}: no complete answer ({error}): {answer}");
        }
        answer
    };
    let mut calls = 0;
    struct NativeActivity;
    impl codevalanche_ai_connections::qualification::CliActivity for NativeActivity {
        fn in_use(
            &self,
            _: &codevalanche_ai_connections::Context,
            _: &str,
        ) -> Result<bool, String> {
            Ok(false)
        }
    }
    let activity: Arc<dyn codevalanche_ai_connections::qualification::CliActivity> =
        Arc::new(NativeActivity);
    assert!(ai_connections::attach_cli_activity(
        root.path(),
        "",
        &activity
    ));
    let idle = call(
        "GET",
        "/api/codevalanche-desktop/providers/qualification/updates/active?cliId=codex",
        b"",
    );
    assert!(
        idle.starts_with("HTTP/1.1 200") && idle.contains("\"inUse\":false"),
        "the live native activity owner must be consulted: {idle}"
    );
    calls += 1;
    drop(activity);
    let unknown = call(
        "GET",
        "/api/codevalanche-desktop/providers/qualification/updates/active?cliId=codex",
        b"",
    );
    assert!(
        !unknown.starts_with("HTTP/1.1 200"),
        "a retired native owner cannot keep reporting idle"
    );
    calls += 1;
    // A broken "Local State" is a custody failure only where custody lives
    // in it (Windows DPAPI). Linux custody is the Secret Service instead.
    if cfg!(windows) {
        std::fs::write(root.path().join("Local State"), b"broken-custody").unwrap();
        let refused = call("POST", "/api/codevalanche-desktop/plugins", br#"{"action":"add_mcp","name":"Private","transport":{"type":"http","url":"https://example.test/mcp?key=FN2_SYNTHETIC_SECRET","headers":{"Authorization":"Bearer FN2_SYNTHETIC_SECRET"}}}"#);
        assert!(
            !refused.starts_with("HTTP/1.1 200"),
            "custody failure must refuse, never store plaintext: {refused}"
        );
        for file in [
            "plugins-registry.json",
            "harness-private/plugin-secrets.json",
        ] {
            assert!(!std::fs::read_to_string(root.path().join(file))
                .unwrap_or_default()
                .contains("FN2_SYNTHETIC_SECRET"));
        }
        std::fs::remove_file(root.path().join("Local State")).unwrap();
        calls += 1;
    }
    let metadata = root.path().join("workspaces/local-dev/cws_123/.creator");
    std::fs::create_dir_all(&metadata).unwrap();
    std::fs::write(metadata.join("workspace.json"), serde_json::to_vec(&serde_json::json!({
        "id":"cws_123", "tenantId":"local-dev", "ownerId":"local-user", "name":"Fixture", "slug":"fixture",
        "templateId":"general_code_project", "fidelityMode":"close", "createdAt":"2026-10-01T00:00:00.000Z",
        "updatedAt":"2026-10-01T00:00:00.000Z", "rootDir":metadata.parent().unwrap(), "gitInitialized":false
    })).unwrap()).unwrap();
    std::fs::write(metadata.join("conversations.json"), br#"{"workspaceId":"cws_123","conversations":[{"id":"thread-1","workspaceId":"cws_123","title":"Fixture","createdAt":"2026-10-01T00:00:00.000Z","updatedAt":"2026-10-01T00:00:00.000Z"}]}"#).unwrap();
    for path in [
        "/api/codevalanche-desktop/supabase?workspaceId=cws_123",
        "/api/codevalanche-desktop/connected-services?workspaceId=cws_123&conversationId=thread-1",
    ] {
        let answer = call("GET", path, b"");
        assert!(
            answer.starts_with("HTTP/1.1 200"),
            "valid admitted workspace must resolve in process: {answer}"
        );
        assert!(answer.contains("\"ok\":true"));
        calls += 1;
    }
    let refused = call(
        "GET",
        "/api/codevalanche-desktop/supabase?workspaceId=cws_foreign",
        b"",
    );
    assert!(
        refused.starts_with("HTTP/1.1 400") && refused.contains("supabase_request_failed"),
        "unknown workspace must keep the Supabase refusal: {refused}"
    );
    calls += 1;
    for route in codevalanche_ai_connections::routes::ROUTES {
        for prefix in ["/api/codevalanche-desktop/"] {
            let path = route.path.replace("/api/codevalanche-desktop/", prefix);
            for method in route
                .methods
                .iter()
                .copied()
                .chain(route.methods.contains(&"GET").then_some("HEAD"))
            {
                let answer = call(
                    method,
                    &path,
                    if matches!(method, "GET" | "HEAD") {
                        b""
                    } else {
                        b"{}"
                    },
                );
                assert!(answer.starts_with("HTTP/1.1 "), "{method} {path}: {answer}");
                assert!(!answer.ends_with("\r\n\r\nnode"), "relayed {method} {path}");
                assert!(
                    !answer.contains("request was rejected by the desktop request gate"),
                    "gate refused {method} {path}: {answer}"
                );
                calls += 1;
            }
        }
    }
    assert_eq!(count.load(Ordering::SeqCst), 0);
    assert_eq!(
        ingress
            .native_routes()
            .unwrap()
            .answers
            .snapshot()
            .get("ai_connections"),
        Some(&calls)
    );
    // Since 4573255777 no path outside FN-2 is relayed either: the upstream
    // the proxy was given never receives a request.
    let other = call("GET", "/api/codevalanche-desktop/not-a-route", b"");
    assert!(other.starts_with("HTTP/1.1 404") && other.contains("native_route_not_found"), "{other}");
    assert_eq!(count.load(Ordering::SeqCst), 0);
}
