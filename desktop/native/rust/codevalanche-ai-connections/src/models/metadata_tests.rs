use super::contracts::eventually;
use super::*;
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::collections::BTreeMap;
use std::time::Instant;

thread_local! {
    pub(super) static PEER_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
#[path = "peer_projection_tests.rs"]
mod peer_projection;
#[path = "coding_plan_catalog_tests.rs"]
mod coding_plan_catalog;
#[path = "zcode_list_tests.rs"]
mod zcode_list_tests;
#[path = "coding_plan_session_tests.rs"]
mod coding_plan_session;
#[path = "harness_proof_tests.rs"]
mod harness_proof;

struct Fixture;
impl HttpTransport for Fixture {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Ok(HttpResponse {
            status: 200,
            headers: BTreeMap::new(),
            body: serde_json::to_vec(&json!({"data": (0..64).map(|i| json!({"id":format!("model-{i}")})).collect::<Vec<_>>()})).unwrap(),
        })
    }
}
impl SecretCustody for Fixture {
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
fn fixture() -> (tempfile::TempDir, Context) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let settings = root.join("settings.json");
    std::fs::write(&settings, br#"{"schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":null,"providers":[{"providerId":"lmstudio","enabled":true},{"providerId":"openai-compatible-local","enabled":false}]}"#).unwrap();
    let env = BTreeMap::from([
        ("HOME".into(), root.display().to_string()),
        ("USERPROFILE".into(), root.display().to_string()),
        ("PATH".into(), String::new()),
        (
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            settings.display().to_string(),
        ),
    ]);
    let ctx = Context::new(
        root.to_owned(),
        env,
        1_800_000_000_000,
        Arc::new(Fixture),
        Arc::new(Fixture),
    )
    .unwrap();
    (dir, ctx)
}
fn compatible_settings(dir: &std::path::Path) {
    std::fs::write(
        dir.join("settings.json"),
        br#"{
        "schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":null,
        "providers":[{"providerId":"openai-compatible-local","enabled":true,
        "baseUrlOverride":"http://127.0.0.1:19080/v1"},{"providerId":"lmstudio","enabled":false}]
    }"#,
    )
    .unwrap();
}

