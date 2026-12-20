use super::*;
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::collections::BTreeMap;
use std::time::Instant;

thread_local! {
    pub(super) static PEER_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
#[path = "peer_projection_tests.rs"]
mod peer_projection;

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
        let answer = crate::json_compat::from_slice(&first.body).unwrap();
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
        assert_eq!(host["servedFrom"], "memory");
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
        eprintln!("us driver={driver} host_conversion={host_conversion} cold_inventory={cold_inventory} cold_models={cold_models} warm_models={warm_models} pair={pair} bytes={} rows={}", second.body.len(), decoded["models"].as_array().unwrap().len());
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
        let partial = owner.selection_models(&ctx, selected).unwrap();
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
        let reply = owner.handle(&ctx, &request).unwrap();
        let full = crate::json_compat::from_slice(&reply.body).unwrap();
        assert_eq!(full["servedFrom"], "compute");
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
