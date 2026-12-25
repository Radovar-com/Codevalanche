use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

#[derive(Default)]
struct Fixture {
    selected: AtomicUsize,
    protocol: AtomicUsize,
    unrelated: AtomicUsize,
    rows: usize,
    slow: bool,
    hold_unrelated: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}
impl fn2::HttpTransport for Fixture {
    fn execute(&self, request: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
        if request.method != "GET" || !request.url.ends_with("/v1/models") {
            return Err(fn2::TransportError::Upstream);
        }
        if request.url.starts_with("http://127.0.0.1:19080/") {
            // The protocol check has its own generation read, without an Accept header.
            if request.headers.contains_key("accept") {
                self.selected.fetch_add(1, Ordering::SeqCst);
            } else {
                self.protocol.fetch_add(1, Ordering::SeqCst);
            }
        } else {
            self.unrelated.fetch_add(1, Ordering::SeqCst);
            let hold = self.hold_unrelated.lock().unwrap().take();
            if let Some((entered, release)) = hold {
                entered.send(()).unwrap();
                let _ = release.recv_timeout(Duration::from_secs(8));
            } else if self.slow {
                std::thread::sleep(Duration::from_millis(330));
            }
            return Err(fn2::TransportError::Upstream);
        }
        let data = (0..self.rows)
            .map(|i| json!({"id":format!("fixture-{i}")}))
            .collect::<Vec<_>>();
        Ok(fn2::HttpResponse {
            status: 200,
            headers: Default::default(),
            body: serde_json::to_vec(&json!({"data":data})).unwrap(),
        })
    }
}
impl fn2::SecretCustody for Fixture {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unused".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unused".into())
    }
}
impl ModelInvocationAuthority for Fixture {
    fn reserve(
        &self,
        _: &AgentContext,
        _: &AcquireModel,
        _: &ModelFacts,
    ) -> AgentResult<InvocationAdmission> {
        panic!("metadata must never reserve")
    }
}
impl ThirdPartyMaterialPort for Fixture {
    fn acquire(
        &self,
        _: &fn2::Context,
        _: &AcquireModel,
        _: &ModelFacts,
    ) -> AgentResult<Box<dyn QualifiedProgram>> {
        panic!("no launch")
    }
}
fn fixture(rows: usize, slow: bool) -> (tempfile::TempDir, Fn2AiPort, Arc<Fixture>, ModelChoice) {
    fixture_for(rows, slow, "openai-compatible-local", "lmstudio")
}
fn fixture_for(
    rows: usize,
    slow: bool,
    driver: &str,
    other: &str,
) -> (tempfile::TempDir, Fn2AiPort, Arc<Fixture>, ModelChoice) {
    use sha2::{Digest, Sha256};
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let settings = path.join("settings.json");
    let config = json!({
        "schemaVersion":"1.0.0", "defaultModelId":null, "defaultProviderId":null,
        "providers":[
            {"providerId":other,"enabled":slow},
            {"providerId":"creator-local","enabled":false},
            {"providerId":driver,"enabled":true,"baseUrlOverride":"http://127.0.0.1:19080/v1"}
        ]
    });
    std::fs::write(&settings, serde_json::to_vec(&config).unwrap()).unwrap();
    let mut env = std::collections::BTreeMap::new();
    for key in ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
        env.insert(key.into(), path.display().to_string());
    }
    env.insert("PATH".into(), String::new());
    env.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        settings.display().to_string(),
    );
    let transport = Arc::new(Fixture {
        rows,
        slow,
        ..Default::default()
    });
    let context = fn2::Context::new(
        path.into(),
        env,
        1_800_000_000_000,
        transport.clone(),
        transport.clone(),
    )
    .unwrap();
    let port = Fn2AiPort::new(
        Arc::new(AiConnections::new(&context)),
        context,
        transport.clone(),
        transport.clone(),
    )
    .unwrap();
    let choice = ModelChoice {
        connection_id: format!(
            "{:x}",
            Sha256::digest(format!("creator-provider-connection/v1 {driver} unnamed "))
        )[..32]
            .to_owned(),
        driver_id: driver.into(),
        model_id: format!("fixture-{}", rows - 1),
        harness_id: "claude-code".into(),
    };
    (root, port, transport, choice)
}
#[test]
fn acquisition_reads_exact_external_choice_cold_warm_and_while_another_endpoint_is_slow() {
    for (rows, slow) in [(1, false), (64, false), (1, true)] {
        for _ in 0..5 {
            let (_dir, port, transport, choice) = fixture(rows, slow);
            let snapshot = port.owner.snapshot(&port.now()).unwrap();
            let read = || {
                let start = Instant::now();
                let (facts, _) = managed::acquire_facts(&port, &snapshot, &choice).unwrap();
                let elapsed = start.elapsed().as_micros();
                assert_eq!(facts.model["modelChoice"]["modelId"], choice.model_id);
                assert_eq!(facts.connection["connectionId"], choice.connection_id);
                (elapsed, facts)
            };
            let (cold, first) = read();
            let (warm, next) = read();
            assert_eq!(first.model, next.model);
            assert_eq!(first.connection, next.connection);
            assert_eq!(first.credential_generation, next.credential_generation);
            let selected = transport.selected.load(Ordering::SeqCst);
            let protocol = transport.protocol.load(Ordering::SeqCst);
            let other = transport.unrelated.load(Ordering::SeqCst);
            eprintln!("acquire_us rows={rows} slow={slow} cold={cold} warm={warm} selected={selected} other={other} protocol={protocol}");
            assert_eq!(selected, 1);
            assert_eq!(other, 0, "selection should not start a second local endpoint");
            assert_eq!(protocol, 1, "both admissions use one verified catalog");
            let wire = port.models_feed(&[("readOnly", "1")]).unwrap();
            let expected = wire["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["modelChoice"]["modelId"] == choice.model_id)
                .unwrap();
            assert_eq!(&first.model, expected);
            if slow {
                std::thread::sleep(Duration::from_millis(350));
                assert_eq!(transport.unrelated.load(Ordering::SeqCst), 1);
            }
        }
    }
}

#[test]
fn disabling_the_selected_provider_invalidates_a_warm_offer() {
    let (dir, port, transport, choice) = fixture(1, false);
    let snapshot = port.owner.snapshot(&port.now()).unwrap();
    managed::acquire_facts(&port, &snapshot, &choice).unwrap();
    let path = dir.path().join("settings.json");
    let mut config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    config["providers"][2]["enabled"] = json!(false);
    config["providers"][2]["activation"] = json!("disabled");
    std::fs::write(path, serde_json::to_vec(&config).unwrap()).unwrap();
    let refused = managed::acquire_facts(&port, &snapshot, &choice).err().unwrap();
    assert_eq!(refused.code, "provider_disabled");
    assert_eq!(transport.selected.load(Ordering::SeqCst), 1);
}

#[test]
fn local_claude_selection_does_not_queue_behind_the_global_model_refresh() {
    check_independent_selection("openai-compatible-local", "lmstudio");
    check_independent_selection("lmstudio", "openai-compatible-local");
}

fn check_independent_selection(driver: &str, other: &str) {
    let (_dir, port, transport, choice) = fixture_for(1, true, driver, other);
    let (entered, waiting) = mpsc::channel();
    let (release, latch) = mpsc::channel();
    *transport.hold_unrelated.lock().unwrap() = Some((entered, latch));
    // Hold only the unrelated endpoint. The same models route still owns the
    // profile-wide refresh that runs after a runtime pack is activated.
    let refresh = port.clone();
    let screen = std::thread::spawn(move || refresh.models_feed(&[("fresh", "1")]));
    waiting.recv_timeout(Duration::from_secs(5)).unwrap();
    let (accepted, ready) = mpsc::channel();
    let expected = choice.connection_id.clone();
    let read = std::thread::spawn(move || {
        let snapshot = port.owner.snapshot(&port.now()).unwrap();
        let started = Instant::now();
        let (facts, _) = managed::acquire_facts(&port, &snapshot, &choice).unwrap();
        let elapsed = started.elapsed();
        let _ = accepted.send(());
        (facts, elapsed)
    });
    let independent = ready.recv_timeout(Duration::from_secs(1)).is_ok();
    release.send(()).unwrap();
    let (facts, elapsed) = read.join().unwrap();
    let full = screen.join().unwrap().unwrap();
    eprintln!("selection during held global refresh: {elapsed:?}");
    assert_eq!(facts.model["modelChoice"]["modelId"], "fixture-0");
    assert_eq!(facts.connection["connectionId"], expected);
    // No executable was installed in this fixture. A partial selection may
    // neither fabricate CLI readiness nor become the public models response.
    assert!(facts.model["harnessAvailability"].as_array().unwrap().iter()
        .any(|h| h["harnessId"] == "claude-code" && h["executable"] == false));
    assert!(full["connections"].as_array().unwrap().iter().any(|c| c["driverId"] == other));
    assert_eq!(transport.selected.load(Ordering::SeqCst), 1);
    assert_eq!(transport.unrelated.load(Ordering::SeqCst), 1);
    assert!(independent, "local Claude metadata waited for an unrelated catalog read");
}

/// The provider of every saved key lists one model this build never heard of.
struct Released;
impl fn2::HttpTransport for Released {
    fn execute(&self, request: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
        let body = if request.url.contains("api.anthropic.com") { r#"{"data":[{"id":"claude-opus-9"}]}"# } else { r#"{"data":[{"id":"gpt-9-sol"}]}"# };
        Ok(fn2::HttpResponse { status: 200, headers: Default::default(), body: body.into() })
    }
}
#[test]
fn a_model_the_saved_key_lists_starts_a_run_without_an_app_release() {
    const INCARNATION: &str = "9d1f4c52-7d3e-4c1a-9a55-0c2b6a1f7e10";
    let recorded: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-verification-node.json"))).unwrap();
    let case = recorded["cases"].as_array().unwrap().iter().find(|case| case["id"] == "anthropic-paging").unwrap();
    let authority = Arc::new(fn2::connections_runtime::RuntimeAuthority::with_incarnation(INCARNATION));
    for step in case["steps"].as_array().unwrap().iter().take_while(|step| step["op"] == "apply") {
        assert_eq!(authority.publish_bytes(step["body"].to_string().replace("$INC", INCARNATION).as_bytes()).status, 200);
    }
    let root = tempfile::tempdir().unwrap();
    let home = app_folder(root.path());
    let mut env = std::collections::BTreeMap::from([("PATH".to_owned(), String::new()), ("CODEVALANCHE_DESKTOP_CURRENT_VERSION".to_owned(), "1.1.89".to_owned())]);
    for name in ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
        env.insert(name.into(), home.display().to_string());
    }
    let context = fn2::Context::new(home, env, 1_800_000_000_000, Arc::new(Released), Arc::new(Fixture::default())).unwrap();
    let owner = AiConnections::new(&context).with_runtime_authority(authority);

    let row = |id: &str, harness: &str, executable: bool| {
        let (driver, model) = id.split_once(':').unwrap();
        json!({"id":id,"label":id,"provider":driver,"providerStatus":"ready","reasoningEfforts":["high"],
            "harnessAvailability":[{"harnessId":harness,"executable":executable}],
            "modelChoice":{"connectionId":"legacy","driverId":driver,"modelId":model,"harnessId":harness}})
    };
    let catalog = |rows: Vec<Value>| Arc::new(fn2::json_compat::from_host(&json!({"models":rows,"connections":[{"connectionId":"legacy","driverId":"anthropic"}]})));
    let pick = |driver: &str, model: &str, harness: &str| ModelChoice {
        connection_id: "legacy".into(), driver_id: driver.into(), model_id: model.into(), harness_id: harness.into(),
    };
    let start = |metadata: &Arc<CatalogValue>, choice: &ModelChoice| {
        managed::offered(&context, &owner.admit_listed_model(metadata.clone(), &choice.driver_id, &choice.model_id), choice)
    };
    let known = catalog(vec![row("anthropic:claude-opus-5-5", "claude-code", true)]);
    let released = pick("anthropic", "claude-opus-9", "claude-code");
    // Nothing read the key's list yet: the model is not offered.
    assert_eq!(start(&known, &released).unwrap_err().code, "model_choice_not_offered");

    let request = fn2::Request::new("GET", fn2::models::MODELS_PATH, fn2::json_compat::from_host(&Value::Null));
    let asked = Instant::now();
    let model = loop {
        assert_eq!(owner.handle(&context, &request).unwrap().status, 200);
        match start(&known, &released) {
            Ok((model, _)) => break model,
            Err(error) => assert!(asked.elapsed() < Duration::from_secs(20), "{}", error.code),
        }
        std::thread::yield_now();
    };
    assert_eq!(model["modelChoice"], json!({"connectionId":"legacy","driverId":"anthropic","modelId":"claude-opus-9","harnessId":"claude-code"}));
    assert!(model["reasoningEfforts"].is_null(), "another model's levels are not this one's");
    // What the provider does not list, another harness and a harness that cannot run here stay refused.
    for (metadata, choice) in [
        (&known, pick("anthropic", "claude-opus-10", "claude-code")),
        (&known, pick("anthropic", "claude-opus-9", "codex")),
        (&known, pick("deepseek", "claude-opus-9", "claude-code")),
        (&catalog(vec![row("anthropic:claude-opus-5-5", "claude-code", false)]), released.clone()),
    ] {
        assert!(start(metadata, &choice).is_err(), "{}:{}", choice.driver_id, choice.model_id);
    }
    // A known model costs no copy of the catalog.
    assert!(Arc::ptr_eq(&known, &owner.admit_listed_model(known.clone(), "anthropic", "claude-opus-5-5")));
}

/// A new computer: the CLI's default login does not exist (`models` is empty) and
/// Claude was connected inside the app, in the app's own profile.
#[test]
fn a_model_picked_on_an_account_connected_in_the_app_runs_without_a_default_cli_login() {
    const ID: &str = "cvconn_00000002-0000-4000-8000-000000000002";
    let root = tempfile::tempdir().unwrap();
    let home = app_folder(root.path());
    let profile = home.join("claude-account-profiles/acct_00000002");
    std::fs::create_dir_all(&profile).unwrap();
    let write = |name: &str, value: Value| std::fs::write(profile.join(name), value.to_string()).unwrap();
    write("codevalanche-connection.json", json!({"schemaVersion":1,"harnessId":"claude-code","profileId":"acct_00000002","configuredConnectionId":ID}));
    write(".claude.json", json!({"oauthAccount":{"emailAddress":"person@example.invalid"}}));
    write(".credentials.json", json!({"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":4_000_000_000_000_i64,"scopes":["user:inference"]}}));
    let settings = |enabled: bool| {
        let path = home.join("settings.json");
        std::fs::write(&path, json!({"schemaVersion":"1.0.0","defaultModelId":null,"defaultProviderId":null,"providers":[{"providerId":"anthropic-cli","enabled":enabled,"activation":if enabled {"enabled"} else {"disabled"}}]}).to_string()).unwrap();
        path.display().to_string()
    };
    let mut env = std::collections::BTreeMap::from([
        ("PATH".to_owned(), String::new()),
        ("CODEVALANCHE_DESKTOP_SETTINGS_PATH".to_owned(), settings(true)),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), home.display().to_string()),
    ]);
    for name in ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
        env.insert(name.into(), home.join("empty").display().to_string());
    }
    let context = fn2::Context::new(home.clone(), env, 1_800_000_000_000, Arc::new(Released), Arc::new(Fixture::default())).unwrap();
    let metadata = |executable: bool| fn2::json_compat::from_host(&json!({
        "models":[],
        "catalogModels":[{"id":"claude:claude-opus-5-6","label":"Opus 5.6","provider":"anthropic-cli","providerStatus":"degraded","isStaticPlaceholder":false,
            "harnessAvailability":[{"harnessId":"claude-code","executable":executable}]}],
        "connections":[{"connectionId":"default","driverId":"anthropic-cli","accountRef":null,"status":{"kind":"needs-auth"}}]
    }));
    let pick = |connection: &str, model: &str| ModelChoice {
        connection_id: connection.into(), driver_id: "anthropic-cli".into(), model_id: model.into(), harness_id: "claude-code".into(),
    };
    let offered = |executable: bool, choice: &ModelChoice| managed::offered(&context, &metadata(executable), choice);

    let (model, connection) = offered(true, &pick(ID, "claude-opus-5-6")).map_err(|error| error.code).unwrap();
    assert_eq!(model["modelChoice"], json!({"connectionId":ID,"driverId":"anthropic-cli","modelId":"claude-opus-5-6","harnessId":"claude-code"}));
    assert_eq!(connection["connectionId"], ID);
    // The permission list of the same account finds it too.
    assert!(managed::saved_profile(&context, "anthropic-cli", ID).is_some());
    assert!(managed::saved_profile(&context, "codex", ID).is_none());
    // A model the catalog does not have, another account and a CLI that cannot run stay refused.
    assert!(offered(true, &pick(ID, "claude-opus-9")).is_err());
    assert!(offered(true, &pick("cvconn_00000009-0000-4000-8000-000000000009", "claude-opus-5-6")).is_err());
    assert!(offered(false, &pick(ID, "claude-opus-5-6")).is_err());
    settings(false);
    assert!(offered(true, &pick(ID, "claude-opus-5-6")).is_err(), "Claude is switched off in Settings");
    settings(true);
    std::fs::remove_file(profile.join(".credentials.json")).unwrap();
    assert!(offered(true, &pick(ID, "claude-opus-5-6")).is_err(), "the account is signed out");
}
