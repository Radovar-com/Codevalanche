use super::ModelsService;
use crate::{
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    sync::{Arc, Mutex},
};
struct Transport {
    requests: Mutex<Vec<String>>,
    answer: Mutex<Value>,
}
impl HttpTransport for Transport {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.requests.lock().unwrap().push(request.url);
        Ok(HttpResponse {
            status: 200,
            headers: BTreeMap::new(),
            body: serde_json::to_vec(&*self.answer.lock().unwrap()).unwrap(),
        })
    }
}
struct Custody;
impl SecretCustody for Custody {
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
fn context(root: &std::path::Path) -> (Context, Arc<Transport>) {
    let transport = Arc::new(Transport {
        requests: Mutex::new(Vec::new()),
        answer: Mutex::new(json!({"data":[{"id":"fixture-model"}]})),
    });
    let home = root.join("isolated-home");
    fs::create_dir(&home).unwrap();
    (
        Context::new(
            root.to_path_buf(),
            BTreeMap::from([
                ("HOME".into(), home.display().to_string()),
                ("USERPROFILE".into(), home.display().to_string()),
                (
                    "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
                    root.join("settings.json").display().to_string(),
                ),
            ]),
            1_800_000_000_000,
            transport.clone(),
            Arc::new(Custody),
        )
        .unwrap(),
        transport,
    )
}
fn call(
    service: &ModelsService,
    ctx: &Context,
    path: &str,
    query: &[(&str, &str)],
) -> (u16, Value) {
    let mut request = Request::new(
        "GET",
        &format!("/api/codevalanche-desktop/{path}"),
        Value::Null,
    );
    request.query = query
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let r = service.handle(ctx, &request).expect("owned models route");
    (r.status, serde_json::from_slice(&r.body).unwrap())
}
/// Asks again until the answer comes. The limit is wide, for a busy computer.
pub(super) fn eventually<T>(what: &str, mut ask: impl FnMut() -> Option<T>) -> T {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        if let Some(answer) = ask() {
            return answer;
        }
        assert!(std::time::Instant::now() < deadline, "{what}");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}
/// A busy computer may answer before the local server did, and says so (`revalidating`).
/// These tests start from the answer that lacks nothing.
fn settled(service: &ModelsService, ctx: &Context, query: &[(&str, &str)]) -> Value {
    eventually("The list never settles", || {
        let (_, value) = call(service, ctx, "models", query);
        (value["revalidating"] == false).then_some(value)
    })
}
/// An earlier session that read LM Studio and left its list on disk, with none of its reads still on the way.
fn earlier_session(ctx: &Context, transport: &Transport) {
    settled(&ModelsService::new(), ctx, &[("fresh", "1")]);
    eventually("The earlier session never finished its reads", || {
        let mut requests = transport.requests.lock().unwrap();
        let sent = |url: &str| requests.iter().filter(|sent| sent.as_str() == url).count();
        let finished = sent("http://127.0.0.1:1234/v1/models") >= 2
            && sent("http://127.0.0.1:1234/api/v0/models") >= 1;
        finished.then(|| requests.clear())
    });
}
fn settings(root: &std::path::Path, providers: Value) {
    fs::write(root.join("settings.json"),serde_json::to_vec(&json!({"schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":null,"providers":providers})).unwrap()).unwrap();
}
#[test]
fn fn2_accounts_models_status_scope_is_exact_and_never_runs_global_probes() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(root.path(), json!([]));
    let service = ModelsService::new();
    for id in ["codex", "creator-local", "unknown"] {
        assert_eq!(
            call(&service, &ctx, "providers/status", &[("providerId", id)]),
            (
                400,
                json!({"providers":[],"error":"unsupported_provider_scope"})
            )
        );
    }
    assert!(transport.requests.lock().unwrap().is_empty());
    assert!(service
        .handle(&ctx, &Request::new("GET", "/other", Value::Null))
        .is_none());
}
#[test]
fn fn2_accounts_models_remote_key_rotation_is_live_and_never_echoes_secret() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"openai","enabled":true,"secretRef":{"secretName":"openai_api_key"}}]),
    );
    let service = ModelsService::new();
    let (_, before) = call(
        &service,
        &ctx,
        "providers/status",
        &[("providerId", "openai")],
    );
    assert_eq!(before["providers"][0]["status"], "not_signed_in");
    ctx.env
        .insert("OPENAI_API_KEY".into(), "fixture-native-key".into());
    let (_, after) = call(
        &service,
        &ctx,
        "providers/status",
        &[("providerId", "openai")],
    );
    assert_eq!(after["providers"][0]["status"], "ready");
    assert_eq!(after["verification"]["providerId"], "openai");
    assert_eq!(after["verification"]["source"], "runtime-provider-status");
    assert!(!serde_json::to_string(&after)
        .unwrap()
        .contains("fixture-native-key"));
    assert!(transport.requests.lock().unwrap().is_empty());
    ctx.env.remove("OPENAI_API_KEY");
    assert_eq!(
        call(
            &service,
            &ctx,
            "providers/status",
            &[("providerId", "openai")]
        )
        .1["providers"][0]["status"],
        "not_signed_in"
    );
}

