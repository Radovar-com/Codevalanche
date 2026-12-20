use codevalanche_desktop_shell::proxy::{
    cookies::{SessionAuthority, SessionCookieJar},
    http_ingress::{
        domains, envelope, live_state, revocation, routes, session, storage_paths, HttpIngress,
        NativeRoutesConfig,
    },
    AuthenticatedProxy, ProxyConfig,
};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime},
};

fn environment() -> HashMap<String, String> {
    HashMap::from([
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("NODE_ENV".into(), "production".into()),
    ])
}
fn ingress(native: Option<&str>) -> Arc<HttpIngress> {
    let environment = environment();
    HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(NativeRoutesConfig::from_values(native, &environment, None))
}
fn proxy(upstream: &str, ingress: Arc<HttpIngress>) -> AuthenticatedProxy {
    AuthenticatedProxy::start(
        ProxyConfig::new(upstream, "a".repeat(64)).with_http_ingress(Some(ingress)),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "isolated-fixture-session-secret-32-characters",
        ))),
    )
    .unwrap()
}
fn call(proxy: &AuthenticatedProxy, path: &str, headers: &str) -> String {
    let capability = codevalanche_desktop_shell::host_capability(proxy.origin()).unwrap();
    let mut stream = TcpStream::connect(proxy.origin().trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {capability}\r\n{headers}Connection: close\r\n\r\n", proxy.origin().trim_start_matches("http://")).unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    answer
}
fn upstream(requests: usize) -> (String, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let records = seen.clone();
    let worker = thread::spawn(move || {
        for _ in 0..requests {
            let (mut stream, _) = listener.accept().unwrap();
            let mut bytes = Vec::new();
            let mut byte = [0; 1];
            while !bytes.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                bytes.push(byte[0]);
            }
            records
                .lock()
                .unwrap()
                .push(String::from_utf8(bytes).unwrap());
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnode")
                .unwrap();
        }
    });
    (origin, seen, worker)
}

#[test]
fn only_literal_one_enables_native_routes() {
    let environment = environment();
    for value in [
        None,
        Some(""),
        Some("0"),
        Some("true"),
        Some(" 1"),
        Some("1 "),
    ] {
        assert!(NativeRoutesConfig::from_values(value, &environment, None).is_none());
        assert!(ingress(value).native_routes().is_none());
    }
    assert!(ingress(Some("1")).native_routes().is_some());
}

#[test]
fn node_is_told_the_mirror_is_shared_exactly_when_the_native_routes_are_built() {
    use codevalanche_desktop_shell::proxy::http_ingress::{
        declare_mirror_reader, MIRROR_READER_ENV,
    };
    use std::collections::BTreeMap;
    let cookie: BTreeMap<String, String> = environment().into_iter().collect();
    let mut other_adapter = cookie.clone();
    other_adapter.insert("CODEVALANCHE_IDENTITY_ADAPTER".into(), "supabase".into());
    let mut outcomes = (0, 0);
    for base in [cookie, other_adapter] {
        for flag in [None, Some("0"), Some("true"), Some("1")] {
            for native in [None, Some("0"), Some(" 1"), Some("1")] {
                let mut env = base.clone();
                // An inherited value, in any spelling, never reaches Node.
                env.insert(MIRROR_READER_ENV.into(), "1".into());
                env.insert(MIRROR_READER_ENV.to_ascii_lowercase(), "1".into());
                declare_mirror_reader(&mut env, flag, native);
                let built = HttpIngress::from_values(flag, &env)
                    .map(|ingress| {
                        ingress
                            .with_native_routes(NativeRoutesConfig::from_values(native, &env, None))
                    })
                    .is_some_and(|ingress| ingress.native_routes().is_some());
                let declared: Vec<(&str, &str)> = env
                    .iter()
                    .filter(|(key, _)| key.eq_ignore_ascii_case(MIRROR_READER_ENV))
                    .map(|(key, value)| (key.as_str(), value.as_str()))
                    .collect();
                if built {
                    assert_eq!(declared, [(MIRROR_READER_ENV, "1")], "{flag:?} {native:?}");
                    outcomes.0 += 1;
                } else {
                    assert_eq!(declared, [], "{flag:?} {native:?}");
                    outcomes.1 += 1;
                }
            }
        }
    }
    assert_eq!(outcomes, (1, 31));
}

#[test]
fn native_routes_on_relays_every_admitted_request_through_the_native_path() {
    let paths = [
        "/api/codevalanche-desktop/visual-frame",
        "/api/codevalanche-desktop/third-party-notices",
        "/api/codevalanche/studio-ui-state",
        "/api/codevalanche-desktop/feature-flags",
        "/api/health",
        "/api/codevalanche/profile",
    ];
    let (origin, seen, worker) = upstream(paths.len());
    let ingress = ingress(Some("1"));
    let native = proxy(&origin, ingress.clone());
    for path in paths {
        let answer = call(&native, path, "Sec-Fetch-Site: same-origin\r\n");
        assert!(answer.starts_with("HTTP/1.1 200 OK"), "{path}: {answer}");
        assert!(answer.ends_with("node"), "{answer}");
    }
    drop(native);
    worker.join().unwrap();
    // Every request went through the native dispatcher and was relayed, once:
    // this environment is not the canonical desktop profile.
    let relays = &ingress.native_routes().unwrap().relays;
    assert_eq!(
        relays.snapshot(),
        [("profile_non_canonical", paths.len() as u64)].into()
    );
    let records = seen.lock().unwrap();
    assert_eq!(records.len(), paths.len());
    for (request, path) in records.iter().zip(paths) {
        assert!(
            request.starts_with(&format!("GET {path} HTTP/1.1")),
            "{request}"
        );
        assert!(request.contains("codevalanche_session="), "{request}");
        assert_eq!(
            request.contains("x-codevalanche-desktop-launch-token: "),
            path.starts_with("/api/codevalanche"),
            "{request}"
        );
    }
}