#[test]
fn selected_metadata_measurements() {
    for round in 0..10 {
        let (dir, ctx) = fixture();
        let driver = if round % 2 == 0 {
            "lmstudio"
        } else {
            "openai-compatible-local"
        };
        if driver == "openai-compatible-local" {
            compatible_settings(dir.path());
        }
        let owner = crate::domain::AiConnections::new(&ctx);
        let snapshot = owner.snapshot(&ctx).unwrap();
        let ctx = &snapshot.context;
        let models = Request::new("GET", "/api/codevalanche-desktop/models", Value::Null);
        let inventory = Request::new(
            "GET",
            "/api/codevalanche-desktop/providers/inventory",
            Value::Null,
        );
        let start = Instant::now();
        let first = owner.handle(ctx, &inventory).unwrap();
        let cold_inventory = start.elapsed().as_micros();
        assert_eq!(first.status, 200);
        let start = Instant::now();
        let first = owner.handle(ctx, &models).unwrap();
        let cold_models = start.elapsed().as_micros();
        assert_eq!(first.status, 200);
        let mut answer = crate::json_compat::from_slice(&first.body).unwrap();
        // A list read while something under it was still being read says so, and is not kept.
        for _ in 0..20 {
            if answer["revalidating"] != true {
                break;
            }
            answer = crate::json_compat::from_slice(&owner.handle(ctx, &models).unwrap().body).unwrap();
        }
        assert_ne!(answer["revalidating"], true, "the list never settled");
        let evidence = super::evidence::generation(ctx);
        let id = answer["connections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["driverId"] == "codex")
            .unwrap()["connectionId"]
            .as_str()
            .unwrap();
        let start = Instant::now();
        let second = owner.handle(ctx, &models).unwrap();
        let warm_models = start.elapsed().as_micros();
        let start = Instant::now();
        let decoded = crate::json_compat::from_slice(&second.body).unwrap();
        let host = crate::json_compat::to_host(&decoded);
        let host_conversion = start.elapsed().as_micros();
        assert_eq!(super::evidence::generation(ctx), evidence, "the files or programs the list was read from changed meanwhile");
        assert_eq!(host["servedFrom"], "memory", "{} then {}", answer["catalogGeneration"], host["catalogGeneration"]);
        let rows = host["models"].as_array().unwrap();
        assert_eq!(rows.len(), 64);
        assert!(rows.iter().all(|row| row["provider"] == driver));
        assert_eq!(decoded["servedFrom"], "memory");
        assert_eq!(decoded["catalogGeneration"], answer["catalogGeneration"]);
        assert_eq!(decoded["models"], answer["models"]);
        let start = Instant::now();
        for _ in 0..2 {
            let value = owner.metadata_models(ctx).unwrap();
            assert!(value["connections"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["driverId"] == "codex" && r["connectionId"] == id));
        }
        let pair = start.elapsed().as_micros();
        eprintln!("us driver={driver} host_conversion={host_conversion} cold_inventory={cold_inventory} cold_models={cold_models} warm_models={warm_models} pair={pair}");
    }
}

#[test]
fn metadata_shares_only_the_current_catalog_and_matches_the_wire() {
    let (_dir, ctx) = fixture();
    let owner = crate::domain::AiConnections::new(&ctx);
    let request = Request::new("GET", "/api/codevalanche-desktop/models", Value::Null);
    let before = owner.metadata_models(&ctx).unwrap();
    let again = owner.metadata_models(&ctx).unwrap();
    assert!(Arc::ptr_eq(&before, &again));
    let wire = owner.handle(&ctx, &request).unwrap();
    let value = crate::json_compat::from_slice(&wire.body).unwrap();
    assert_eq!(wire.headers["content-length"], wire.body.len().to_string());
    assert_eq!(value["servedFrom"], "memory");
    assert!(value.get("configuredConnectionInventory").is_some());
    assert!(before.get("configuredConnectionInventory").is_none());
    for key in ["models", "connections", "catalogModels"] {
        assert_eq!(before[key], value[key], "{key}");
    }
    let head = owner
        .handle(&ctx, &Request::new("HEAD", &request.path, Value::Null))
        .unwrap();
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    assert!(head.headers["content-length"].parse::<usize>().unwrap() > 0);

    let mut invalid = request.clone();
    invalid.query.insert("fresh".into(), "x".repeat(9));
    let error = owner.handle(&ctx, &invalid).unwrap();
    assert_eq!(error.status, 400);
    assert_eq!(
        crate::json_compat::from_slice(&error.body).unwrap()["error"],
        "models_query_invalid"
    );

    owner.retire_models();
    let renewed = owner.metadata_models(&ctx).unwrap();
    assert!(!Arc::ptr_eq(&before, &renewed));
    let mut fresh = request;
    fresh.query.insert("fresh".into(), "1".into());
    let reply = owner.handle(&ctx, &fresh).unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(
        crate::json_compat::from_slice(&reply.body).unwrap()["servedFrom"],
        "compute"
    );
    assert!(!Arc::ptr_eq(
        &renewed,
        &owner.metadata_models(&ctx).unwrap()
    ));

    let (_other_dir, other) = fixture();
    assert!(owner.metadata_models(&other).is_err());
}

#[test]
fn metadata_never_takes_a_connection_from_the_startup_snapshot_or_an_expired_catalog() {
    let (dir, mut ctx) = fixture();
    let path = dir.path().join("models-route-snapshot.json");
    std::fs::write(
        path,
        serde_json::to_vec(&json!({
            "schema":"codevalanche.desktop.models-route-snapshot@1",
            "key":"old", "storedAtMs":ctx.now_ms,
            "payload":{"models":[],"connections":[{"driverId":"codex","connectionId":"obsolete"}]}
        }))
        .unwrap(),
    )
    .unwrap();
    let owner = crate::domain::AiConnections::new(&ctx);
    let first = owner.metadata_models(&ctx).unwrap();
    assert!(first["connections"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["connectionId"] != "obsolete"));
    assert!(Arc::ptr_eq(&first, &owner.metadata_models(&ctx).unwrap()));
    ctx.now_ms += 30_000;
    let next = owner.metadata_models(&ctx).unwrap();
    assert!(!Arc::ptr_eq(&first, &next));
}

#[test]
fn compatible_local_model_choices_survive_publication_and_host_conversion() {
    let (dir, ctx) = fixture();
    compatible_settings(dir.path());
    let owner = crate::domain::AiConnections::new(&ctx);
    let request = Request::new("GET", "/api/codevalanche-desktop/models", Value::Null);
    let response = owner.handle(&ctx, &request).unwrap();
    let wire = crate::json_compat::from_slice(&response.body).unwrap();
    let host = crate::json_compat::to_host(&wire);
    let metadata = owner.metadata_models(&ctx).unwrap();
    assert!(host["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["id"] == "openai-compatible-local:model-0"));
    for key in ["models", "connections"] {
        assert_eq!(host[key], crate::json_compat::to_host(&metadata[key]));
    }
}

#[test]
fn private_local_selection_requires_the_current_exact_offer() {
    let (dir, mut ctx) = fixture();
    let service = ModelsService::new();
    let driver = "lmstudio";
    let generation = evidence::generation(&ctx);
    let full = service.metadata_models(&ctx, None).ok().unwrap();
    let model = &full["models"][0];
    let id = model["modelChoice"]["connectionId"].as_str().unwrap();
    let name = model["modelChoice"]["modelId"].as_str().unwrap();
    let select = |ctx: &Context, connection, model| {
        let selection = Selection { driver, local_claude: Some((connection, model)), run: None };
        service.local_claude_selection(ctx, selection, 0, &generation)
    };
    // The local server has 200 ms to answer; a busy computer may need a second read.
    let offer = |ctx: &Context| eventually("The offered model is never confirmed", || select(ctx, id, name));
    assert_eq!(offer(&ctx)["models"][0], *model);
    assert!(select(&ctx, "unknown-account", name).is_none());
    assert!(select(&ctx, id, "missing-model").is_none());
    assert!(Arc::ptr_eq(&full, &service.metadata_models(&ctx, None).ok().unwrap()));

    // A prior success cannot cover a failed refresh or a retired generation.
    struct Unavailable;
    impl HttpTransport for Unavailable {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    ctx.now_ms += 60_001;
    ctx.transport = Arc::new(Unavailable);
    assert!(select(&ctx, id, name).is_none());
    ctx.transport = Arc::new(Fixture);
    offer(&ctx);
    service.invalidate();
    assert!(select(&ctx, id, name).is_none());
    compatible_settings(dir.path());
    let disabled = Selection { driver, local_claude: Some((id, name)), run: None };
    assert!(service.local_claude_selection(&ctx, disabled, 1, &evidence::generation(&ctx)).is_none());
}

#[test]
fn private_local_selection_rechecks_settings_after_protocol_discovery() {
    struct DisableOnProbe(std::path::PathBuf);
    impl HttpTransport for DisableOnProbe {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            if request.method == "GET" && request.url.ends_with("/v1/models")
                && !request.headers.contains_key("accept")
            {
                compatible_settings(&self.0);
            }
            Fixture.execute(request)
        }
    }

    let (dir, mut ctx) = fixture();
    let service = ModelsService::new();
    let full = service.metadata_models(&ctx, None).ok().unwrap();
    let choice = &full["models"][1]["modelChoice"];
    let selection = Selection {
        driver: "lmstudio",
        local_claude: Some((choice["connectionId"].as_str().unwrap(), choice["modelId"].as_str().unwrap())),
        run: None,
    };
    ctx.transport = Arc::new(DisableOnProbe(dir.path().into()));
    let generation = evidence::generation(&ctx);
    assert!(service.local_claude_selection(&ctx, selection, 0, &generation).is_none());
    assert_ne!(generation, evidence::generation(&ctx));
}

#[test]
fn private_local_selection_checks_the_selected_id_on_the_protocol_read() {
    use std::sync::atomic::AtomicUsize;
    struct OnlyOne(String, AtomicUsize);
    impl HttpTransport for OnlyOne {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            if request.method == "GET" && request.url.ends_with("/v1/models")
                && !request.headers.contains_key("accept")
            {
                return Ok(HttpResponse {
                    status: 200,
                    headers: BTreeMap::new(),
                    body: serde_json::to_vec(&json!({"data":[{"id":self.0}]})).unwrap(),
                });
            }
            if request.method == "POST" && request.url.ends_with("/v1/messages") {
                self.1.fetch_add(1, Ordering::SeqCst);
            }
            Fixture.execute(request)
        }
    }

    let (_dir, mut ctx) = fixture();
    let service = ModelsService::new();
    let full = service.metadata_models(&ctx, None).ok().unwrap();
    let first = &full["models"][0]["modelChoice"];
    let choice = &full["models"][1]["modelChoice"];
    let id = choice["modelId"].as_str().unwrap();
    assert_ne!(first["modelId"], id);
    let selection = Selection {
        driver: "lmstudio",
        local_claude: Some((choice["connectionId"].as_str().unwrap(), id)),
        run: None,
    };
    // Both models were discovered. The protocol GET now sees only one.
    for (remaining, expected_probes) in [(id, 1), (first["modelId"].as_str().unwrap(), 0)] {
        let server = Arc::new(OnlyOne(remaining.into(), AtomicUsize::new(0)));
        ctx.transport = server.clone();
        let private = service.local_claude_selection(&ctx, selection, 0, &evidence::generation(&ctx)).unwrap();
        assert_eq!(private["models"].as_array().unwrap().len(), 1);
        assert_eq!(private["models"][0]["modelChoice"], *choice);
        assert_eq!(server.1.load(Ordering::SeqCst), expected_probes);
        if expected_probes == 0 {
            assert_eq!(private["models"][0]["harnessAvailability"][0]["executable"], false);
        }
    }
}

#[test]
fn private_local_selection_cannot_use_an_old_success_while_a_probe_is_pending() {
    use std::sync::{mpsc, Mutex};
    struct Held(Mutex<mpsc::Receiver<()>>);
    impl HttpTransport for Held {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            if request.url.ends_with("/v1/models") && request.headers.contains_key("accept") {
                let _ = self.0.lock().unwrap().recv_timeout(std::time::Duration::from_secs(3));
            }
            Fixture.execute(request)
        }
    }
    let (_dir, mut ctx) = fixture();
    let service = ModelsService::new();
    let full = service.metadata_models(&ctx, None).ok().unwrap();
    let choice = &full["models"][0]["modelChoice"];
    let selection = Selection {
        driver: "lmstudio",
        local_claude: Some((choice["connectionId"].as_str().unwrap(), choice["modelId"].as_str().unwrap())),
        run: None,
    };
    // A previous list younger than 60 s still exists. Refresh it, but hold
    // the answer beyond the private reader's 200 ms budget.
    ctx.now_ms += 3_000;
    let (release, latch) = mpsc::channel();
    ctx.transport = Arc::new(Held(Mutex::new(latch)));
    let key = evidence::generation(&ctx);
    let start = Instant::now();
    let answer = service.local_claude_selection(&ctx, selection, 0, &key);
    eprintln!("private reader returned after {:?}", start.elapsed());
    assert!(answer.is_none());
    release.send(()).unwrap();
    let current = eventually("The released answer is never read", || {
        service.local_claude_selection(&ctx, selection, 0, &key)
    });
    assert_eq!(current["models"][0]["modelChoice"], *choice);
}

#[test]
fn embedded_declarations_are_lazy_and_owned_by_the_service() {
    let service = ModelsService::new();
    let clone = service.clone();
    let other = ModelsService::new();
    assert!(clone.declarations.get().is_none());
    let first = service.shipped().unwrap();
    assert!(std::ptr::eq(first, clone.shipped().unwrap()));
    assert!(other.declarations.get().is_none());
    assert!(!std::ptr::eq(first, other.shipped().unwrap()));
}

/// A busy computer may answer before a local server did.
fn complete(payload: &Value) -> bool {
    !super::still_reading(payload)
}

#[test]
fn selection_omits_only_the_other_external_probe_and_never_publishes_a_partial_catalog() {
    for (selected, other) in [
        ("openai-compatible-local", "lmstudio"),
        ("lmstudio", "openai-compatible-local"),
    ] {
        let (dir, ctx) = fixture();
        std::fs::write(
            dir.path().join("settings.json"),
            br#"{
            "schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":null,
            "providers":[{"providerId":"openai-compatible-local","enabled":true,
            "baseUrlOverride":"http://127.0.0.1:19080/v1"},{"providerId":"lmstudio","enabled":true}]
        }"#,
        )
        .unwrap();
        let owner = crate::domain::AiConnections::new(&ctx);
        let partial = eventually("The selected list never settles", || {
            let partial = owner.selection_models(&ctx, selected).unwrap();
            complete(&partial).then_some(partial)
        });
        assert!(Arc::ptr_eq(&partial, &owner.selection_models(&ctx, selected).unwrap()));
        assert!(!dir.path().join("models-route-snapshot.json").exists());
        let offered = |payload: &Value, id: &str| {
            payload["models"].as_array().unwrap().iter()
                .filter(|m| m["modelChoice"]["driverId"] == id)
                .cloned().collect::<Vec<_>>()
        };
        let rows = offered(&partial, selected);
        assert!(!rows.is_empty());
        assert!(offered(&partial, other).is_empty());
        let request = Request::new("GET", "/api/codevalanche-desktop/models", Value::Null);
        let mut read = || crate::json_compat::from_slice(&owner.handle(&ctx, &request).unwrap().body).unwrap();
        let mut full = read();
        assert_eq!(full["servedFrom"], "compute");
        if !complete(&full) {
            full = eventually("The full list never settles", || Some(read()).filter(complete));
        }
        assert_eq!(rows, offered(&full, selected));
        assert!(!offered(&full, other).is_empty());
        for row in full["connections"].as_array().unwrap() {
            assert!(partial["connections"].as_array().unwrap().iter().any(|c| {
                c["connectionId"] == row["connectionId"] && c["driverId"] == row["driverId"]
            }));
        }
        let cached = owner.metadata_models(&ctx).unwrap();
        assert!(Arc::ptr_eq(&cached, &owner.selection_models(&ctx, other).unwrap()));
    }
}