#[test]
fn fn2_accounts_models_corrupt_settings_withhold_live_discovery_without_overwrite() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    fs::write(root.path().join("settings.json"), "{corrupt").unwrap();
    let service = ModelsService::new();
    let (status, v) = call(&service, &ctx, "models", &[]);
    assert_eq!(status, 200);
    assert_eq!(v["models"], json!([]));
    assert_eq!(v["fallbackReason"], "settings_authority_unavailable");
    assert!(transport.requests.lock().unwrap().is_empty());
    assert_eq!(
        fs::read_to_string(root.path().join("settings.json")).unwrap(),
        "{corrupt"
    );
}
#[test]
fn fn2_accounts_models_local_discovery_updates_models_status_and_inventory() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, transport) = context(root.path());
    // Isolate LM Studio from the second local endpoint enabled by shipped defaults.
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true,"baseUrlOverride":"http://127.0.0.1:1234/v1"},{"providerId":"ollama","enabled":false},{"providerId":"openai-compatible-local","enabled":false}]),
    );
    let service = ModelsService::new();
    let (status, v) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(status, 200);
    assert!(v["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "lmstudio:fixture-model"));
    // LM Studio's native context probe (/api/v0/models) runs on its own
    // bounded thread beside the listing request, so it may be recorded before
    // it (or, cancelled at its deadline, not at all). Every other request keeps
    // its order, and the listing is the first of them.
    let requests = transport.requests.lock().unwrap().clone();
    assert_eq!(
        requests
            .iter()
            .find(|url| *url != "http://127.0.0.1:1234/api/v0/models")
            .map(String::as_str),
        Some("http://127.0.0.1:1234/v1/models"),
        "{requests:?}"
    );
    *transport.answer.lock().unwrap() = json!({"data":[{"id":"changed-model"}]});
    ctx.now_ms += 61_000;
    let (_, v) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(!v["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "lmstudio:fixture-model"));
    assert!(v["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "lmstudio:changed-model"));
    let (_, inventory) = call(&service, &ctx, "providers/inventory", &[("fresh", "1")]);
    assert_eq!(inventory["ok"], true);
    assert_eq!(
        inventory["inventory"]["schema"],
        "codevalanche.desktop.runtime-inventory@2"
    );
    let lm = inventory["inventory"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["providerId"] == "lmstudio")
        .unwrap();
    assert_eq!(lm["settings"]["effectiveEnabled"], true);
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    assert_eq!(*lm, oracle["inventoryLocal"]);
}
#[test]
fn fn2_accounts_models_inventory_and_status_keep_original_evidence_scope() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    let service = ModelsService::new();
    let (_, v) = call(&service, &ctx, "providers/inventory", &[("fresh", "1")]);
    let row = v["inventory"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["providerId"] == "lmstudio")
        .unwrap();
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    assert_eq!(*row, oracle["inventoryLocal"]);
    assert_eq!(v["inventory"]["freshness"]["ttlMs"], 60_000);
    assert!(transport.requests.lock().unwrap().is_empty());
    let (_, v) = call(&service, &ctx, "providers/status", &[]);
    assert_eq!(
        v["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["providerId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        // Settings preserves configured order, then appends missing shipped providers.
        std::iter::once("lmstudio")
            .chain(oracle["shippedDefaults"]["providers"].as_array().unwrap().iter()
                .map(|row| row["providerId"].as_str().unwrap())
                .filter(|id| *id != "lmstudio"))
            .collect::<Vec<_>>()
    );
}
#[test]
fn fn2_accounts_models_native_codex_list_replaces_snapshot_and_uses_declared_efforts() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"codex","activation":"auto","enabled":false}]),
    );
    let source = root.path().join("source-codex");
    fs::create_dir(&source).unwrap();
    let claims = json!({"sub":"user","exp":2_000_000_000_i64,"https://api.openai.com/auth":{"chatgpt_account_id":"fixture-account","chatgpt_user_id":"user","chatgpt_plan_type":"plus"}});
    let token = format!(
        "{}.{}.c2ln",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
    );
    fs::write(source.join("auth.json"),serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{"id_token":token,"access_token":token,"refresh_token":"fixture-refresh","account_id":"fixture-account"}})).unwrap()).unwrap();
    // POSIX: the metadata home refuses a source credential other accounts can read.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(source.join("auth.json"), fs::Permissions::from_mode(0o600)).unwrap();
    }
    ctx.env
        .insert("CODEX_HOME".into(), source.display().to_string());
    let build = root.path().join("fixture.rs");
    fs::write(&build, include_str!("fn2-accounts-fixture.rs")).unwrap();
    let executable = root.path().join(if cfg!(windows) {
        "fixture.exe"
    } else {
        "fixture"
    });
    let compiler = std::process::Command::new("rustup")
        .args(["run", "1.100.1", "rustc", "--edition=2021"])
        .arg(&build)
        .arg("-o")
        .arg(&executable)
        .output()
        .unwrap();
    assert!(compiler.status.success());
    ctx.env.insert(
        "FN2_CODEX_EXECUTABLE".into(),
        executable.display().to_string(),
    );
    ctx.env.insert("FN2_CLI_MODE".into(), "codex".into());
    let model_count = root.path().join("model-list-count");
    // The metadata library runs without cfg(test). Its isolated child only
    // sees these controls beside the executable built in this test's TempDir.
    fs::write(&model_count, "0").unwrap();
    let failure = root.path().join("model-list-fail");
    let rotation = root.path().join("model-list-rotate");
    let service = ModelsService::new();
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    let codex = value["models"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["provider"] == "codex")
        .collect::<Vec<_>>();
    assert_eq!(codex.len(), 1, "{value}");
    assert_eq!(codex[0]["id"], "codex:fixture-live");
    assert_eq!(codex[0]["label"], "Native Fixture Model");
    assert_eq!(codex[0]["source"], "live-discovery");
    assert_eq!(codex[0]["reasoningEfforts"], json!(["high", "max"]));
    assert_eq!(codex[0]["defaultReasoningEffort"], "high");
    assert_eq!(value["codexModelDiscovery"]["state"], "live");
    assert_eq!(value["codexModelDiscovery"]["liveModelCount"], 1);
    assert_eq!(value["codexModelDiscovery"]["reason"], Value::Null);
    let _ = super::native::codex_models(&ctx).unwrap();
    let _ = super::native::codex_models(&ctx).unwrap();
    assert_eq!(
        fs::read_to_string(&model_count).unwrap(),
        "1",
        "Successful native model/list answers must share the original five minute discovery cache"
    );
    let cache_oracle: Value =
        serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    fs::write(&failure, "1").unwrap();
    let (_, failed) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(
        failed["codexModelDiscovery"]["reason"],
        cache_oracle["codexForcedFailure"]["reason"]
    );
    fs::remove_file(failure).unwrap();
    let _ = super::native::codex_models(&ctx).unwrap();
    assert_eq!(
        fs::read_to_string(&model_count)
            .unwrap()
            .parse::<u64>()
            .unwrap(),
        cache_oracle["codexForcedFailure"]["counts"][2]
            .as_u64()
            .unwrap(),
        "A forced failure removes the old successful discovery; the next read retries"
    );
    assert!(value["storedOnlyModels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "codex:codevalanche-harness-default"));
    use sha2::{Digest, Sha256};
    let raw = crate::accounts::claude::fingerprint(&source.join("auth.json")).unwrap();
    let home_key = if cfg!(windows) {
        source.display().to_string().to_lowercase()
    } else {
        source.display().to_string()
    };
    let proof = format!(
        "{:x}",
        Sha256::digest(format!(
            "codevalanche.desktop.codex_run_refusal/credential/v1\0{home_key}\0{}",
            raw.split(':').collect::<Vec<_>>().join("\0")
        ))
    );
    let refusal_path = root.path().join("codex-run-refusals.json");
    fs::write(&refusal_path,serde_json::to_vec(&json!({"format":"codevalanche.desktop.codex_run_refusals.v1","entries":{home_key:{"credentialFingerprint":proof,"refusedAt":crate::accounts::iso(ctx.now_ms)}}})).unwrap()).unwrap();
    let (_, refused) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(refused["models"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["provider"] != "codex"));
    fs::remove_file(refusal_path).unwrap();
    let previous_clock = ctx.now_ms;
    ctx.now_ms = 2_100_000_000_000;
    let (_, expired) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(
        expired["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["provider"] == "codex"),
        "A renewable saved identity remains selectable while metadata refuses expired bytes"
    );
    ctx.now_ms = previous_clock;
    fs::write(&rotation, "1").unwrap();
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(value["models"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["provider"] != "codex"));
    fs::remove_file(rotation).unwrap();
    assert_eq!(fs::read_to_string(source.join("auth.json")).unwrap(), "rotated source");
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(
        value["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["provider"] != "codex"),
        "An invalid source must not admit pinned models from a CLI status claim"
    );
}
#[test]
fn fn2_accounts_models_cache_memory_retirement_and_startup_snapshot_remain_descriptive() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    let service = ModelsService::new();
    let (_, first) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(first["servedFrom"], "compute");
    assert_eq!(first["revalidating"], false);
    let generation = first["catalogGeneration"].clone();
    let requests = transport.requests.lock().unwrap().len();
    *transport.answer.lock().unwrap() = json!({"data":[{"id":"replacement"}]});
    let (_, cached) = call(&service, &ctx, "models", &[]);
    assert_eq!(cached["servedFrom"], "memory");
    assert_eq!(cached["catalogGeneration"], generation);
    assert_eq!(transport.requests.lock().unwrap().len(), requests);
    let path = root.path().join("settings.json");
    let mut preferences: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    preferences["terminal"] = json!({"fontFamily":"Changed without model authority"});
    fs::write(&path, serde_json::to_vec(&preferences).unwrap()).unwrap();
    let (_, unchanged) = call(&service, &ctx, "models", &[]);
    assert_eq!(unchanged["servedFrom"], "memory");
    assert_eq!(transport.requests.lock().unwrap().len(), requests);
    service.invalidate();
    let (_, updated) = call(&service, &ctx, "models", &[]);
    assert_eq!(updated["servedFrom"], "compute");
    assert_ne!(updated["catalogGeneration"], generation);
    assert!(updated["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "lmstudio:replacement"));
    let snapshot: Value =
        serde_json::from_slice(&fs::read(root.path().join("models-route-snapshot.json")).unwrap())
            .unwrap();
    assert_eq!(
        snapshot["schema"],
        "codevalanche.desktop.models-route-snapshot@1"
    );
    let next = ModelsService::new();
    let (_, startup) = call(&next, &ctx, "models", &[]);
    assert_eq!(startup["servedFrom"], "stale-snapshot");
    assert_eq!(startup["revalidating"], true);
}
#[test]
fn a_meta_key_offers_its_model_through_the_bundled_codex() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, transport) = context(root.path());
    ctx.env.insert("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(), root.path().display().to_string());
    let service = ModelsService::new();
    let declarations = service.shipped().unwrap();
    let mut settings = super::evidence::Settings::load(&ctx);
    assert!(settings.ready);
    settings.value["defaultModelId"] = json!("meta:muse-spark-1.3");
    let items = ["meta", "grok"].map(|driver| super::evidence::Observation {
        definition: json!({"id":driver,"kind":"remote_api"}),
        config: json!({"providerId":driver,"enabled":true}),
        runtime: json!({"connection":{"kind":"runnable","authMode":"api_key"},"capabilities":{"textChat":true}}),
        status: json!({"status":"ready","connection":"connected"}),
        effective_enabled: true,
        activation: "enabled".into(),
        discovered: vec![],
        native_discovery: None,
        catalog_evidence: None,
    });
    let proofs = BTreeMap::from([("codex".into(), json!({"harnessId":"codex","executable":true}))]);
    let answer = super::projection::models(&ctx, &settings, &items, declarations, false, None, Some(proofs));
    assert!(answer["connections"].as_array().unwrap().iter().any(|c| c["driverId"] == "meta"));
    for provider in ["grok", "meta"] {
        assert!(answer["models"].as_array().unwrap().iter().any(|m| {
            m["provider"] == provider && m["modelChoice"]["harnessId"] == "codex"
        }), "{provider}");
    }
    // The model the person saved is the one a new conversation starts with.
    assert_eq!(answer["selectedModelChoice"]["modelId"], "muse-spark-1.3");
    assert!(answer["defaultModelSubstitution"].is_null());
    assert!(transport.requests.lock().unwrap().is_empty());
}

/// One OpenRouter key is enough to start: its models are offered, each through
/// the Codex that ships with the app, with nothing else installed.
#[test]
fn an_openrouter_key_offers_its_models_through_the_bundled_codex() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, transport) = context(root.path());
    settings(root.path(), json!([{"providerId":"openrouter","enabled":true,"secretRef":{"secretName":"openrouter"}}]));
    ctx.env.insert("OPENROUTER_API_KEY".into(), "fixture-openrouter".into());
    let (_, answer) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    let offered = answer["models"].as_array().unwrap().iter().filter(|m| m["provider"] == "openrouter").collect::<Vec<_>>();
    assert!(offered.iter().any(|m| m["id"] == "openrouter:~z-ai/glm-latest:free"), "{answer}");
    for model in offered {
        assert_eq!(model["modelChoice"]["harnessId"], "codex", "{model}");
        assert_eq!(format!("openrouter:{}", model["modelChoice"]["modelId"].as_str().unwrap()), model["id"].as_str().unwrap());
        assert_eq!(model["modelSource"]["name"], "OpenRouter");
    }
    // Showing the list never sends the key anywhere.
    assert!(transport.requests.lock().unwrap().iter().all(|url| !url.contains("openrouter")));
}

#[test]
fn fn2_accounts_models_harness_binding_efforts_windows_and_hidden_catalog_are_preserved() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"moonshot","enabled":true,"secretRef":{"secretName":"moonshot"}},{"providerId":"anthropic","enabled":true,"secretRef":{"secretName":"anthropic"},"hiddenModelIds":["anthropic:claude-haiku-5-5"]}]),
    );
    ctx.env
        .insert("MOONSHOT_API_KEY".into(), "fixture-moonshot".into());
    ctx.env
        .insert("ANTHROPIC_API_KEY".into(), "fixture-anthropic".into());
    let service = ModelsService::new();
    let (_, v) = call(&service, &ctx, "models", &[("fresh", "1")]);
    let moonshot = v["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["provider"] == "moonshot")
        .unwrap();
    assert_eq!(moonshot["modelChoice"]["harnessId"], "claude-code");
    assert_eq!(moonshot["source"], "static-snapshot");
    assert!(moonshot["harnessAvailability"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["harnessId"] == "claude-code"));
    assert!(v["models"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["id"] != "anthropic:claude-haiku-5-5"));
    assert!(v["catalogModels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "anthropic:claude-haiku-5-5"));
    assert!(v["localEngineContextWindows"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["selectedModelId"] == moonshot["id"] && m["maxTokens"].as_u64().is_some()));
}
#[test]
fn fn2_accounts_models_claude_initialize_and_settings_own_efforts_and_ultracode() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"anthropic-cli","enabled":false,"activation":"auto"}]),
    );
    let home = root.path().join("claude-config");
    fs::create_dir(&home).unwrap();
    fs::write(home.join(".credentials.json"), "native fixture credentials").unwrap();
    ctx.env
        .insert("CLAUDE_CONFIG_DIR".into(), home.display().to_string());
    ctx.env.insert("FN2_CLI_MODE".into(), "claude".into());
    let declarations_count = root.path().join("claude-declarations-count");
    ctx.env.insert(
        "FN2_CLAUDE_DECLARATION_COUNT".into(),
        declarations_count.display().to_string(),
    );
    let source = root.path().join("fixture.rs");
    fs::write(&source, include_str!("fn2-accounts-fixture.rs")).unwrap();
    let executable = root.path().join(if cfg!(windows) {
        "fixture.exe"
    } else {
        "fixture"
    });
    let compiler = std::process::Command::new("rustup")
        .args(["run", "1.100.1", "rustc", "--edition=2021"])
        .arg(source)
        .arg("-o")
        .arg(&executable)
        .output()
        .unwrap();
    assert!(compiler.status.success());
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        executable.display().to_string(),
    );
    let service = ModelsService::new();
    let (_, v) = call(&service, &ctx, "models", &[("fresh", "1")]);
    let models = v["models"].as_array().unwrap();
    let haiku = models
        .iter()
        .find(|m| m["id"] == "claude:claude-haiku-5-5")
        .unwrap();
    assert_eq!(haiku["reasoningEfforts"], json!([]));
    let opus = models
        .iter()
        .find(|m| m["id"] == "claude:claude-opus-5-5")
        .unwrap();
    assert_eq!(
        opus["reasoningEfforts"],
        json!(["xhigh", "max", "ultracode"])
    );
    assert_eq!(opus["defaultReasoningEffort"], Value::Null);
    assert_eq!(opus["connections"][0]["profileId"], "default");
    assert!(v["storedOnlyModels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "claude:opus"));
    assert!(models.iter().all(|m| m["id"] != "claude:opus"));
    let declarations: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/models/shipped-catalog.json"
    )))
    .unwrap();
    let _ = super::native::claude_declarations(&ctx, declarations["models"].as_array().unwrap())
        .unwrap();
    assert_eq!(
        fs::read_to_string(&declarations_count).unwrap(),
        "1",
        "Repeated composer reads share the original five minute Claude declaration attempt gate"
    );
    let mut latest = declarations["models"].as_array().unwrap().clone();
    latest
        .iter_mut()
        .find(|model| model["id"] == "claude:claude-haiku-5-5")
        .unwrap()["label"] = json!("New signed label");
    let projected = super::native::claude_declarations(&ctx, &latest).unwrap();
    assert_eq!(projected.iter().find(|model|model["id"]=="claude:claude-haiku-5-5").unwrap()["label"],"New signed label","The cache holds native declarations, while current signed descriptive metadata is projected on every read");
    ctx.now_ms += 300_001;
    ctx.env
        .insert("FN2_CLAUDE_DECLARATION_FAIL".into(), "1".into());
    let retained =
        super::native::claude_declarations(&ctx, declarations["models"].as_array().unwrap());
    assert!(
        retained.is_ok(),
        "A transient declaration failure keeps the same credential's last observed declaration"
    );
    assert!(retained
        .unwrap()
        .iter()
        .any(|model| model["id"] == "claude:claude-opus-5-5"
            && model["reasoningEfforts"]
                .as_array()
                .is_some_and(|efforts| efforts.iter().any(|e| e == "ultracode"))));
    let _ = super::native::claude_declarations(&ctx, declarations["models"].as_array().unwrap());
    assert_eq!(fs::read_to_string(&declarations_count).unwrap(), "2");
}
#[test]
fn fn2_accounts_models_real_native_transport_observes_loopback_models() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true,"baseUrlOverride":format!("http://{address}/v1")}]),
    );
    ctx.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
    let server = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut seen = Vec::new();
        while seen.len() < 2 {
            assert!(Instant::now() < deadline);
            if let Ok((mut stream, _)) = listener.accept() {
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                let mut request = [0; 4096];
                let n = stream.read(&mut request).unwrap();
                let line = String::from_utf8_lossy(&request[..n])
                    .lines()
                    .next()
                    .unwrap()
                    .to_string();
                let body = if line.starts_with("GET /v1/models ") {
                    r#"{"data":[{"id":"actual-loopback-model"}]}"#
                } else {
                    assert!(line.starts_with("GET /api/v0/models "));
                    r#"{"data":[]}"#
                };
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
                seen.push(line);
            } else {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        seen
    });
    let (_, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    let seen = server.join().unwrap();
    assert_eq!(seen.len(), 2);
    assert!(value["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|model| model["id"] == "lmstudio:actual-loopback-model"));
}
#[test]
#[cfg(feature = "local-ai")]
fn fn2_accounts_models_managed_registry_uses_in_process_engine_owner() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"creator-local","enabled":true},{"providerId":"ollama","enabled":false},{"providerId":"lmstudio","enabled":false},{"providerId":"openai-compatible-local","enabled":false}]),
    );
    let source = root.path().join("native.gguf");
    let mut bytes = b"GGUF".to_vec();
    bytes.extend(3u32.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    fs::write(&source, bytes).unwrap();
    let record = codevalanche_engine_control::registry::registry_import_file(
        &root.path().join("codevalanche-models"),
        &source,
        Some("Native registry"),
        None,
    )
    .unwrap();
    let service = ModelsService::new();
    let (_, v) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(v["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == record.model_id));
    assert!(transport.requests.lock().unwrap().is_empty());
    assert!(v["localEngineContextWindows"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["selectedModelId"] == record.model_id));
}
/// 1.1.55, owner report 11 Nov 2026: "I tried to use a local model and it is
/// not in the model list at all." A model downloaded from the catalog (or from
/// Browse) is a store receipt, `<store>/<id>/model.json` beside its artifact,
/// and never a registry record. The model list read the registry alone, so
/// Settings showed the model as installed while the list offered no local
/// model and called the saved default "not available right now".
#[cfg(feature = "local-ai")]
fn catalog_download(root: &std::path::Path) -> std::path::PathBuf {
    let directory = root.join("codevalanche-models").join("codevalanche-local-gemma4-26b-a4b");
    fs::create_dir_all(&directory).unwrap();
    let mut bytes = b"GGUF".to_vec();
    bytes.extend(3u32.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    fs::write(directory.join("gemma-4-26B_q4_0-it.gguf"), &bytes).unwrap();
    fs::write(directory.join("model.json"), serde_json::to_vec(&json!({"downloadedAt":"2026-08-28T17:09:48.625Z","file":"gemma-4-26B_q4_0-it.gguf","label":"Gemma 4 26B-A4B","modelId":"creator-local:gemma4:26b-a4b","quant":"Q4_0","repo":"google/gemma-4-26B-A4B-it-qat-q4_0-gguf","sha256":"3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d","sizeBytes":bytes.len(),"tag":"gemma4:26b-a4b"})).unwrap()).unwrap();
    directory
}
#[test]
#[cfg(feature = "local-ai")]
fn fn2_accounts_models_offers_a_catalog_download_the_registry_never_recorded() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    fs::write(root.path().join("settings.json"),serde_json::to_vec(&json!({"schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":"creator-local:gemma4:26b-a4b","providers":[{"providerId":"creator-local","enabled":true},{"providerId":"ollama","enabled":false},{"providerId":"lmstudio","enabled":false},{"providerId":"openai-compatible-local","enabled":false}]})).unwrap()).unwrap();
    let empty = super::evidence::generation(&ctx);
    let directory = catalog_download(root.path());
    // The store holds a receipt and no registry record: the case the list missed.
    assert!(codevalanche_engine_control::registry::registry_list(&root.path().join("codevalanche-models")).is_empty());
    let (_, v) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    let offered = v["models"].as_array().unwrap().iter().find(|m| m["id"] == "creator-local:gemma4:26b-a4b").expect("the installed catalog model is in the model list");
    assert_eq!(offered["label"], "Gemma 4 26B-A4B");
    assert_eq!(offered["provider"], "creator-local");
    assert_eq!(offered["providerStatus"], "ready");
    // The saved default is this model: it is the default, not "not available right now".
    assert_eq!(v["defaultModelId"], "creator-local:gemma4:26b-a4b");
    assert!(v["defaultModelSubstitution"].is_null());
    // Read from this profile's store, never from a network or loopback request.
    assert!(transport.requests.lock().unwrap().is_empty());
    // The list and Settings read the same installed rows.
    assert_eq!(crate::local_ai::installed_tags(&ctx), vec!["gemma4:26b-a4b".to_string()]);
    assert_eq!(crate::local_ai::installed_models(&ctx).iter().map(|m| m.tag.clone()).collect::<Vec<_>>(), crate::local_ai::installed_tags(&ctx));
    // Installing or removing a receipt is a different answer (the cache key reads it).
    let installed = super::evidence::generation(&ctx);
    assert_ne!(empty, installed);
    fs::remove_dir_all(&directory).unwrap();
    assert_eq!(super::evidence::generation(&ctx), empty);
    let (_, v) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    assert!(!v["models"].as_array().unwrap().iter().any(|m| m["provider"] == "creator-local"));
}
/// 14 Dec 2026 (1.1.84): Maintainer attached a picture for Qwen4, which was
/// downloaded with its vision adapter and reads images, and the composer still
/// warned that the local model cannot see them. The list now says which local
/// models read images; one without the adapter says nothing.
#[test]
#[cfg(feature = "local-ai")]
fn fn2_accounts_models_marks_a_local_model_with_its_vision_adapter_as_seeing_images() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _transport) = context(root.path());
    fs::write(root.path().join("settings.json"),serde_json::to_vec(&json!({"schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":null,"providers":[{"providerId":"creator-local","enabled":true},{"providerId":"ollama","enabled":false}]})).unwrap()).unwrap();
    let directory = catalog_download(root.path());
    let offered = |ctx: &_| {
        let (_, v) = call(&ModelsService::new(), ctx, "models", &[("fresh", "1")]);
        v["models"].as_array().unwrap().iter().find(|m| m["id"] == "creator-local:gemma4:26b-a4b").cloned().expect("the installed model is listed")
    };
    assert!(offered(&ctx).get("seesImages").is_none(), "without an adapter the row claims nothing");

    let adapter = vec![5u8; 32];
    fs::write(directory.join("gemma-4-26B-it-mmproj.gguf"), &adapter).unwrap();
    let mut receipt: Value = serde_json::from_slice(&fs::read(directory.join("model.json")).unwrap()).unwrap();
    let weights = receipt["sizeBytes"].as_u64().unwrap();
    receipt["splitParts"] = json!([{"file":"gemma-4-26B-it-mmproj.gguf","sizeBytes":adapter.len(),"sha256":"a".repeat(64)}]);
    receipt["totalSizeBytes"] = json!(weights + adapter.len() as u64);
    fs::write(directory.join("model.json"), serde_json::to_vec(&receipt).unwrap()).unwrap();
    assert!(crate::local_ai::installed_models(&ctx).iter().all(|m| m.sees_images));
    assert_eq!(offered(&ctx)["seesImages"], true);
}
#[test]
#[cfg(feature = "local-ai")]
fn fn2_accounts_models_lists_a_receipt_and_a_registry_install_once_each() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _) = context(root.path());
    settings(root.path(), json!([{"providerId":"creator-local","enabled":true}]));
    catalog_download(root.path());
    let source = root.path().join("native.gguf");
    let mut bytes = b"GGUF".to_vec();
    bytes.extend(3u32.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    bytes.extend(0u64.to_le_bytes());
    fs::write(&source, bytes).unwrap();
    let record = codevalanche_engine_control::registry::registry_import_file(&root.path().join("codevalanche-models"), &source, Some("Native registry"), None).unwrap();
    let (_, v) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    let mut local = v["models"].as_array().unwrap().iter().filter(|m| m["provider"] == "creator-local").map(|m| m["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    local.sort();
    let mut expected = vec!["creator-local:gemma4:26b-a4b".to_string(), record.model_id.clone()];
    expected.sort();
    assert_eq!(local, expected);
    let mut tags = crate::local_ai::installed_tags(&ctx);
    tags.sort();
    assert_eq!(crate::local_ai::installed_models(&ctx).iter().map(|m| m.tag.clone()).collect::<Vec<_>>(), tags);
}
#[test]
#[cfg(feature = "local-ai")]
fn fn2_accounts_models_startup_snapshot_forgets_a_local_model_that_was_removed() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _) = context(root.path());
    settings(root.path(), json!([{"providerId":"creator-local","enabled":true}]));
    let directory = catalog_download(root.path());
    let offers = |v: &Value| v["models"].as_array().unwrap().iter().any(|m| m["id"] == "creator-local:gemma4:26b-a4b");
    let (_, installed) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    assert!(offers(&installed));
    fs::remove_dir_all(&directory).unwrap();
    let (_, removed) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    assert!(!offers(&removed), "the fresh answer has no local model");
    assert!(removed["providerCatalogs"].as_array().unwrap().iter().any(|c| c["providerId"] == "creator-local" && c["state"] == "fresh"), "Codevalanche Local answered: it has no models");
    // The next start shows the saved answer first: the removed model is not in it.
    let snapshot: Value = serde_json::from_slice(&fs::read(root.path().join("models-route-snapshot.json")).unwrap()).unwrap();
    assert!(!offers(&snapshot["payload"]), "the saved answer does not keep a model its provider no longer has");
    let (_, startup) = call(&ModelsService::new(), &ctx, "models", &[]);
    assert_eq!(startup["servedFrom"], "stale-snapshot");
    assert!(!offers(&startup), "a removed local model is not offered at the next start");
}
#[test]
fn fn2_accounts_models_zcode_installation_and_config_refusals_are_live() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"zai-plan","activation":"auto","enabled":true}]),
    );
    let service = ModelsService::new();
    let row = |v: Value| {
        v["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["providerId"] == "zai-plan")
            .unwrap()
            .clone()
    };
    assert_eq!(
        row(call(&service, &ctx, "providers/status", &[]).1)["connection"]["kind"],
        "not-installed"
    );
    let bundle = root.path().join("zcode.cjs");
    fs::write(&bundle, "/* official CLI fixture */").unwrap();
    let config = root.path().join("provider-config.json");
    ctx.env.insert(
        "CODEVALANCHE_ZCODE_CLI_PATH".into(),
        bundle.display().to_string(),
    );
    ctx.env.insert(
        "CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH".into(),
        config.display().to_string(),
    );
    assert_eq!(
        row(call(&service, &ctx, "providers/status", &[]).1)["connection"]["kind"],
        "needs-auth"
    );
    fs::write(&config, "{torn").unwrap();
    assert_eq!(
        row(call(&service, &ctx, "providers/status", &[]).1)["connection"]["kind"],
        "checking"
    );
    fs::write(&config, "{}").unwrap();
    assert_eq!(
        row(call(&service, &ctx, "providers/status", &[]).1)["connection"]["error"]["code"],
        "provider_config_invalid"
    );
}
fn zcode_vendor_fixture(root: &tempfile::TempDir) -> (Context, std::path::PathBuf, std::path::PathBuf) {
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"zai-plan","activation":"auto","enabled":true}]),
    );
    let resources = root.path().join("vendor/resources");
    let bundle = resources.join("glm/zcode.cjs");
    let builtin = resources.join("config/provider/zcode-builtin.json");
    fs::create_dir_all(bundle.parent().unwrap()).unwrap();
    fs::create_dir_all(builtin.parent().unwrap()).unwrap();
    fs::write(&bundle, "/* official fixture */").unwrap();
    let config = root.path().join("zcode-config.json");
    fs::write(&config,serde_json::to_vec(&json!({"provider":{"builtin:zai-coding-plan":{"enabled":true,"kind":"anthropic","source":"custom","options":{"baseURL":"https://api.z.ai/api/anthropic","apiKeyRequired":true,"apiKey":"fixture-plan-secret"}}}})).unwrap()).unwrap();
    let source = root.path().join("fixture.rs");
    fs::write(&source, include_str!("fn2-accounts-fixture.rs")).unwrap();
    // The person's own node on PATH (ZCode's own runtime is absent here):
    // the desktop names no Node of its own for ZCode.
    let bin = root.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    let executable = bin.join(if cfg!(windows) { "node.exe" } else { "node" });
    let compiler = std::process::Command::new("rustup")
        .args(["run", "1.100.1", "rustc", "--edition=2021"])
        .arg(source)
        .arg("-o")
        .arg(&executable)
        .output()
        .unwrap();
    assert!(compiler.status.success());
    ctx.env.insert("PATH".into(), bin.display().to_string());
    ctx.env.insert(
        "CODEVALANCHE_ZCODE_CLI_PATH".into(),
        bundle.display().to_string(),
    );
    ctx.env.insert(
        "CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH".into(),
        config.display().to_string(),
    );
    ctx.env.insert(
        "FN2_ZCODE_TRACE".into(),
        root.path().join("zcode-trace").display().to_string(),
    );
    (ctx, config, builtin)
}

