use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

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