/// Every read of a list stays unanswered until the test lets it go.
struct Closed(std::sync::Mutex<std::sync::mpsc::Receiver<()>>);
impl HttpTransport for Closed {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let _ = self.0.lock().unwrap().recv_timeout(std::time::Duration::from_secs(20));
        Fixture.execute(request)
    }
}
/// The list an earlier session left: one Codex model, on the account signed in now.
fn last_list(dir: &std::path::Path, ctx: &Context, executable: bool) {
    let document = json!({
        "schema":"codevalanche.desktop.models-route-snapshot@1", "key":"earlier",
        "storedAtMs":ctx.now_ms - 3_600_000, "logins":super::cache::logins(ctx),
        "payload":{
            "connections":[{"driverId":"codex","connectionId":"mine","signedIn":true}],
            "models":[{"id":"codex:last-read","provider":"codex",
                "modelChoice":{"driverId":"codex","harnessId":"codex","connectionId":"mine","modelId":"last-read"},
                "harnessAvailability":[{"harnessId":"codex","executable":executable}]}]
        }
    });
    std::fs::write(dir.join("models-route-snapshot.json"), serde_json::to_vec(&document).unwrap()).unwrap();
}
fn lists(payload: &Value) -> bool {
    payload["models"].as_array().unwrap().iter().any(|row| row["id"] == "codex:last-read")
}