#[test]
fn fn2_accounts_models_zcode_missing_builtin_never_launches_or_offers_models() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _, builtin) = zcode_vendor_fixture(&root);
    let trace = root.path().join("zcode-trace");
    assert_eq!(super::zcode::installation(&ctx)["ready"], true);
    assert!(!builtin.try_exists().unwrap());
    let (runtime, extra, _) = super::zcode::observe_catalog(&ctx);
    assert_eq!(runtime["status"], "unavailable");
    assert_eq!(runtime["connection"]["kind"], "unavailable");
    assert_eq!(runtime["connection"]["error"]["code"], "protocol_probe_failed");
    assert_eq!(runtime["capabilities"]["textChat"], false);
    assert!(extra.is_empty());
    let (_, catalog) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    assert!(catalog["models"].as_array().unwrap().iter().all(|m| m["provider"] != "zai-plan"));
    assert!(!trace.try_exists().unwrap());

    // The same executable must work once its builtin configuration is present.
    fs::write(&builtin, "{}").unwrap();
    assert_eq!(super::zcode::observe(&ctx)["status"], "ready");
    let personal = std::path::PathBuf::from(fs::read_to_string(trace).unwrap());
    assert!(personal.starts_with(root.path().join(".native-zcode-metadata")));
    assert!(personal.ends_with("home/.zcode/v2/provider_config.json"));
    assert!(!personal.try_exists().unwrap());
}

