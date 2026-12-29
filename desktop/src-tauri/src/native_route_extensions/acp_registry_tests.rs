use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

struct FakeIo {
    cache: Option<String>,
    body: Option<String>,
    clock: Arc<AtomicU64>,
    written: Arc<Mutex<Option<String>>>,
}
impl RegistryIo for FakeIo {
    fn read_cache(&self) -> Option<String> {
        self.cache.clone()
    }
    fn write_cache(&self, text: &str) -> Result<(), ()> {
        *self.written.lock().unwrap() = Some(text.to_owned());
        Ok(())
    }
    fn fetch(&self) -> Result<Vec<u8>, ()> {
        self.body.clone().map(String::into_bytes).ok_or(())
    }
    fn now_ms(&self) -> f64 {
        self.clock.load(Ordering::SeqCst) as f64
    }
}

fn reader(cache: Option<String>, body: Option<String>, start: u64) -> (Reader, Arc<AtomicU64>, Arc<Mutex<Option<String>>>) {
    let clock = Arc::new(AtomicU64::new(start));
    let written = Arc::new(Mutex::new(None));
    let io = FakeIo { cache, body, clock: clock.clone(), written: written.clone() };
    (Reader::new(Box::new(io)), clock, written)
}

#[test]
fn numbers_print_as_javascript_prints_them() {
    for (value, text) in [(1.0, "1"), (-0.0, "0"), (1e21, "1e+21"), (1e-7, "1e-7"), (0.5, "0.5"), (123456789012.0, "123456789012"), (1.5e-6, "0.0000015"), (2.5e300, "2.5e+300"), (0.1 + 0.2, "0.30000000000000004")] {
        assert_eq!(js_number(value), text);
    }
}

#[test]
fn the_route_answers_nodes_shape_and_refuses_without_a_profile() {
    let profile = tempfile::tempdir().unwrap();
    let tools = || PackageTools { node: Some("/usr/bin/node".into()), npm_cli: Some("/usr/lib/node_modules/npm/bin/npm-cli.js".into()), uv: None };
    let route = AcpRegistryRoute::new(
        Some(profile.path().to_string_lossy().into_owned()),
        Box::new(|_| Some(Arc::new(reader(None, None, 0).0))),
        Box::new(tools),
    );
    let answer = route.handle(false);
    assert_eq!(answer.status, 200);
    assert!(answer.headers.contains(&("cache-control".into(), "no-store".into())));
    let expected = format!(
        r#"{{"ok":true,"registry":{{"state":"unavailable","entries":[],"source":"{REGISTRY_URL}","fetchedAt":null,"ageMs":null,"revision":null}},"runtime":{{"platform":"{}","arch":"{}","npx":true,"uvx":false}}}}"#,
        platform(),
        arch()
    );
    assert_eq!(String::from_utf8(answer.body).unwrap(), expected);
    // npm without the person's node cannot install anything.
    let no_node = AcpRegistryRoute::new(
        Some(profile.path().to_string_lossy().into_owned()),
        Box::new(|_| Some(Arc::new(reader(None, None, 0).0))),
        Box::new(|| PackageTools { node: None, npm_cli: Some("/x/npm-cli.js".into()), uv: Some("/x/uv".into()) }),
    );
    assert!(String::from_utf8(no_node.handle(false).body).unwrap().ends_with(r#""npx":false,"uvx":true}}"#));
    for profile in [None, Some("relative/profile".to_owned()), Some(profile.path().join("missing").to_string_lossy().into_owned())] {
        let route = AcpRegistryRoute::new(profile, Box::new(|_| Some(Arc::new(reader(None, None, 0).0))), Box::new(tools));
        let answer = route.handle(true);
        assert_eq!(answer.status, 503);
        assert_eq!(answer.body, br#"{"ok":false,"error":"acp_registry_unavailable"}"#);
    }
    assert!(route.matches(PATH) && route.matches("/api/creator-desktop/providers/acp/registry") && !route.matches("/api/codevalanche-desktop/providers/acp/connections"));
}

#[test]
fn package_managers_are_the_persons_own_on_path() {
    let temp = tempfile::tempdir().unwrap();
    let bin = temp.path().join("bin");
    let npm_bin = temp.path().join("lib/node_modules/npm/bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(&npm_bin).unwrap();
    std::fs::write(npm_bin.join("npm-cli.js"), b"// npm").unwrap();
    let env = HashMap::from([("PATH".to_owned(), format!("relative:{}", bin.display()))]);
    assert_eq!(package_tools(&env), PackageTools { node: None, npm_cli: None, uv: None });
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(npm_bin.join("npm-cli.js"), bin.join("npm")).unwrap();
        std::fs::write(bin.join("node"), b"node").unwrap();
        std::fs::write(bin.join("uv"), b"uv").unwrap();
        for program in [npm_bin.join("npm-cli.js"), bin.join("node"), bin.join("uv")] {
            std::fs::set_permissions(program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        }
        let tools = package_tools(&env);
        assert_eq!(tools.npm_cli, Some(npm_bin.join("npm-cli.js").canonicalize().unwrap()));
        assert_eq!(tools.node, Some(bin.join("node")));
        assert_eq!(tools.uv, Some(bin.join("uv")));
    }
    assert_eq!(executable_on_path("npm", Some(r#"C:\nodejs;"relative""#), None, true), None);
}

#[test]
fn cache_reads_refresh_and_restart_match_node_oracle() {
    let oracle: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/fn3-agent-runtime/acp-registry-node.json"
    ))
    .unwrap();
    let vectors = oracle["vectors"].as_array().unwrap();
    let vector = |name: &str| {
        vectors
            .iter()
            .find(|row| row["name"].as_str() == Some(name))
            .unwrap()
    };
    let snapshot = |reader: &Reader, refresh| {
        serde_json::from_str::<serde_json::Value>(&stringify(&reader.read(refresh), None)).unwrap()
    };

    let live = vector("passthrough");
    let (fresh, clock, written) = reader(None, Some(live["text"].as_str().unwrap().to_owned()), 1_000);
    assert_eq!(snapshot(&fresh, false), live["before"]);
    assert!(written.lock().unwrap().is_none());
    clock.store(2_000, Ordering::SeqCst);
    assert_eq!(snapshot(&fresh, true), live["refreshed"]);
    assert_eq!(written.lock().unwrap().as_deref(), live["written"].as_str());
    clock.store(2_500, Ordering::SeqCst);
    assert_eq!(snapshot(&fresh, false), live["after"]);

    let offline = vector("cache_then_failed_refresh");
    let (restarted, _, written) = reader(Some(offline["cache"].as_str().unwrap().to_owned()), None, 4_000);
    assert_eq!(snapshot(&restarted, false), offline["before"]);
    assert_eq!(snapshot(&restarted, true), offline["refreshed"]);
    assert!(written.lock().unwrap().is_none());

    let invalid = vector("wrong_source");
    let (invalid_cache, _, written) = reader(Some(invalid["cache"].as_str().unwrap().to_owned()), None, 10);
    assert_eq!(snapshot(&invalid_cache, false), invalid["before"]);
    assert!(written.lock().unwrap().is_none());
}