#[test]
fn startup_keeps_the_observed_codex_choice_without_an_unread_peer() {
    let (dir, ctx) = fixture();
    last_list(dir.path(), &ctx, true);
    let path = dir.path().join("models-route-snapshot.json");
    let mut document: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    document["payload"]["models"][0]["connections"] = json!([
        {"connectionId":"mine","isActive":true,"catalogState":"fresh"},
        {"connectionId":"other","isActive":false,"profileId":"acct_01234567","catalogState":"unread"}
    ]);
    let bytes = serde_json::to_vec(&document).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    let service = ModelsService::new();
    let request = Request::new("GET", super::MODELS_PATH, Value::Null);
    let answer = service.models_answer(&ctx, &request).unwrap_or_else(|r| panic!("snapshot status {}", r.status));
    assert_eq!(answer["servedFrom"], "stale-snapshot");
    assert_eq!(answer["models"][0]["connections"].as_array().unwrap().len(), 1);
    assert_eq!(answer["models"][0]["connections"][0]["connectionId"], "mine");
    assert!(answer["connections"].as_array().unwrap().iter().any(|entry| entry["connectionId"] == "other"));
    service.mark_studio_interactive();
}

/// Maintainer, 23 Dec 2026: since 1.1.87 a message waited 2 to 15 s for the model
/// list before its agent started. It starts from the last list read, however
/// old; the new list comes behind it.
#[test]
fn a_run_never_waits_for_the_model_list_to_be_read_again() {
    let (dir, mut ctx) = fixture();
    last_list(dir.path(), &ctx, true);
    let (release, gate) = std::sync::mpsc::channel();
    ctx.transport = Arc::new(Closed(std::sync::Mutex::new(gate)));
    let owner = crate::domain::AiConnections::new(&ctx);
    // The first message after the app starts, and one ten minutes later, while no list answers.
    for later in [0, 600_000] {
        ctx.now_ms += later;
        let start = Instant::now();
        let list = owner.run_selection_models(&ctx, "codex", "codex", "mine", "last-read").unwrap();
        assert!(start.elapsed() < std::time::Duration::from_secs(5), "the message waited {:?}", start.elapsed());
        assert!(lists(&list));
    }
    // The list read behind them takes its place: a model gone since is no longer offered,
    // and that answer comes at once too.
    drop(release);
    let deadline = Instant::now() + std::time::Duration::from_secs(20);
    loop {
        let start = Instant::now();
        let list = owner.run_selection_models(&ctx, "codex", "codex", "mine", "last-read").unwrap();
        if !lists(&list) {
            break;
        }
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        assert!(Instant::now() < deadline, "the list was never read again");
        std::thread::yield_now();
    }
}