#[test]
fn gate_refusal_precedes_native_routes_and_stays_credentialed() {
    // A closed port proves that no upstream request explains the answer. The
    // legacy alias is outside the shell's protected prefixes, so only the
    // refusal's credentialed flag makes its JSON answer non-storable.
    let ingress = ingress(Some("1"));
    let native = proxy("http://127.0.0.1:1", ingress.clone());
    for (path, fetch_site, reason) in [
        (
            "/api/codevalanche/profile",
            "cross-site",
            "sec-fetch-site rejected by",
        ),
        (
            "/api/creator-desktop/feature-flags",
            "cross-site",
            "sec-fetch-site rejected by",
        ),
        (
            "/api/creator-desktop/feature-flags",
            "same-origin",
            "launch-token missing from",
        ),
    ] {
        let answer = call(
            &native,
            path,
            &format!("Sec-Fetch-Site: {fetch_site}\r\nx-request-id: fixed-131\r\n"),
        );
        assert!(
            answer.starts_with("HTTP/1.1 403 Forbidden"),
            "{path}: {answer}"
        );
        assert!(
            answer.contains(&format!("{reason} desktop request gate")),
            "{path} {fetch_site}: {answer}"
        );
        assert!(answer
            .to_lowercase()
            .contains("x-request-id: fixed-131\r\n"));
        assert!(
            answer
                .to_lowercase()
                .contains("cache-control: no-store\r\n"),
            "{answer}"
        );
    }
    assert!(ingress
        .native_routes()
        .unwrap()
        .relays
        .snapshot()
        .is_empty());
}

#[test]
fn interface_stubs_relay_until_implemented() {
    use http::{HeaderMap, Method, Uri};
    let environment = HashMap::new();
    let config = session::SessionConfig::from_values(&environment);
    assert!(!config.profile_ok);
    assert_eq!(
        session::admit(&config, "payload.signature", 0),
        session::Admission::Relay("profile_non_canonical")
    );
    assert!(revocation::check(None, "local-user", "jti", 0, 0).is_err());
    let uri: Uri = "/api/codevalanche-desktop/visual-frame".parse().unwrap();
    assert_eq!(
        routes::match_route(&Method::GET, &uri, &HeaderMap::new()),
        Some(routes::RouteMatch {
            route: routes::NativeRoute::VisualFrame,
            legacy_prefix: None,
        })
    );
    assert!(storage_paths::tenant_storage_root(None, Path::new("/"), "local-dev").is_err());
    let register = live_state::LiveStateRegister::default();
    let (status, body) = register.apply(
        &serde_json::json!({"kind":"liveStateFence"}),
        Instant::now(),
    );
    assert_ne!(status, 200);
    assert_eq!(body["ok"], false);
    for key in live_state::LiveKey::ALL {
        assert!(register.read(key, Instant::now()).is_none());
    }
    let matched = routes::RouteMatch {
        route: routes::NativeRoute::VisualFrame,
        legacy_prefix: None,
    };
    let domains = domains::DomainConfig::from_values(&environment, None);
    assert!(domains.routes.is_empty());
    assert!(domains::serve(&matched, None, &domains, &register, SystemTime::now()).is_err());
    let answer = envelope::finish(
        &matched,
        &HeaderMap::new(),
        envelope::DomainResponse {
            status: 200,
            headers: vec![("Cache-Control", "no-store".into())],
            body: b"frame".to_vec(),
        },
        false,
    );
    assert_eq!(answer.status, 200);
    assert!(!answer.credentialed);
}

#[test]
fn live_state_wire_names_match_the_frozen_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../fixtures/astra131/live-state-messages.json"
    ))
    .unwrap();
    let keys = fixture["keys"].as_object().unwrap();
    assert_eq!(keys.len(), live_state::LiveKey::ALL.len());
    for key in live_state::LiveKey::ALL {
        assert!(keys.contains_key(key.name()), "{}", key.name());
    }
    for (kind, message) in fixture["messages"].as_object().unwrap() {
        let example = message["example"].as_object().unwrap();
        assert_eq!(example["kind"], kind.as_str());
        assert_eq!(example["protocolVersion"], fixture["protocolVersion"]);
        let fields: Vec<&str> = message["fields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|field| field.as_str().unwrap())
            .collect();
        assert_eq!(
            example.keys().map(String::as_str).collect::<Vec<_>>().len(),
            fields.len()
        );
        assert!(
            fields.iter().all(|field| example.contains_key(*field)),
            "{kind}"
        );
    }
}