#[test]
fn fn2_accounts_models_zcode_native_vendor_catalog_seals_credential_scope() {
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, config, builtin) = zcode_vendor_fixture(&root);
    fs::write(&builtin, "{}").unwrap();
    let service = ModelsService::new();
    let row = |v: Value| {
        v["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["providerId"] == "zai-plan")
            .unwrap()
            .clone()
    };
    let value = row(call(&service, &ctx, "providers/status", &[]).1);
    assert_eq!(value["status"], "ready");
    assert!(!serde_json::to_string(&value)
        .unwrap()
        .contains("fixture-plan-secret"));
    let original = fs::read(&config).unwrap();
    let (_, catalog) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(catalog["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["provider"] == "zai-plan"));
    fs::write(&config, "{}").unwrap();
    let (_, catalog) = call(&service, &ctx, "models", &[]);
    assert!(catalog["models"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["provider"] != "zai-plan"));
    fs::write(&config, original).unwrap();
    ctx.env.insert("FN2_ZCODE_MISMATCH".into(), "1".into());
    assert_eq!(
        row(call(&service, &ctx, "providers/status", &[]).1)["connection"]["kind"],
        "needs-scope"
    );
    ctx.env.remove("FN2_ZCODE_MISMATCH");
    ctx.env.insert(
        "FN2_ZCODE_ROTATE_CONFIG".into(),
        config.display().to_string(),
    );
    assert_ne!(
        row(call(&service, &ctx, "providers/status", &[]).1)["status"],
        "ready"
    );
    assert!(fs::read(&config).unwrap() == b"{rotated");
}
#[test]
fn fn2_accounts_models_signed_catalog_verifies_signature_revision_and_live_kill_switch() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"moonshot","enabled":true,"secretRef":{"secretName":"moonshot"}}]),
    );
    ctx.env
        .insert("MOONSHOT_API_KEY".into(), "fixture-moonshot".into());
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(),
        "1.0.0".into(),
    );
    let key = Ed25519KeyPair::from_pkcs8(
        Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
            .unwrap()
            .as_ref(),
    )
    .unwrap();
    ctx.env.insert(
        "FN2_MODEL_CATALOG_PUBLIC_KEY".into(),
        STANDARD.encode(key.public_key().as_ref()),
    );
    let directory = root.path().join("model-catalog");
    fs::create_dir(&directory).unwrap();
    let publish = |revision: u64, label: &str| {
        let bytes=serde_json::to_vec(&json!({"schema":"codevalanche.model-catalog@1","revision":revision,"generatedAt":"2026-10-28T00:00:00Z","models":[{"id":"moonshot:kimi-k3","provider":"moonshot","label":label,"contextWindowTokens":1_111_111},{"id":"moonshot:kimi-fixture-next","provider":"moonshot","label":"New signed model","reasoningEfforts":["high"],"defaultReasoningEffort":"high"},{"id":"moonshot:too-new","provider":"moonshot","label":"Not for this app","minAppVersion":"99.0.0"}]})).unwrap();
        let mut message = b"codevalanche.model-catalog@1\n".to_vec();
        message.extend(&bytes);
        fs::write(directory.join("accepted.json"), bytes).unwrap();
        fs::write(
            directory.join("accepted.sig"),
            STANDARD.encode(key.sign(&message).as_ref()),
        )
        .unwrap();
    };
    publish(2, "Signed model label");
    let service = ModelsService::new();
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(
        value["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "moonshot:kimi-k3")
            .unwrap()["label"],
        "Signed model label"
    );
    assert!(value["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "moonshot:kimi-fixture-next"));
    assert!(value["models"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["id"] != "moonshot:too-new"));
    publish(1, "Rolled back");
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(
        value["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "moonshot:kimi-k3")
            .unwrap()["label"],
        "Signed model label"
    );
    fs::write(directory.join("accepted.sig"), "tampered").unwrap();
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(
        value["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "moonshot:kimi-k3")
            .unwrap()["label"],
        "Signed model label"
    );
    fs::write(root.path().join("remote-kill-switch.json"),serde_json::to_vec(&json!({"schema":"codevalanche.remote-kill-switch@1","features":{"remoteModelCatalog":{"disabled":true,"issuedAtMs":ctx.now_ms}}})).unwrap()).unwrap();
    let (_, value) = call(&service, &ctx, "models", &[]);
    assert_eq!(
        value["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "moonshot:kimi-k3")
            .unwrap()["label"],
        "Kimi K3"
    );
}
#[test]
fn fn2_accounts_models_signed_catalog_refresh_is_native_bounded_and_six_hour_single_flight() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    struct CatalogTransport {
        bytes: Vec<u8>,
        signature: Vec<u8>,
        requests: Mutex<Vec<String>>,
    }
    impl HttpTransport for CatalogTransport {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            assert_eq!(request.purpose, "artifact_download");
            assert!(request.timeout_ms <= 15_000);
            self.requests.lock().unwrap().push(request.url.clone());
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: if request.url.ends_with(".sig") {
                    self.signature.clone()
                } else {
                    self.bytes.clone()
                },
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"moonshot","enabled":true,"secretRef":{"secretName":"moonshot"}},{"providerId":"ollama","enabled":false},{"providerId":"lmstudio","enabled":false},{"providerId":"openai-compatible-local","enabled":false}]),
    );
    ctx.env
        .insert("MOONSHOT_API_KEY".into(), "fixture-moonshot".into());
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(),
        "1.0.0".into(),
    );
    let key = Ed25519KeyPair::from_pkcs8(
        Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
            .unwrap()
            .as_ref(),
    )
    .unwrap();
    ctx.env.insert(
        "FN2_MODEL_CATALOG_PUBLIC_KEY".into(),
        STANDARD.encode(key.public_key().as_ref()),
    );
    let bytes=serde_json::to_vec(&json!({"schema":"codevalanche.model-catalog@1","revision":1,"generatedAt":"2026-10-28T00:00:00Z","models":[{"id":"moonshot:kimi-k3","provider":"moonshot","label":"Refreshed native catalog"}]})).unwrap();
    let mut message = b"codevalanche.model-catalog@1\n".to_vec();
    message.extend(&bytes);
    let transport = Arc::new(CatalogTransport {
        bytes,
        signature: STANDARD.encode(key.sign(&message).as_ref()).into_bytes(),
        requests: Mutex::new(Vec::new()),
    });
    ctx.transport = transport.clone();
    let service = ModelsService::new();
    let _ = call(&service, &ctx, "models", &[("fresh", "1")]);
    eventually("The native signed refresh must replace the descriptive catalog asynchronously", || {
        let (_, value) = call(&service, &ctx, "models", &[]);
        let refreshed = value["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["label"] == "Refreshed native catalog");
        refreshed.then_some(())
    });
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
    let _ = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
    assert!(root.path().join("model-catalog/accepted.sig").is_file());
}

#[test]
fn fn2_accounts_models_inventory_startup_snapshot_is_descriptive_then_replaced() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _) = context(root.path());
    settings(root.path(), json!([]));
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    let snapshot = json!({"schema":"codevalanche.desktop.runtime-inventory@2","observedAt":crate::accounts::iso(ctx.now_ms-5000),"freshness":{"source":"observed","ageMs":0,"ttlMs":60000},"settings":{"source":"file","state":"file","authority":{"declared":true,"ready":true,"state":"settings_file","error":null}},"providers":[oracle["inventoryLocal"].clone()]});
    let path = root.path().join("runtime-inventory-cache.json");
    fs::write(&path, serde_json::to_vec_pretty(&snapshot).unwrap()).unwrap();
    let service = ModelsService::new();
    let (_, value) = call(&service, &ctx, "providers/inventory", &[]);
    assert_eq!(value["inventory"]["freshness"]["source"], "startup_cache");
    assert_eq!(value["inventory"]["freshness"]["ageMs"], 5000);
    let mut expected: Vec<_> = oracle["shippedDefaults"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["providerId"].as_str().unwrap())
        .collect();
    expected.push("ollama");
    expected.sort_unstable();
    let value = eventually("The startup inventory is never replaced", || {
        let (_, value) = call(&service, &ctx, "providers/inventory", &[]);
        (value["inventory"]["freshness"]["source"] == "observed").then_some(value)
    });
    let mut actual: Vec<_> = value["inventory"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["providerId"].as_str().unwrap())
        .collect();
    actual.sort_unstable();
    assert_eq!(actual, expected);
}