/// 26 Dec 2026: the first message to Claude waited 5 to 16 s before it was sent. The question for
/// its permission mode waited for the whole model list, which Codex without a network holds up.
#[test]
fn a_question_about_a_connection_never_waits_for_the_model_list_to_be_read_again() {
    let (dir, mut ctx) = fixture();
    last_list(dir.path(), &ctx, true);
    let (release, gate) = std::sync::mpsc::channel();
    ctx.transport = Arc::new(Closed(std::sync::Mutex::new(gate)));
    let owner = crate::domain::AiConnections::new(&ctx);
    let named = |id: &'static str| move |list: &Value| {
        list["connections"].as_array().unwrap().iter().any(|row| row["connectionId"] == id)
    };
    for later in [0, 600_000] {
        ctx.now_ms += later;
        let start = Instant::now();
        let list = owner.connection_models(&ctx, "codex", "mine", named("mine")).unwrap();
        assert!(start.elapsed() < std::time::Duration::from_secs(5), "the question waited {:?}", start.elapsed());
        assert!(lists(&list));
    }
    // The held list says nothing of this one: the list is read again.
    drop(release);
    let list = owner.connection_models(&ctx, "codex", "new", named("new")).unwrap();
    assert!(!lists(&list));
}

#[test]
fn a_run_reads_the_list_when_the_last_one_cannot_speak_for_it() {
    let reads = |ctx: &Context| {
        let owner = crate::domain::AiConnections::new(ctx);
        let list = owner.run_selection_models(ctx, "codex", "codex", "mine", "last-read").unwrap();
        !lists(&list)
    };
    // Its program was not ready then.
    let (dir, ctx) = fixture();
    last_list(dir.path(), &ctx, false);
    assert!(reads(&ctx));
    // Another account signed in since.
    let (dir, ctx) = fixture();
    last_list(dir.path(), &ctx, true);
    let home = crate::accounts::codex_home::OWN_HOME_SEGMENTS.iter().fold(dir.path().to_path_buf(), |p, s| p.join(s));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("auth.json"), b"{}").unwrap();
    assert!(reads(&ctx));
    // The provider was switched off since.
    let (dir, ctx) = fixture();
    last_list(dir.path(), &ctx, true);
    std::fs::write(dir.path().join("settings.json"), br#"{"schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":null,"providers":[{"providerId":"codex","enabled":false,"activation":"disabled"}]}"#).unwrap();
    assert!(reads(&ctx));
}

