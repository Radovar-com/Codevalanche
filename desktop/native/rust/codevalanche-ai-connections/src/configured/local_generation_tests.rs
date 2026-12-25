use crate::{
    domain::AiConnections, wire::WireRequest, Context, HttpRequest, HttpResponse, HttpTransport,
    SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}

#[derive(Default)]
struct Endpoint {
    calls: Mutex<Vec<HttpRequest>>,
    fail: Mutex<bool>,
    message: Mutex<Option<Value>>,
}
impl HttpTransport for Endpoint {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let mut calls = self.calls.lock().unwrap();
        let success = !*self.fail.lock().unwrap();
        let body = if request.method == "GET" {
            json!({ "data": [{ "id": "catalog-model" }] })
        } else if success {
            json!({ "model": "provider-reported-model", "choices": [{ "message": self.message.lock().unwrap().clone().unwrap_or(json!({ "content": "OK" })) }] })
        } else {
            json!({ "choices": [{ "message": { "content": "missing model identity" } }] })
        };
        calls.push(request);
        Ok(HttpResponse {
            status: 200,
            body: serde_json::to_vec(&body).unwrap(),
            headers: Default::default(),
        })
    }
}

#[test]
fn local_generation_policy_is_published_by_the_native_models_route() {
    let profile =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
    let root = super::fsx::realpath(profile.path()).unwrap();
    let path = root.to_str().unwrap();
    let transport = Arc::new(Endpoint::default());
    let ctx = Context::new(
        root.clone(),
        [("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), path.into())].into(),
        1_800_000_000_000,
        transport.clone(),
        Arc::new(NoSecrets),
    )
    .unwrap();
    let driver = "openai-compatible-local";
    let env = super::identity::Env::new(Some(path));
    let connection = super::identity::ensure_slot(&env, driver).unwrap();
    let discovery_only = super::identity::ensure_slot(&env, "creator-local").unwrap();
    let configure = |enabled: bool, endpoint: &str| {
        crate::storage::write_json_atomic(&root.join("settings.json"), &json!({
            "schemaVersion":"1.0.0","providers":[
                {"providerId":driver,"enabled":enabled,"baseUrlOverride":endpoint},
                {"providerId":"creator-local","enabled":true,"baseUrlOverride":"http://127.0.0.1:41303"}
            ],
        })).unwrap();
    };
    let request = |method, path, query, body: &[u8]| {
        let response = AiConnections::new(&ctx)
            .handle_wire(
                &ctx,
                &WireRequest { method, path, raw_query: query, headers: &[], body },
            )
            .expect("owned native route");
        (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
    };
    let publish = || {
        let (status, value) = request(
            "GET", "/api/codevalanche-desktop/models", "view=connections&readOnly=1&fresh=1", b"",
        );
        assert_eq!(status, 200, "{value}");
        assert!(value["configuredConnectionInventory"]["entries"].is_array(), "{value}");
        value
    };
    let policy = |models: &Value, id: &str| {
        models["configuredConnectionInventory"]["entries"].as_array().unwrap().iter()
            .find(|entry| entry["connectionId"] == id)
            .expect("existing native slot")["stateVector"]["policy"].clone()
    };
    let endpoint = "http://127.0.0.1:41302/v1";
    configure(true, endpoint);
    let valid = publish();
    println!("P2_12_NATIVE_MODELS={valid}");
    let proof = serde_json::to_vec(&json!({"intent":"read","driverId":driver,"connectionId":connection})).unwrap();
    assert_eq!(
        request("POST", "/api/codevalanche-desktop/connections/local-generation", "", &proof),
        (200, json!({"ok":true,"endpoint":endpoint,"proof":null})),
    );
    assert_ne!(policy(&valid, &discovery_only)["state"], "allowed");

    configure(false, endpoint);
    assert_eq!(policy(&publish(), &connection)["state"], "disabled");
    configure(true, "https://example.invalid/v1");
    assert_ne!(policy(&publish(), &connection)["state"], "allowed");
    assert_eq!(request("POST", "/api/codevalanche-desktop/connections/local-generation", "", &proof).0, 409);

    configure(true, endpoint);
    std::fs::write(root.join("managed-connection-configuration.anchor.json"), b"broken").unwrap();
    let unreadable = publish();
    assert_eq!(policy(&unreadable, &connection)["reason"], "configuration_unreadable");
    assert_ne!(policy(&unreadable, &connection)["state"], "allowed");
    assert!(transport.calls.lock().unwrap().iter().all(|call| call.purpose != "loopback_inference"));
    assert_eq!(policy(&valid, &connection), json!({
        "state":"allowed","freshness":"current","reason":"configured_policy_allowed",
    }), "the native inventory must communicate the admitted proof target");
}

#[test]
fn local_generation_reads_without_inference_and_preserves_only_confirmed_receipts() {
    let root =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
    let root = super::fsx::realpath(root.path()).unwrap();
    assert!(
        super::fsx::real_directory(&root),
        "owned test profile must match the configured store's Windows path format"
    );
    let transport = Arc::new(Endpoint::default());
    let path = root.to_str().unwrap();
    let ctx = Context::new(
        root.clone(),
        [
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), path.into()),
            (
                "CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL".into(),
                "http://127.0.0.1:41401".into(),
            ),
        ]
        .into(),
        0,
        transport.clone(),
        Arc::new(NoSecrets),
    )
    .unwrap();
    let driver = "openai-compatible-local";
    let connection = crate::configured::identity::ensure_slot(
        &crate::configured::identity::Env::new(Some(path)),
        driver,
    )
    .unwrap();
    let settings_path = root.join("settings.json");
    let write_endpoint = |url: &str| {
        crate::storage::write_json_atomic(&settings_path, &json!({
        "schemaVersion": "1.0.0", "providers": [{ "providerId": driver, "enabled": true, "baseUrlOverride": url }],
    })).unwrap()
    };
    let endpoint = "http://127.0.0.1:41402/v1";
    let request = |owner: &AiConnections, body: Value| {
        let bytes = serde_json::to_vec(&body).unwrap();
        let response = owner
            .handle_wire(
                &ctx,
                &WireRequest {
                    method: "POST",
                    path: "/api/codevalanche-desktop/connections/local-generation",
                    raw_query: "",
                    headers: &[],
                    body: &bytes,
                },
            )
            .expect("Your AIs route is owned");
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).unwrap(),
        )
    };
    let owner = AiConnections::new(&ctx);
    let read = json!({ "intent": "read", "driverId": driver, "connectionId": connection });
    let generate = json!({ "intent": "generate", "driverId": driver, "connectionId": connection, "model": "catalog-model", "expectedEndpoint": endpoint });
    let env_read = (
        200,
        json!({ "ok": true, "endpoint": "http://127.0.0.1:41401/v1", "proof": null }),
    );
    assert_eq!(
        request(&owner, read.clone()),
        env_read,
        "first-run defaults"
    );
    for document in [
        json!({ "schemaVersion": "1.0.0" }),
        json!({ "schemaVersion": "1.0.0", "providers": null }),
    ] {
        crate::storage::write_json_atomic(&settings_path, &document).unwrap();
        assert_eq!(
            request(&owner, read.clone()).0,
            409,
            "invalid settings must not use an ambient endpoint"
        );
    }
    crate::storage::write_json_atomic(
        &settings_path,
        &json!({ "schemaVersion": "1.0.0", "providers": [] }),
    )
    .unwrap();
    assert_eq!(request(&owner, read.clone()), env_read, "valid empty list");
    write_endpoint(endpoint);
    assert_eq!(
        request(&owner, read.clone()),
        (
            200,
            json!({ "ok": true, "endpoint": endpoint, "proof": null })
        )
    );
    assert!(transport.calls.lock().unwrap().is_empty());
    let begin = crate::configured::fsx::now_ms() as u64;
    let (status, response) = request(&owner, generate.clone());
    assert_eq!(status, 200);
    assert_eq!(response["proof"]["model"], "provider-reported-model");
    let time = response["proof"]["observedAtMs"].as_u64().unwrap();
    assert!((begin..=crate::configured::fsx::now_ms() as u64).contains(&time));
    {
        let calls = transport.calls.lock().unwrap();
        assert_eq!(
            calls
                .iter()
                .map(|request| (request.method.as_str(), request.url.as_str()))
                .collect::<Vec<_>>(),
            [
                ("GET", "http://127.0.0.1:41402/v1/models"),
                ("POST", "http://127.0.0.1:41402/v1/chat/completions"),
            ]
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&calls[1].body).unwrap()["model"],
            "catalog-model"
        );
    }
    for (message, status) in [
        (json!({ "content": "", "reasoning_content": "The user wants" }), 200),
        (json!({ "content": null, "reasoning": "The user wants" }), 200),
        (json!({ "content": "", "reasoning_content": "" }), 502),
    ] {
        *transport.message.lock().unwrap() = Some(message.clone());
        assert_eq!(request(&owner, generate.clone()).0, status, "{message}");
    }
    *transport.message.lock().unwrap() = None;
    let response = request(&owner, generate.clone()).1;
    transport.calls.lock().unwrap().truncate(2);
    *transport.fail.lock().unwrap() = true;
    assert_eq!(request(&owner, generate.clone()).0, 502);
    assert_eq!(
        request(&AiConnections::new(&ctx), read.clone()),
        (200, response)
    );
    write_endpoint("http://127.0.0.1:41403");
    assert_eq!(request(&owner, read.clone()).1["proof"], Value::Null);
    assert_eq!(request(&owner, generate.clone()).0, 409);
    write_endpoint(endpoint);
    std::fs::write(
        root.join("connection-evidence/openai-compatible-local.json"),
        b"unreadable evidence",
    )
    .unwrap();
    assert_eq!(
        request(&owner, read.clone()),
        (
            503,
            json!({ "ok": false, "endpoint": endpoint, "error": "local_generation_receipt_unavailable" })
        ),
        "a failed receipt read must not claim there is no generation"
    );
    assert_eq!(transport.calls.lock().unwrap().len(), 4);
    *transport.fail.lock().unwrap() = false;
    let (status, confirmation) = request(&owner, generate);
    assert_eq!(
        status, 200,
        "an explicit generation can replace corrupt evidence"
    );
    assert_eq!(confirmation["proof"]["model"], "provider-reported-model");
    assert_eq!(request(&owner, read), (200, confirmation));
    assert_eq!(transport.calls.lock().unwrap().len(), 6);
}