#[test]
#[cfg(feature = "qualification")]
fn fn2_accounts_models_composition_reuses_live_inventory_qualification() {
    let root = tempfile::tempdir().unwrap();
    let (ctx_base, _) = context(root.path());
    let mut ctx = ctx_base;
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    let source = root.path().join("fixture.rs");
    fs::write(&source, include_str!("fn2-accounts-fixture.rs")).unwrap();
    let executable = root.path().join(if cfg!(windows) {
        "fixture.exe"
    } else {
        "fixture"
    });
    let compiler = std::process::Command::new("rustup")
        .args(["run", "1.100.1", "rustc", "--edition=2021"])
        .arg(source)
        .arg("-o")
        .arg(&executable)
        .output()
        .unwrap();
    assert!(compiler.status.success());
    fs::write(root.path().join("count-version-probes"), "enabled").unwrap();
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        executable.display().to_string(),
    );
    let service = ModelsService::new();
    let _ = call(&service, &ctx, "providers/inventory", &[("fresh", "1")]);
    assert_eq!(
        fs::read_to_string(root.path().join("version-probe-count")).unwrap(),
        "1"
    );
    let _ = call(&service, &ctx, "models", &[]);
    let _ = call(&service, &ctx, "providers/status", &[]);
    assert_eq!(
        fs::read_to_string(root.path().join("version-probe-count")).unwrap(),
        "1"
    );
}
#[test]
fn fn2_accounts_models_catalog_signature_never_normalizes_nel_or_bom() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    let key = Ed25519KeyPair::from_pkcs8(
        Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
            .unwrap()
            .as_ref(),
    )
    .unwrap();
    ctx.env.insert(
        "FN2_MODEL_CATALOG_PUBLIC_KEY".into(),
        STANDARD.encode(key.public_key().as_ref()),
    );
    let directory = root.path().join("model-catalog");
    fs::create_dir(&directory).unwrap();
    let bytes=serde_json::to_vec(&json!({"schema":"codevalanche.model-catalog@1","revision":1,"generatedAt":"2026-10-28T00:00:00Z","models":[]})).unwrap();
    let mut message = b"codevalanche.model-catalog@1\n".to_vec();
    message.extend(&bytes);
    fs::write(directory.join("accepted.json"), bytes).unwrap();
    let signature = STANDARD.encode(key.sign(&message).as_ref());
    let declarations: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/models/shipped-catalog.json"
    )))
    .unwrap();
    for prefix in ['\u{85}', '\u{feff}'] {
        fs::write(
            directory.join("accepted.sig"),
            format!("{prefix}{signature}"),
        )
        .unwrap();
        assert!(
            super::catalog::read(&ctx, declarations["providers"].as_array().unwrap()).is_none()
        );
    }
}
#[test]
fn fn2_accounts_models_catalog_signature_preserves_allowed_unicode_outer_space() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    let key = Ed25519KeyPair::from_pkcs8(
        Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
            .unwrap()
            .as_ref(),
    )
    .unwrap();
    ctx.env.insert(
        "FN2_MODEL_CATALOG_PUBLIC_KEY".into(),
        STANDARD.encode(key.public_key().as_ref()),
    );
    let directory = root.path().join("model-catalog");
    fs::create_dir(&directory).unwrap();
    let bytes=serde_json::to_vec(&json!({"schema":"codevalanche.model-catalog@1","revision":1,"generatedAt":"2026-10-28T00:00:00Z","models":[]})).unwrap();
    let mut message = b"codevalanche.model-catalog@1\n".to_vec();
    message.extend(&bytes);
    fs::write(directory.join("accepted.json"), bytes).unwrap();
    let signature = STANDARD.encode(key.sign(&message).as_ref());
    fs::write(
        directory.join("accepted.sig"),
        format!("\u{2000}{signature}\u{2000}"),
    )
    .unwrap();
    let declarations: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/models/shipped-catalog.json"
    )))
    .unwrap();
    assert!(super::catalog::read(&ctx, declarations["providers"].as_array().unwrap()).is_some());
}
#[test]
fn fn2_accounts_models_compute_rotation_remains_revalidating_and_does_not_persist() {
    struct RotatingTransport {
        path: std::path::PathBuf,
        // The settings change during the first read only. Written again during a
        // later one, even with the same content, they are a change the app reports.
        changed: std::sync::Once,
    }
    impl HttpTransport for RotatingTransport {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.changed.call_once(|| settings(
                self.path.parent().unwrap(),
                json!([{"providerId":"lmstudio","enabled":false}]),
            ));
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: serde_json::to_vec(&json!({"data":[{"id":"old-proof"}]})).unwrap(),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    ctx.transport = Arc::new(RotatingTransport {
        path: root.path().join("settings.json"),
        changed: std::sync::Once::new(),
    });
    let service = ModelsService::new();
    let (_, value) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(value["revalidating"],true,"A retired computation must ask readers to revalidate rather than become a terminal empty catalog");
    assert!(value["models"].as_array().unwrap().is_empty());
    assert!(!root.path().join("models-route-snapshot.json").exists());
    settled(&service, &ctx, &[]);
}
#[test]
fn fn2_accounts_models_boot_fresh_cancels_parked_revalidation() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    // Isolate LM Studio from the second local endpoint enabled by shipped defaults.
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true},{"providerId":"ollama","enabled":false},{"providerId":"openai-compatible-local","enabled":false}]),
    );
    earlier_session(&ctx, &transport);
    let service = ModelsService::new();
    let (_, parked) = call(
        &service,
        &ctx,
        "models",
        &[("selected", "lmstudio:fixture-model")],
    );
    assert_eq!(parked["servedFrom"], "stale-snapshot");
    let (_, fresh) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(fresh["servedFrom"], "compute");
    service.mark_studio_interactive();
    std::thread::sleep(std::time::Duration::from_millis(100));
    assert_eq!(
        transport.requests.lock().unwrap().len(),
        3,
        "One foreground discovery, optional context read and exact inventory retire parked work"
    );
}
#[test]
fn fn2_accounts_models_boot_deferral_expires_at_native_ceiling() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    earlier_session(&ctx, &transport);
    let service = ModelsService::new();
    service
        .boot
        .ceiling_ms
        .store(40, std::sync::atomic::Ordering::Release);
    let _ = call(
        &service,
        &ctx,
        "models",
        &[("selected", "lmstudio:fixture-model")],
    );
    eventually("Boot deferral must have a finite native ceiling", || {
        (!transport.requests.lock().unwrap().is_empty()).then_some(())
    });
}
#[test]
fn fn2_accounts_models_boot_snapshot_waits_for_native_interactive_signal() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    earlier_session(&ctx, &transport);
    *transport.answer.lock().unwrap() = json!({"data":[{"id":"after-interactive"}]});
    let service = ModelsService::new();
    let (_, snapshot) = call(
        &service,
        &ctx,
        "models",
        &[("selected", "lmstudio:fixture-model")],
    );
    assert_eq!(snapshot["servedFrom"], "stale-snapshot");
    std::thread::sleep(std::time::Duration::from_millis(100));
    assert!(
        transport.requests.lock().unwrap().is_empty(),
        "A snapshot that serves this selection must defer discovery until the shell is interactive"
    );
    service.mark_studio_interactive();
    let value = eventually("The new list never arrives", || {
        let (_, value) = call(
            &service,
            &ctx,
            "models",
            &[("selected", "lmstudio:fixture-model")],
        );
        let arrived = value["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == "lmstudio:after-interactive");
        arrived.then_some(value)
    });
    assert_eq!(value["revalidating"], false);
}
#[test]
fn fn2_accounts_models_boot_bypasses_defer_for_selection_missing_from_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, transport) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    earlier_session(&ctx, &transport);
    *transport.answer.lock().unwrap() = json!({"data":[{"id":"selected-new"}]});
    let service = ModelsService::new();
    let _ = call(
        &service,
        &ctx,
        "models",
        &[("selected", "lmstudio:selected-new")],
    );
    eventually("A reader whose selection was lost must discover immediately", || {
        (!transport.requests.lock().unwrap().is_empty()).then_some(())
    });
}
#[test]
fn fn2_accounts_models_discovers_lmstudio_and_keeps_ollama_outside_settings_disabled() {
    struct LocalCatalogs {
        running: bool,
        requests: Mutex<Vec<String>>,
    }
    impl HttpTransport for LocalCatalogs {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.requests.lock().unwrap().push(request.url.clone());
            let body = match (self.running, request.method.as_str(), request.url.as_str()) {
                (true, "GET", "http://127.0.0.1:1234/v1/models") => {
                    json!({"data":[{"id":"studio-fixture"}]})
                }
                (true, "GET", "http://127.0.0.1:19080/v1/models") => {
                    json!({"data":[{"id":"configured-fixture"}]})
                }
                _ => return Err(TransportError::Upstream),
            };
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: serde_json::to_vec(&body).unwrap(),
            })
        }
    }

    for running in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (mut ctx, _) = context(root.path());
        let transport = Arc::new(LocalCatalogs {
            running,
            requests: Mutex::new(Vec::new()),
        });
        ctx.transport = transport.clone();
        let (status, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
        assert_eq!(status, 200);
        let catalog = value["catalogModels"].as_array().unwrap();
        let provider_catalogs = value["providerCatalogs"].as_array().unwrap();
        let lmstudio_evidence = provider_catalogs
            .iter()
            .find(|row| row["providerId"] == "lmstudio")
            .expect("an LM Studio catalog observation");
        assert_eq!(lmstudio_evidence["state"], if running { "fresh" } else { "error" });
        assert_eq!(lmstudio_evidence["modelCount"], usize::from(running));
        assert_eq!(
            catalog.iter().filter(|row| row["provider"] == "lmstudio").count(),
            usize::from(running),
            "LM Studio's full catalog, including IDs outside the fixtures"
        );
        assert!(provider_catalogs.iter().all(|row| row["providerId"] != "ollama"));
        let advertised = |id| {
            catalog.iter().find(|model| model["id"] == id)
        };
        let lmstudio = advertised("lmstudio:studio-fixture");
        assert_eq!(lmstudio.is_some(), running);
        if let Some(lmstudio) = lmstudio {
            assert_eq!(lmstudio["provider"], "lmstudio");
            assert_eq!(lmstudio["modelSource"], json!({"kind":"local","name":"LM Studio"}));
        }
        assert!(catalog.iter().all(|model| model["provider"] != "ollama"));
        assert!(value["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|model| model["provider"] != "ollama"));
        let requests = transport.requests.lock().unwrap();
        assert!(requests.iter().any(|url| url == "http://127.0.0.1:1234/v1/models"));
        assert!(requests.iter().all(|url| !url.contains(":11434/")));
        assert!(!root.path().join("settings.json").exists());
    }

    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(root.path(), json!([
        {"providerId":"openai-compatible-local","enabled":true,"baseUrlOverride":"http://127.0.0.1:19080/v1"},
        {"providerId":"ollama","enabled":true}
    ]));
    let transport = Arc::new(LocalCatalogs {
        running: true,
        requests: Mutex::new(Vec::new()),
    });
    ctx.transport = transport.clone();
    let (_, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    let catalog = value["catalogModels"].as_array().unwrap();
    assert!(catalog
        .iter()
        .any(|model| model["id"] == "openai-compatible-local:configured-fixture"));
    // An unsupported row cannot grant authority. The supported local row above
    // still reaches its explicitly configured endpoint.
    assert!(catalog.iter().all(|model| model["provider"] != "ollama"));
    assert!(transport.requests.lock().unwrap().iter().all(|url| !url.contains(":11434/")));

    settings(root.path(), json!([{"providerId":"ollama","enabled":false}]));
    transport.requests.lock().unwrap().clear();
    let (_, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    assert!(value["catalogModels"]
        .as_array()
        .unwrap()
        .iter()
        .all(|model| model["provider"] != "ollama"));
    assert!(transport.requests.lock().unwrap().iter().all(|url| !url.contains(":11434/")));
}

#[test]
fn fn2_accounts_models_first_run_preserves_shipped_default_provider_order() {
    let root = tempfile::tempdir().unwrap();
    let (ctx, _) = context(root.path());
    let service = ModelsService::new();
    let (_, value) = call(&service, &ctx, "providers/status", &[]);
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    assert_eq!(
        value["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["providerId"].clone())
            .collect::<Vec<_>>(),
        oracle["shippedDefaults"]["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["providerId"].clone())
            .collect::<Vec<_>>()
    );
    assert!(!root.path().join("settings.json").exists());
}

#[test]
fn fn2_accounts_models_local_resource_retains_known_catalog_until_authority_changes() {
    struct Switchable {
        fail: std::sync::atomic::AtomicBool,
        calls: std::sync::atomic::AtomicUsize,
    }
    impl HttpTransport for Switchable {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
                Err(TransportError::Upstream)
            } else {
                Ok(HttpResponse {
                    status: 200,
                    headers: BTreeMap::new(),
                    body: br#"{"data":[{"id":"retained-model"}]}"#.to_vec(),
                })
            }
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true},{"providerId":"ollama","enabled":false},{"providerId":"openai-compatible-local","enabled":false}]),
    );
    let transport = Arc::new(Switchable {
        fail: std::sync::atomic::AtomicBool::new(false),
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    ctx.transport = transport.clone();
    let service = ModelsService::new();
    let _ = call(&service, &ctx, "models", &[("fresh", "1")]);
    let _ = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert_eq!(
        transport.calls.load(std::sync::atomic::Ordering::SeqCst),
        6,
        "One discovery plus optional context, two exact inventories and initial handshakes share the resource"
    );
    ctx.now_ms += 61_000;
    transport
        .fail
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let (_, failed) = call(&service, &ctx, "models", &[("fresh", "1")]);
    let row = failed["providerCatalogs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["providerId"] == "lmstudio")
        .unwrap();
    assert_eq!(row["state"], "stale");
    assert_eq!(row["modelCount"], 1);
    assert!(failed["catalogModels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["id"] == "lmstudio:retained-model"));
    assert!(failed["models"].as_array().unwrap().is_empty());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true,"baseUrlOverride":"http://127.0.0.1:12345/v1"},{"providerId":"ollama","enabled":false}]),
    );
    let (_, changed) = call(&service, &ctx, "models", &[("fresh", "1")]);
    assert!(changed["catalogModels"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["id"] != "lmstudio:retained-model"));
    assert_eq!(
        changed["providerCatalogs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["providerId"] == "lmstudio")
            .unwrap()["state"],
        "error"
    );
}
#[test]
fn fn2_accounts_models_local_resource_cold_budget_returns_fast_rows_and_late_probe_once() {
    use std::{sync::mpsc, time::Duration};
    struct Slow {
        calls: std::sync::atomic::AtomicUsize,
        discoveries: std::sync::atomic::AtomicUsize,
        entered: mpsc::Sender<()>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl HttpTransport for Slow {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // The context probe can arrive before model discovery.
            if request.method == "GET" && request.url.ends_with("/v1/models")
                && request.headers.contains_key("accept")
            {
                self.discoveries.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = self.entered.send(());
                self.release
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
            }
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: br#"{"data":[{"id":"late-model"}]}"#.to_vec(),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true},{"providerId":"openai-compatible-local","enabled":false},{"providerId":"creator-local","enabled":false},{"providerId":"moonshot","enabled":true,"secretRef":{"secretName":"moonshot"}},{"providerId":"ollama","enabled":false}]),
    );
    ctx.env.insert("MOONSHOT_API_KEY".into(), "fixture".into());
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let transport = Arc::new(Slow {
        calls: std::sync::atomic::AtomicUsize::new(0),
        discoveries: std::sync::atomic::AtomicUsize::new(0),
        entered: entered_tx,
        release: Mutex::new(release_rx),
    });
    ctx.transport = transport.clone();
    let service = ModelsService::new();
    let worker_service = service.clone();
    let worker_ctx = ctx.clone();
    let (answer_tx, answer_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let _ = answer_tx.send(call(&worker_service, &worker_ctx, "models", &[]).1);
    });
    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let received = answer_rx.recv_timeout(Duration::from_secs(2));
    let _ = release_tx.send(());
    let first=received.expect("A cold answer must return while the slow provider is still blocked; a full3s reader would fail this contract");
    reader.join().unwrap();
    assert!(first["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["provider"] == "moonshot"));
    assert_eq!(first["revalidating"], true);
    assert_eq!(
        first["providerCatalogs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["providerId"] == "lmstudio")
            .unwrap()["state"],
        "loading"
    );
    assert!(!root.path().join("models-route-snapshot.json").exists());
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        let (_, settled) = call(&service, &ctx, "models", &[]);
        if settled["revalidating"] == false {
            assert!(settled["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == "lmstudio:late-model"));
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(transport.discoveries.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(transport.calls.load(std::sync::atomic::Ordering::SeqCst), 5);
}
#[test]
fn fn2_accounts_models_managed_failure_is_unsettled_and_never_persisted() {
    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"creator-local","enabled":true,"baseUrlOverride":"http://127.0.0.1:12345/v1"}]),
    );
    ctx.transport = Arc::new(Offline);
    let (_, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    assert_eq!(value["revalidating"], true);
    assert!(!root.path().join("models-route-snapshot.json").exists());
}

#[test]
fn fn2_accounts_models_external_protocol_probes_are_metadata_only_and_generation_bound() {
    struct Server {
        requests: Mutex<Vec<(String, String, Value)>>,
        changed: std::sync::atomic::AtomicBool,
    };
    impl HttpTransport for Server {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            assert_eq!(request.purpose, "loopback_runtime");
            assert!(request.timeout_ms <= 5000);
            let body = if request.body.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&request.body).unwrap()
            };
            self.requests.lock().unwrap().push((
                request.method.clone(),
                request.url.clone(),
                body.clone(),
            ));
            let (status, value) = if request.method == "GET" {
                (
                    200,
                    json!({"data":[{"id":if self.changed.load(std::sync::atomic::Ordering::SeqCst){"new-model"}else{"exact-model"}}]}),
                )
            } else {
                assert_eq!(
                    body["model"], 42,
                    "A type-invalid model can never trigger inference"
                );
                if request.url.ends_with("/messages") {
                    assert_eq!(body, json!({"model":42,"max_tokens":1,"messages":[]}));
                    (404, Value::Null)
                } else {
                    (
                        400,
                        json!({"error":{"type":"invalid_request_error","param":"model"}}),
                    )
                }
            };
            Ok(HttpResponse {
                status,
                headers: BTreeMap::new(),
                body: serde_json::to_vec(&value).unwrap(),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    let server = Arc::new(Server {
        requests: Mutex::new(Vec::new()),
        changed: std::sync::atomic::AtomicBool::new(false),
    });
    ctx.transport = server.clone();
    let base = "http://127.0.0.1:12345";
    let first = super::native_protocol::observe(&ctx, "lmstudio", base, "exact-model");
    assert_eq!(first["codex"], true);
    assert_eq!(first["claude-code"], false);
    assert_eq!(server.requests.lock().unwrap().len(), 3);
    let second = super::native_protocol::observe(&ctx, "lmstudio", base, "exact-model");
    assert_eq!(second, first);
    assert_eq!(
        server.requests.lock().unwrap().len(),
        4,
        "Exact inventory is read again while definitive protocol evidence is reused"
    );
    server
        .changed
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let absent = super::native_protocol::observe(&ctx, "lmstudio", base, "exact-model");
    assert!(absent.values().all(|value| !*value));
    assert_eq!(server.requests.lock().unwrap().len(), 5);
    let changed = super::native_protocol::observe(&ctx, "lmstudio", base, "new-model");
    assert_eq!(changed, first);
    assert_eq!(
        server.requests.lock().unwrap().len(),
        8,
        "A changed inventory must retire remembered protocol verdicts"
    );
}
#[test]
fn fn2_accounts_models_external_protocol_refusal_withdraws_harness_chip() {
    struct Rejecting;
    impl HttpTransport for Rejecting {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            Ok(HttpResponse {
                status: if request.method == "GET" { 200 } else { 404 },
                headers: BTreeMap::new(),
                body: serde_json::to_vec(&json!({"data":[{"id":"exact-model"}]})).unwrap(),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    ctx.transport = Arc::new(Rejecting);
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true,"baseUrlOverride":"http://127.0.0.1:12345"}]),
    );
    let declarations: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/models/shipped-catalog.json"
    )))
    .unwrap();
    let definitions = declarations["providers"].as_array().unwrap();
    let settings = super::evidence::Settings::load(&ctx);
    let definition = definitions
        .iter()
        .find(|d| d["id"] == "lmstudio")
        .unwrap()
        .clone();
    let runtime = json!({"providerId":"lmstudio","status":"ready","capabilities":{"textChat":true,"externalAgent":false},"connection":{"kind":"runnable","providerId":"lmstudio","capabilities":{"textChat":true,"externalAgent":false}}});
    let observation = super::evidence::Observation {
        definition,
        config: settings.config("lmstudio"),
        runtime: runtime.clone(),
        status: json!({"status":"ready","connection":runtime["connection"]}),
        discovered: vec![
            json!({"id":"lmstudio:exact-model","label":"Exact","providerId":"lmstudio"}),
        ],
        activation: "enabled".into(),
        effective_enabled: true,
        catalog_evidence: None,
        native_discovery: None,
    };
    let inventory = json!({"providers":[{"cli":{"cliId":"claude","state":"installed","executablePath":"fixture-claude","compatibility":{"kind":"supported"}}},{"cli":{"cliId":"codex","state":"installed","executablePath":"fixture-codex","compatibility":{"kind":"supported"}}}]});
    let value = super::projection::models(
        &ctx,
        &settings,
        &[observation],
        &declarations,
        false,
        Some(&inventory),
        None,
    );
    let row = &value["models"][0];
    assert!(
        row["harnessAvailability"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["executable"] == false && r["reason"] == "not_executable"),
        "An executable binary cannot claim a protocol the external endpoint refused: {row}"
    );
}
#[test]
fn fn2_accounts_models_external_protocol_transient_answers_are_never_remembered() {
    struct Transient {
        responses: std::sync::atomic::AtomicUsize,
        messages: std::sync::atomic::AtomicUsize,
    };
    impl HttpTransport for Transient {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            let (status, value) = if request.method == "GET" {
                (200, json!({"data":[{"id":"exact-model"}]}))
            } else if request.url.ends_with("/responses") {
                let attempt = self
                    .responses
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if attempt == 0 {
                    (503, Value::Null)
                } else {
                    (
                        400,
                        json!({"error":{"type":"invalid_request_error","param":"model"}}),
                    )
                }
            } else {
                self.messages
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                (404, Value::Null)
            };
            Ok(HttpResponse {
                status,
                headers: BTreeMap::new(),
                body: serde_json::to_vec(&value).unwrap(),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    let server = Arc::new(Transient {
        responses: std::sync::atomic::AtomicUsize::new(0),
        messages: std::sync::atomic::AtomicUsize::new(0),
    });
    ctx.transport = server.clone();
    let first =
        super::native_protocol::observe(&ctx, "lmstudio", "http://127.0.0.1:12345", "exact-model");
    assert!(!first["codex"]);
    let second =
        super::native_protocol::observe(&ctx, "lmstudio", "http://127.0.0.1:12345", "exact-model");
    assert!(second["codex"]);
    assert!(!second["claude-code"]);
    assert_eq!(
        server.responses.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    assert_eq!(server.messages.load(std::sync::atomic::Ordering::SeqCst), 1);
}
#[test]
fn fn2_accounts_models_external_protocol_uses_actual_governed_tcp_transport() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    ctx.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
    let server = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut seen = Vec::new();
        while seen.len() < 3 {
            assert!(Instant::now() < deadline);
            let Ok((mut stream, _)) = listener.accept() else {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut chunk = [0; 8192];
            let header_end = loop {
                let n = stream.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
                if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                    break end + 4;
                }
                assert!(bytes.len() < 64 * 1024);
            };
            let headers = String::from_utf8_lossy(&bytes[..header_end]).to_string();
            let length = headers
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                .map(|(_, value)| value.trim().parse::<usize>().unwrap())
                .unwrap_or(0);
            while bytes.len() < header_end + length {
                let n = stream.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
            }
            let line = headers.lines().next().unwrap().to_string();
            let (status, body) = if line.starts_with("GET /v1/models ") {
                (200, json!({"data":[{"id":"exact-model"}]}))
            } else {
                let body: Value =
                    serde_json::from_slice(&bytes[header_end..header_end + length]).unwrap();
                assert_eq!(body["model"], 42);
                if line.starts_with("POST /v1/responses ") {
                    assert_eq!(body, json!({"model":42}));
                    (
                        400,
                        json!({"error":{"type":"invalid_request_error","param":"model"}}),
                    )
                } else {
                    assert!(line.starts_with("POST /v1/messages "));
                    assert_eq!(body, json!({"model":42,"max_tokens":1,"messages":[]}));
                    (404, Value::Null)
                }
            };
            seen.push(line);
            let body = serde_json::to_vec(&body).unwrap();
            write!(stream,"HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",body.len()).unwrap();
            stream.write_all(&body).unwrap();
        }
        seen
    });
    let verdicts = super::native_protocol::observe(&ctx, "lmstudio", &base, "exact-model");
    assert!(verdicts["codex"]);
    assert!(!verdicts["claude-code"]);
    assert_eq!(server.join().unwrap().len(), 3);
}
#[test]
fn fn2_accounts_models_api_catalog_remains_descriptive_and_sol_requires_qualified_route() {
    let oracle: Value = serde_json::from_str(include_str!("fn2-accounts-oracle.json")).unwrap();
    for case in oracle["apiCatalogs"].as_array().unwrap() {
        let root = tempfile::tempdir().unwrap();
        let (mut ctx, _) = context(root.path());
        settings(
            root.path(),
            json!([{"providerId":"openai","enabled":case["raw"]["enabled"],"secretRef":{"secretName":"openai"}}]),
        );
        if case["raw"]["loaded"] == true {
            ctx.env.insert("OPENAI_API_KEY".into(), "fixture".into());
        }
        let (_, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
        let models = value["models"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["provider"] == "openai")
            .map(|m| m["id"].clone())
            .collect::<Vec<_>>();
        let catalog = value["catalogModels"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["provider"] == "openai")
            .map(|m| json!({"id":m["id"],"status":m["providerStatus"]}))
            .collect::<Vec<_>>();
        assert_eq!(json!(models), case["models"]);
        assert_eq!(json!(catalog), case["catalog"]);
    }
}

#[test]
fn fn2_accounts_models_lmstudio_native_loaded_context_is_published_without_another_authority() {
    struct ContextServer {
        requests: Mutex<Vec<String>>,
    };
    impl HttpTransport for ContextServer {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.requests.lock().unwrap().push(request.url.clone());
            let value = if request.url.ends_with("/api/v0/models") {
                json!({"data":[{"id":"exact-model","state":"loaded","loaded_context_length":8192,"max_context_length":131072}]})
            } else {
                json!({"data":[{"id":"exact-model"}]})
            };
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: serde_json::to_vec(&value).unwrap(),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let (mut ctx, _) = context(root.path());
    settings(
        root.path(),
        json!([{"providerId":"lmstudio","enabled":true}]),
    );
    let server = Arc::new(ContextServer {
        requests: Mutex::new(Vec::new()),
    });
    ctx.transport = server.clone();
    let (_, value) = call(&ModelsService::new(), &ctx, "models", &[("fresh", "1")]);
    let expected = json!({"format":"codevalanche.local_engine.context_window.v1","selectedModelId":"lmstudio:exact-model","maxTokens":131072,"effectiveTokens":8192,"effectiveSource":"loaded_runtime","effectiveLimitedBy":null});
    assert!(
        value["localEngineContextWindows"]
            .as_array()
            .unwrap()
            .contains(&expected),
        "{value}"
    );
    assert_eq!(
        server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|url| url.ends_with("/api/v0/models"))
            .count(),
        1
    );
}

/// L5b leftover: the models route names the generation its answer is observed
/// under, so the configured-connection observation cache can key on it. It is
/// stable while nothing changes, and a settings change or an invalidation
/// gives a new one.
#[test]
fn the_models_route_names_a_stable_provider_catalog_generation() {
    let temp = tempfile::tempdir().unwrap();
    let (ctx, _) = context(temp.path());
    let service = ModelsService::new();
    let first = service.provider_catalog_generation(&ctx);
    assert_eq!(first, service.provider_catalog_generation(&ctx));
    fs::write(temp.path().join("settings.json"), r#"{"schemaVersion":1,"defaultModelId":"fixture-model"}"#).unwrap();
    let edited = service.provider_catalog_generation(&ctx);
    assert_ne!(first, edited);
    service.invalidate();
    assert_ne!(edited, service.provider_catalog_generation(&ctx));
}

/// 1.1.20 (model-local-bug): a failed read of the app's own engine keeps the
/// models answer revalidating; an external local endpoint does not.
#[test]
fn a_failed_read_of_the_own_local_engine_is_never_a_settled_answer() {
    let row = |provider: &str, state: &str, error: Value| json!({"providerCatalogs": [{"providerId": provider, "state": state, "error": error}]});
    assert!(super::lacks_own_local_engine(&row("creator-local", "error", Value::Null)));
    assert!(super::lacks_own_local_engine(&row("creator-local", "stale", json!("engine_unreachable"))));
    assert!(!super::lacks_own_local_engine(&row("creator-local", "stale", json!(""))));
    assert!(!super::lacks_own_local_engine(&row("creator-local", "discovered", Value::Null)));
    assert!(!super::lacks_own_local_engine(&row("lmstudio", "error", Value::Null)));
    assert!(!super::lacks_own_local_engine(&json!({})));
}