/// 25 Dec 2026: 7 to 16 s before some messages reached their agent. The sign-in check is renewed
/// about every minute; a list whose reading had begun just before looked read with another account.
#[test]
fn a_sign_in_check_renewed_while_the_list_was_read_does_not_make_the_next_message_wait() {
    use crate::accounts::{claude, profiles::Provider};
    let (dir, mut ctx) = fixture();
    let (release, gate) = std::sync::mpsc::channel();
    let owner = crate::domain::AiConnections::new(&ctx);
    let home = Provider::Claude.home(&ctx).unwrap();
    assert!(home.starts_with(dir.path()), "only the fixture's own home");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join(".credentials.json"), br#"{"claudeAiOauth":{"accessToken":"invented"}}"#).unwrap();
    let mut renewed = ctx.clone();
    renewed.now_ms += 2_000;
    assert!(claude::record(&renewed, &claude::detect(&renewed, &home), "verified", None));
    last_list(dir.path(), &ctx, true);
    ctx.transport = Arc::new(Closed(std::sync::Mutex::new(gate)));
    // A message from just before the check was renewed, and the next one, while no list answers.
    for later in [0, 60_000] {
        ctx.now_ms += later;
        let list = owner.run_selection_models(&ctx, "codex", "codex", "mine", "last-read").unwrap();
        assert!(lists(&list), "the message {later} ms later waited for the list to be read again");
    }
    // A check that says something else is another matter: the list is read again.
    assert!(claude::record(&ctx, &claude::detect(&ctx, &home), "invalid", None));
    drop(release);
    let list = owner.run_selection_models(&ctx, "codex", "codex", "mine", "last-read").unwrap();
    assert!(!lists(&list));
}
