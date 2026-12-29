use crate::{
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        if request.method == "HEAD" {
            return Err(TransportError::Upstream);
        }
        panic!("unexpected network")
    }
}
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
fn fixture() -> (tempfile::TempDir, Context) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(
        dir.path().into(),
        BTreeMap::new(),
        1_793_145_600_000,
        Arc::new(NoNetwork),
        Arc::new(NoSecrets),
    )
    .unwrap();
    (dir, ctx)
}
/// The one pinned llama pack is win32-x64 only: there the absent pack is a repairable
/// "missing"; every other target has no pinned distribution and reports "unsupported"
/// with no pack, exactly as the original Node inference-runtime projection does.
fn expected_inference_status() -> &'static str {
    if cfg!(all(windows, target_arch = "x86_64")) {
        "missing"
    } else {
        "unsupported"
    }
}
fn expected_inference_pack() -> Value {
    if cfg!(all(windows, target_arch = "x86_64")) {
        json!("llama-cpp-vulkan-x64")
    } else {
        Value::Null
    }
}
fn body(response: crate::Response) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}
#[test]
fn native_runtime_presentation_matches_original_receipt_and_observation_projection() {
    let oracle: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-runtime-state-oracle.json"
    )))
    .unwrap();
    for case in oracle["cases"].as_array().unwrap() {
        assert_eq!(
            runtime_projection::normalize(&case["input"]),
            case["output"]
        );
    }
}
#[test]
fn an_accepted_start_reads_starting_a_failed_one_reads_error() {
    use engine::StartMark;
    let (_d, c) = fixture();
    let owner = engine::EngineRuntime::new();
    let read = |owner: &engine::EngineRuntime| owner.engine_dir(&c).map(|_| {
        let mut raw = owner.held();
        owner.apply_mark(&c, &mut raw);
        raw
    });
    std::fs::create_dir_all(c.user_data.join("codevalanche-engine")).unwrap();
    std::fs::write(c.user_data.join("codevalanche-engine/.path-check"), b"x").unwrap();
    assert_eq!(read(&owner).unwrap()["status"], "installed_stopped");
    owner.marks.lock().unwrap().insert(
        c.user_data.clone(),
        StartMark::Pending { tag: "fixture:q4".into() },
    );
    let pending = read(&owner).unwrap();
    assert_eq!(pending["status"], "starting");
    assert_eq!(pending["tag"], "fixture:q4");
    assert_eq!(pending["modelReady"], false);
    assert_eq!(pending["error"], Value::Null);
    owner.marks.lock().unwrap().insert(
        c.user_data.clone(),
        StartMark::Failed { tag: "fixture:q4".into(), code: "boom".into(), message: "It broke.".into() },
    );
    let failed = read(&owner).unwrap();
    assert_eq!(failed["status"], "error");
    assert_eq!(failed["modelReady"], false);
    assert_eq!(failed["error"]["code"], "boom");
    owner.clear_mark(&c);
    assert_eq!(read(&owner).unwrap()["status"], "installed_stopped");
}
#[test]
fn the_status_carries_no_invented_machine_readouts_so_settings_hides_them() {
    let (_d, c) = fixture();
    let r = LocalAiService::new()
        .handle(&c, &Request::new("GET", "/api/codevalanche-desktop/local-ai", Value::Null))
        .unwrap();
    let hardware = body(r)["hardware"].clone();
    // 1.1.80.1: real OS probe replaces the old null stub; every populated field
    // must be a genuine measured value, never a placeholder string.
    for key in ["gpuName", "gpuVramLabel", "gpuDriverVersion"] {
        if let Some(text) = hardware[key].as_str() {
            assert!(
                !text.trim().is_empty() && !text.eq_ignore_ascii_case("unknown"),
                "{key} must be a measured value or null, not a placeholder: {text:?}"
            );
        }
    }
    for key in ["totalRamBytes", "totalVramBytes", "availableRamBytes", "availableVramBytes"] {
        assert!(
            hardware[key].is_null() || hardware[key].as_u64().is_some_and(|n| n > 0),
            "{key} must be null or a positive byte count, got {}",
            hardware[key]
        );
    }
}
#[test]
fn restart_engine_refuses_a_model_artifact_claim_held_by_another_native_owner() {
    let (_d, c) = fixture();
    let entry = load_catalog().unwrap().remove(0);
    let store = model_store(&c).unwrap();
    let file = store.join(&entry.id).join(&entry.file);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let _claim = registry::lock_model_artifact(&store, &file, false).unwrap();
    let result = engine::EngineRuntime::new().execute(
        &c,
        "restart_engine",
        Some(&entry),
        &json!({"modelId":entry.model_id}),
    );
    let error = result.unwrap_err();
    assert_eq!(error.status, 409);
    assert_eq!(error.code, "codevalanche_managed_model_lifecycle_busy");
}
#[test]
fn model_store_guard_validates_metadata_without_reading_locked_empty_bookkeeping_files() {
    let (_d, c) = fixture();
    let store = model_store(&c).unwrap();
    let model = store.join("model/file.gguf");
    std::fs::create_dir_all(model.parent().unwrap()).unwrap();
    let _claim = registry::lock_model_artifact(&store, &model, false).unwrap();
    assert!(model_store(&c).is_ok());
}
#[test]
fn consent_contract_covers_all_download_and_destructive_actions() {
    for action in ["pull", "update", "resume", "retry", "install_browse_model"] {
        let input = json!({"action":action});
        let e = super::consent(&input).unwrap_err();
        assert_eq!(e.code, "missing_local_ai_model_download_confirmation");
        assert!(super::consent(&json!({"action":action,"confirmationToken":"CONFIRM_DOWNLOAD_CODEVALANCHE_LOCAL_AI_MODEL"})).is_ok());
    }
    assert_eq!(
        super::consent(&json!({"action":"install_engine"}))
            .unwrap_err()
            .code,
        "missing_codevalanche_engine_install_confirmation"
    );
    for action in ["remove", "reclaim_orphaned_model"] {
        assert_eq!(
            super::consent(&json!({"action":action,"modelId":"creator-local:test"}))
                .unwrap_err()
                .code,
            "missing_local_ai_model_remove_confirmation"
        );
    }
    assert_eq!(
        super::consent(&json!({"action":"remove","modelId":"codevalanche-engine"}))
            .unwrap_err()
            .code,
        "missing_codevalanche_engine_uninstall_confirmation"
    );
}
#[test]
fn runtime_settings_write_is_lossless_and_context_automatic_is_provenance() {
    let (_dir, ctx) = fixture();
    let path = ctx
        .user_data
        .join("codevalanche-local-ai-runtime-settings.json");
    std::fs::write(&path,serde_json::to_vec(&json!({"format":"codevalanche-local-ai-runtime-settings/v1","future":{"preserve":true},"settings":{"idleUnloadSeconds":7200,"futureKnob":"keep","defaultContextTokens":32768},"explicitFields":["defaultContextTokens"],"modelSettings":{"other":{"future":true}}})).unwrap()).unwrap();
    super::settings::write(
        &ctx,
        &json!({"idleUnloadSeconds":60,"defaultContextAutomatic":true}),
        &[],
    )
    .unwrap();
    let disk: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(disk["future"]["preserve"], true);
    assert_eq!(disk["settings"]["futureKnob"], "keep");
    assert_eq!(disk["modelSettings"]["other"]["future"], true);
    assert!(disk["settings"].get("defaultContextTokens").is_none());
    assert_eq!(disk["explicitFields"], json!([]));
}
#[test]
fn invalid_runtime_patch_and_future_document_never_publish() {
    let (_dir, ctx) = fixture();
    let path = ctx
        .user_data
        .join("codevalanche-local-ai-runtime-settings.json");
    let raw = b"{\"format\":\"future/v9\",\"settings\":{\"x\":4}}";
    std::fs::write(&path, raw).unwrap();
    assert!(super::settings::write(&ctx, &json!({"idleUnloadSeconds":60}), &[]).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), raw);
    std::fs::remove_file(&path).unwrap();
    for patch in [
        json!({"idleUnloadSeconds":59}),
        json!({"defaultContextTokens":1024}),
        json!({"unavailableReason":"spoof"}),
        json!({"loadGuardrails":"future"}),
    ] {
        assert_eq!(
            super::settings::write(&ctx, &patch, &[])
                .unwrap_err()
                .status,
            400
        );
        assert!(!path.exists());
    }
}
#[test]
fn model_settings_bind_exact_installed_artifact_and_preserve_response_fields() {
    let (_dir, ctx) = fixture();
    let sha = "a".repeat(64);
    let binding = json!({"modelId":"creator-local:test","artifactSha256":sha});
    let patch = json!({"modelRuntime":{"binding":binding,"settings":{"contextTokens":4096},"responseTokenCap":512}});
    assert!(super::settings::write(&ctx, &patch, &[]).is_err());
    super::settings::write(&ctx, &patch, &[binding.clone()]).unwrap();
    let disk: Value = serde_json::from_slice(
        &std::fs::read(
            ctx.user_data
                .join("codevalanche-local-ai-runtime-settings.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let key = format!("creator-local:test@sha256:{}", sha);
    assert_eq!(
        disk["modelSettings"][&key]["settings"]["contextTokens"],
        4096
    );
    assert_eq!(disk["responseTokenCaps"][&key], 512);
}
#[test]
fn continue_gate_reads_persisted_verified_statement_and_defaults_on() {
    let (_dir, ctx) = fixture();
    let service = super::LocalAiService::new();
    let req = Request::new(
        "GET",
        "/api/codevalanche-desktop/local-ai/continue",
        Value::Null,
    );
    assert_eq!(
        body(service.handle(&ctx, &req).unwrap()),
        json!({"enabled":true})
    );
    std::fs::write(ctx.user_data.join("remote-kill-switch.json"),serde_json::to_vec(&json!({"schema":"codevalanche.remote-kill-switch@1","features":{"continueLocal":{"disabled":true,"issuedAtMs":100}},"computerUseDisabled":false,"issuedAtMs":100})).unwrap()).unwrap();
    assert_eq!(
        body(service.handle(&ctx, &req).unwrap()),
        json!({"enabled":false})
    );
}
#[test]
fn post_refuses_unreadable_desktop_settings_before_native_effect() {
    let (_dir, ctx) = fixture();
    std::fs::write(ctx.user_data.join("settings.json"), b"{torn").unwrap();
    let service = super::LocalAiService::new();
    let response = service
        .handle(
            &ctx,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({"action":"import_model","sourcePath":"C:\\never.gguf"}),
            ),
        )
        .unwrap();
    assert_eq!(response.status, 409);
    assert_eq!(body(response)["error"], "settings_unavailable");
}
#[test]
fn runtime_pack_route_retains_closed_install_only_shape() {
    let (_dir, ctx) = fixture();
    let service = super::LocalAiService::new();
    for value in [
        json!({"action":"revert","packId":"codex-cli-win32-x64"}),
        json!({"action":"install","packId":"x","unexpected":true}),
    ] {
        let r = service
            .handle(
                &ctx,
                &Request::new("POST", "/api/codevalanche-desktop/runtime-packs", value),
            )
            .unwrap();
        assert_eq!(r.status, 400);
        assert_eq!(body(r)["error"], "unsupported_runtime_pack_action");
    }
    let r = service
        .handle(
            &ctx,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/runtime-packs",
                json!({"action":"install","packId":"unknown"}),
            ),
        )
        .unwrap();
    assert_eq!(body(r)["error"], "runtime_pack_not_approved");
}
#[test]
fn registry_import_and_remove_dispatch_native_in_process() {
    let (_dir, ctx) = fixture();
    let source = ctx.user_data.join("source.gguf");
    let mut bytes = b"GGUF".to_vec();
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    std::fs::write(&source, bytes).unwrap();
    let service = super::LocalAiService::new();
    let r=service.handle(&ctx,&Request::new("POST","/api/codevalanche-desktop/local-ai",json!({"action":"import_model","sourcePath":source.to_string_lossy(),"label":"Fixture"}))).unwrap();
    assert_eq!(r.status, 200);
    let result = body(r);
    let model_id = result["action"]["modelId"].as_str().unwrap();
    assert_eq!(
        codevalanche_engine_control::registry::registry_list(
            &ctx.user_data.join("codevalanche-models")
        )
        .len(),
        1
    );
    let r=service.handle(&ctx,&Request::new("POST","/api/codevalanche-desktop/local-ai",json!({"action":"remove","modelId":model_id,"confirmationToken":"CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL"}))).unwrap();
    assert_eq!(r.status, 200);
    assert!(codevalanche_engine_control::registry::registry_list(
        &ctx.user_data.join("codevalanche-models")
    )
    .is_empty());
}
#[test]
fn native_import_preserves_the_registry_not_gguf_refusal() {
    let (_dir, ctx) = fixture();
    let source = ctx.user_data.join("invalid.gguf");
    std::fs::write(&source, b"invalid model header").unwrap();
    let response = super::LocalAiService::new()
        .handle(
            &ctx,
            &Request::new("POST", "/api/codevalanche-desktop/local-ai", json!({
                "action": "import_model",
                "sourcePath": source.to_string_lossy(),
            })),
        )
        .unwrap();
    assert_eq!(response.status, 400);
    let result = body(response);
    assert_eq!(result["error"], "registry_source_not_gguf");
    assert_eq!(result["errorInfo"]["code"], "registry_source_not_gguf");
    assert_eq!(result["errorInfo"]["messageKey"], "errors.localModels.invalid");
    assert_eq!(result["errorInfo"]["retryable"], false);
}
#[test]
fn browse_refuses_unknown_operation_without_network() {
    let (_d, c) = fixture();
    let mut req = Request::new(
        "GET",
        "/api/codevalanche-desktop/local-ai/browse",
        Value::Null,
    );
    req.query.insert("op".into(), "execute".into());
    let r = super::LocalAiService::new().handle(&c, &req).unwrap();
    assert_eq!(r.status, 400);
    assert_eq!(body(r)["error"], "browse_op_unsupported");
}
#[test]
fn browse_tags_retain_original_sanitization_and_long_coordinate_hash() {
    assert_eq!(
        super::browse::tag("LiquidAI/LFM2.5-24B-A2B-GGUF", "Q4_K_M"),
        "liquidai.lfm2.5-24b-a2b-gguf:q4_k_m"
    );
    assert!(super::browse::tag(&format!("publisher/{}", "x".repeat(90)), "Q4_K_M").len() < 90);
}
#[test]
fn pack_preflight_refuses_busy_before_download() {
    struct Busy;
    impl crate::qualification::CliActivity for Busy {
        fn in_use(&self, _: &Context, _: &str) -> Result<bool, String> {
            Ok(true)
        }
    }
    struct Never;
    impl super::runtime_packs::PackPreparer for Never {
        fn prepare(
            &self,
            _: &Context,
            _: &str,
            _: Option<&str>,
        ) -> Result<super::runtime_packs::PreparedPack, super::LocalError> {
            panic!("download must not begin")
        }
    }
    let (_d, mut c) = fixture();
    c.env.insert(
        "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
        c.user_data.to_string_lossy().into_owned(),
    );
    let p = super::runtime_packs::RuntimePackService::with_authorities(
        Arc::new(Never),
        Arc::new(Busy),
        Arc::new(crate::qualification::UpdateLeaseGate::new()),
        Arc::new(|| {}),
    );
    let r = p.handle(
        &c,
        &Request::new(
            "POST",
            "/api/codevalanche-desktop/runtime-packs",
            json!({"action":"install","packId":"codex-cli-win32-x64"}),
        ),
    );
    assert_eq!(r.status, 409);
    assert_eq!(body(r)["error"], "cli_update_cli_in_use");
}
#[test]
fn default_native_runtime_reports_owned_stopped_state() {
    let (_d, c) = fixture();
    let r = super::LocalAiService::new()
        .handle(
            &c,
            &Request::new("GET", "/api/codevalanche-desktop/local-ai", Value::Null),
        )
        .unwrap();
    let b = body(r);
    assert_eq!(b["runtime"]["status"], "installed_stopped");
    assert_eq!(b["runtime"]["modelReady"], false);
    assert_eq!(b["runtime"]["activeRequests"], 0);
}
#[test]
fn a_loading_model_never_holds_the_settings_lock_against_stop() {
    use std::sync::{mpsc, Condvar, Mutex};
    use std::time::Duration;
    struct Loading {
        state: Arc<(Mutex<bool>, Condvar)>,
        started: Mutex<mpsc::Sender<()>>,
        stopped: Mutex<mpsc::Sender<()>>,
    }
    impl super::LocalRuntime for Loading {
        fn snapshot(&self, _: &Context) -> Result<Value, super::LocalError> {
            Ok(json!({}))
        }
        fn execute(
            &self,
            _: &Context,
            action: &str,
            _: Option<&codevalanche_engine_control::catalog::CatalogEntry>,
            _: &Value,
        ) -> Result<Value, super::LocalError> {
            if action == "start_model" {
                self.started.lock().unwrap().send(()).unwrap();
                let (lock, wake) = &*self.state;
                let mut stop = lock.lock().unwrap();
                while !*stop {
                    stop = wake.wait(stop).unwrap();
                }
            } else {
                let (lock, wake) = &*self.state;
                *lock.lock().unwrap() = true;
                wake.notify_all();
                self.stopped.lock().unwrap().send(()).unwrap();
            }
            Ok(json!({"ok":true,"action":action}))
        }
    }
    let (_d, c) = fixture();
    let c = Arc::new(c);
    let state = Arc::new((Mutex::new(false), Condvar::new()));
    let (started, rx) = mpsc::channel();
    let (stopped, stopped_rx) = mpsc::channel();
    let service = Arc::new(super::LocalAiService::with_runtime(
        Arc::new(Loading {
            state: state.clone(),
            started: Mutex::new(started),
            stopped: Mutex::new(stopped),
        }),
        super::runtime_packs::RuntimePackService::new(),
    ));
    let s = service.clone();
    let context = c.clone();
    let start = std::thread::spawn(move || {
        s.handle(
            &context,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({"action":"start_model"}),
            ),
        )
    });
    rx.recv_timeout(Duration::from_secs(30)).unwrap();
    let s = service.clone();
    let context = c.clone();
    let stop = std::thread::spawn(move || {
        s.handle(
            &context,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({"action":"stop_model"}),
            ),
        );
    });
    // The model loads until Stop reaches it. If the lock were held, Stop would never arrive,
    // however long the wait; a short wait only measures how busy the computer is.
    let responsive = stopped_rx.recv_timeout(Duration::from_secs(30)).is_ok();
    {
        let (lock, wake) = &*state;
        *lock.lock().unwrap() = true;
        wake.notify_all();
    }
    start.join().unwrap();
    stop.join().unwrap();
    assert!(
        responsive,
        "Stop must reach its native owner while Start awaits readiness"
    );
}
#[test]
fn default_services_and_model_inventory_share_one_native_owner() {
    assert!(Arc::ptr_eq(
        &super::engine::EngineRuntime::shared(),
        &super::engine::EngineRuntime::shared()
    ));
    let (_d, c) = fixture();
    assert_eq!(
        super::ensure_engine_started(&c).unwrap()["modelReady"],
        false
    );
    assert!(super::model_window(&c, "not-a-model").is_none());
}
#[test]
fn native_transfer_port_resumes_hashes_and_publishes_the_same_receipt() {
    use codevalanche_engine_control::{catalog::CatalogEntry, transfer::*};
    use sha2::{Digest, Sha256};
    struct Source(Vec<u8>);
    impl DownloadSource for Source {
        fn open(&self, _: &str, start: u64, total: u64) -> Result<DownloadResponse, String> {
            assert_eq!(start, 3);
            assert_eq!(total, self.0.len() as u64);
            Ok(DownloadResponse {
                status: 206,
                content_range: Some(format!("bytes {start}-{}/{total}", total - 1)),
                reader: Box::new(std::io::Cursor::new(self.0[start as usize..].to_vec())),
            })
        }
    }
    let (_d, c) = fixture();
    let bytes = b"native-transfer-fixture".to_vec();
    let entry = CatalogEntry {
        id: "fixture".into(),
        tag: "fixture:1".into(),
        label: "Fixture".into(),
        repo: "fixture/repo".into(),
        file: "fixture.gguf".into(),
        quant: "fixture".into(),
        size_bytes: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(&bytes)),
        download_url: "https://example.invalid/fixture".into(),
        architecture_runnable: true,
        model_id: "creator-local:fixture".into(),
        chat_template: None,
        extra_parts: Vec::new(),
    };
    let store = c.user_data.join("models");
    let partial = staging_partial_path(&store, &entry);
    std::fs::create_dir_all(partial.parent().unwrap()).unwrap();
    std::fs::write(&partial, &bytes[..3]).unwrap();
    let outcome = run_transfer_with_source(
        &TransferRequest {
            entry: &entry,
            model_store_root: &store,
            control: TransferControl::new(),
            receipt_extras: None,
        },
        |_, _| {},
        Arc::new(Source(bytes.clone())),
    );
    assert!(matches!(outcome, TransferOutcome::Published { .. }));
    assert_eq!(
        std::fs::read(final_model_dir(&store, &entry).join("fixture.gguf")).unwrap(),
        bytes
    );
    assert!(!partial.exists());
}
#[test]
fn thinking_preference_requires_the_live_exact_artifact_template_receipt() {
    let (_d, c) = fixture();
    let sha = "a".repeat(64);
    let binding = json!({"modelId":"creator-local:thinking","artifactSha256":sha});
    let patch = json!({"modelRuntime":{"binding":binding,"settings":{},"thinking":true}});
    assert!(super::settings::write(&c, &patch, &[binding.clone()]).is_err());
    let runtime = json!({"modelReady":true,"modelId":"creator-local:thinking","executionReceipt":{"artifactSha256":sha,"observed":{"thinkingSwitch":{"source":"native_template_renderer_v1","settingHandler":"model_setting_v1","supported":true}}}});
    super::settings::write_with_runtime(&c, &patch, &[binding], Some(&runtime)).unwrap();
    let doc: Value = serde_json::from_slice(
        &std::fs::read(
            c.user_data
                .join("codevalanche-local-ai-runtime-settings.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        doc["modelThinkingModes"][format!("creator-local:thinking@sha256:{}", sha)],
        true
    );
}
#[test]
fn first_run_respects_the_starter_load_budget() {
    use codevalanche_engine_control::hardware::{guardrail_budget_bytes, HardwareProfile};
    let (_dir, ctx) = fixture();
    let gib = 1024u64.pow(3);
    let laptop = HardwareProfile {
        total_ram_bytes: Some(16 * gib), available_ram_bytes: Some(9 * gib),
        logical_cpu_count: 8, physical_cpu_count: 4, gpus: vec![], primary_gpu_index: None,
        gpu_probe_status: "unavailable", gpu_vram_source: None,
    };
    // Pin the same budget on any test host through the supported custom policy.
    let budget = guardrail_budget_bytes("relaxed", None, &laptop).unwrap();
    let first = |limit: u64| {
        settings::write(&ctx, &json!({"loadGuardrails":"custom","customMaxModelBytes":limit}), &[]).unwrap();
        let reply = LocalAiService::new().handle(&ctx, &Request::new("GET", ROOT, Value::Null)).unwrap();
        assert_eq!(reply.status, 200);
        body(reply)["firstRun"].clone()
    };
    // The starter follows the memory of the test host: the large one from about 64 GB, else the small one.
    let offered = first(u64::MAX >> 12)["primaryAction"]["modelId"].clone();
    let starter = load_catalog().unwrap().into_iter().find(|m| offered == m.model_id.as_str()).unwrap();
    assert!(["qwen3.8:27b", "qwen3.5:9b"].contains(&starter.tag.as_str()), "{}", starter.tag);
    let blocked = first(budget.min(starter.total_size_bytes() - 1));
    assert_eq!(blocked["primaryAction"]["kind"], "open_provider_settings");
    assert_eq!(blocked["hardwareVerdict"], "insufficient");
    assert_eq!(blocked["secondaryAction"]["kind"], "open_local_ai_settings");
    let fits = first(starter.total_size_bytes());
    assert_eq!(fits["primaryAction"]["kind"], "install_local_model");
    assert_eq!(fits["primaryAction"]["modelId"], starter.model_id);
}

#[test]
fn local_get_keeps_the_original_status_sections_and_explicit_inference_prerequisite() {
    let (_d, c) = fixture();
    let r = super::LocalAiService::new()
        .handle(
            &c,
            &Request::new("GET", "/api/codevalanche-desktop/local-ai", Value::Null),
        )
        .unwrap();
    assert_eq!(r.status, 200);
    let b = body(r);
    assert_eq!(b["status"]["provider"], "creator-local");
    assert_eq!(
        b["status"]["engine"]["label"],
        "Codevalanche Local AI Engine"
    );
    assert!(
        b["status"]["catalog"].as_array().unwrap()[0]["models"]
            .as_array()
            .unwrap()
            .len()
            > 0
    );
    assert!(b["status"]["installedModels"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(b["inferenceRuntime"]["status"], expected_inference_status());
    assert_eq!(b["inferenceRuntime"]["packId"], expected_inference_pack());
    assert_eq!(
        b["inferenceRuntime"]["installable"],
        cfg!(all(windows, target_arch = "x86_64"))
    );
    for key in [
        "jobs",
        "localArtifacts",
        "importedInstallations",
        "browseInstalls",
        "modelRuntimeSettings",
        "modelContexts",
        "orphanedModelDirectories",
        "installedLaunch",
    ] {
        assert!(b[key].is_array(), "{key} missing");
    }
}
#[test]
fn owned_paths_answer_method_refusals_and_keep_the_legacy_prefix() {
    let (_d, c) = fixture();
    let service = super::LocalAiService::new();
    assert_eq!(
        service
            .handle(
                &c,
                &Request::new("DELETE", "/api/codevalanche-desktop/local-ai", Value::Null)
            )
            .unwrap()
            .status,
        405
    );
    assert_eq!(
        body(
            service
                .handle(
                    &c,
                    &Request::new("GET", "/api/creator-desktop/local-ai/continue", Value::Null)
                )
                .unwrap()
        ),
        json!({"enabled":true})
    );
    assert!(service
        .handle(&c, &Request::new("GET", "/api/unowned", Value::Null))
        .is_none());
}
#[test]
fn every_action_response_refreshes_the_original_common_native_sections() {
    let (_d, c) = fixture();
    let service = super::LocalAiService::new();
    let response = service
        .handle(
            &c,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({"action":"set_runtime_settings","runtimeSettings":{"idleUnloadSeconds":60}}),
            ),
        )
        .unwrap();
    assert_eq!(response.status, 200);
    let b = body(response);
    assert_eq!(b["status"]["provider"], "creator-local");
    assert_eq!(b["runtimeSettings"]["idleUnloadSeconds"], 60);
    assert_eq!(b["inferenceRuntime"]["status"], expected_inference_status());
    assert!(b["jobs"].is_array());
    assert!(b["compatibility"].is_array());
}
#[test]
fn discovery_receipts_are_installed_without_a_browse_intent_register() {
    use sha2::{Digest, Sha256};
    let (_d, c) = fixture();
    let root = c.user_data.join("codevalanche-models/hf-fixture");
    std::fs::create_dir_all(&root).unwrap();
    let mut bytes = b"GGUF".to_vec();
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    std::fs::write(root.join("model.gguf"), &bytes).unwrap();
    std::fs::write(root.join("model.json"),serde_json::to_vec(&json!({"tag":"hf.fixture:q4","modelId":"creator-local:hf.fixture:q4","label":"Fixture","repo":"fixture/repo","file":"model.gguf","quant":"Q4_K_M","sizeBytes":bytes.len(),"downloadedAt":"2026-10-28T00:00:00.000Z","sha256":format!("{:x}",Sha256::digest(&bytes)),"source":"discovery"})).unwrap()).unwrap();
    assert_eq!(
        codevalanche_engine_control::store::list_store_models(root.parent().unwrap()).len(),
        1
    );
    let service = super::LocalAiService::new();
    let r = service
        .handle(
            &c,
            &Request::new("GET", "/api/codevalanche-desktop/local-ai", Value::Null),
        )
        .unwrap();
    assert_eq!(
        body(r)["status"]["installedModelIds"],
        json!(["creator-local:hf.fixture:q4"])
    );
    let r = service
        .handle(
            &c,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({"action":"start_model","modelId":"creator-local:hf.fixture:q4"}),
            ),
        )
        .unwrap();
    assert_eq!(r.status, 412);
}

#[test]
fn valid_runtime_patch_recovers_torn_json_only_after_all_validation_and_preserves_bytes() {
    let (_d, c) = fixture();
    let path = c
        .user_data
        .join("codevalanche-local-ai-runtime-settings.json");
    let torn = b"{\"format\":";
    std::fs::write(&path, torn).unwrap();
    assert!(settings::write(&c, &json!({"idleUnloadSeconds":1}), &[]).is_err());
    assert_eq!(std::fs::read_dir(&c.user_data).unwrap().count(), 1);
    settings::write(&c, &json!({"idleUnloadSeconds":60}), &[]).unwrap();
    assert_eq!(settings::read(&c).unwrap()["idleUnloadSeconds"], 60);
    let backups = std::fs::read_dir(&c.user_data)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
        .collect::<Vec<_>>();
    assert_eq!(backups.len(), 1);
    assert_eq!(std::fs::read(backups[0].path()).unwrap(), torn);
}

#[test]
fn continue_gate_does_not_treat_damaged_persisted_entries_as_verified_switches() {
    let (_d, c) = fixture();
    let path = c.user_data.join("remote-kill-switch.json");
    for doc in [
        json!({"schema":"codevalanche.remote-kill-switch@1","features":{"continueLocal":{"disabled":true,"issuedAtMs":100}}}),
        json!({"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":100,"features":{"continueLocal":{"disabled":true}}}),
        json!({"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":100,"features":{"continueLocal":{"disabled":true,"issuedAtMs":1.5}}}),
    ] {
        std::fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(continue_enabled(&c), "invalid document {doc}");
    }
}

#[test]
fn reveal_resolution_uses_native_catalog_paths_without_reading_model_bytes() {
    let (_d, c) = fixture();
    let entry = load_catalog().unwrap().remove(0);
    let file = model_store(&c).unwrap().join(&entry.id).join(&entry.file);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    assert!(engine::reveal_target(&c, &entry.model_id).is_err());
    std::fs::write(&file, b"fixture").unwrap();
    assert_eq!(engine::reveal_target(&c, &entry.model_id).unwrap(), file);
    assert!(engine::reveal_target(&c, "creator-local:unknown").is_err());
}
/// Check of 1.1.56 (11 Nov 2026): Settings started a second local engine in
/// the app's own process; a conversation's engine (engine-control) then could
/// not bind the engine port and the run ended "Failed" with no answer. There
/// is one engine now: Settings reads, starts, stops and recovers through the
/// one owner the app composes, and without it reports a stopped engine and
/// refuses rather than starting its own.
#[test]
fn settings_drives_the_one_engine_and_never_starts_one_of_its_own() {
    use engine::{EngineOwner, EngineRuntime};
    use std::sync::Mutex;
    #[derive(Default)]
    struct OneEngine {
        calls: Mutex<Vec<String>>,
        status: Mutex<Option<Value>>,
    }
    impl EngineOwner for OneEngine {
        fn status(&self) -> Option<Value> {
            self.status.lock().unwrap().clone()
        }
        fn start(&self, model_id: &str, replan: bool) -> Result<(), super::LocalError> {
            self.calls.lock().unwrap().push(format!("start {model_id} {replan}"));
            *self.status.lock().unwrap() = Some(json!({"status":"ready","tag":"fixture:q4","modelLoaded":true,"modelReady":true,"activeRequests":0,"activeRounds":0,"generation":3}));
            Ok(())
        }
        fn stop_model(&self, tag: &str) -> Result<(), super::LocalError> {
            self.calls.lock().unwrap().push(format!("stop {tag}"));
            Ok(())
        }
        fn recover(&self) -> Result<(), super::LocalError> {
            self.calls.lock().unwrap().push("recover".into());
            Ok(())
        }
        fn refresh_inference_runtime(&self) -> Result<(), super::LocalError> {
            self.calls.lock().unwrap().push("refresh".into());
            Ok(())
        }
        fn shutdown(&self) {
            self.calls.lock().unwrap().push("shutdown".into());
        }
    }
    let (_d, c) = fixture();
    std::fs::create_dir_all(c.user_data.join("codevalanche-engine")).unwrap();
    std::fs::write(c.user_data.join("codevalanche-engine/.path-check"), b"x").unwrap();
    let settings = Arc::new(EngineRuntime::new());
    let entry = codevalanche_engine_control::catalog::CatalogEntry {
        id: "fixture".into(), tag: "fixture:q4".into(), label: "Fixture".into(), repo: "r".into(), file: "f.gguf".into(), quant: "q4".into(),
        size_bytes: 1, sha256: "0".repeat(64), download_url: "https://example.invalid/f.gguf".into(), architecture_runnable: true,
        model_id: "fixture-model".into(), chat_template: None, extra_parts: Vec::new(),
    };
    assert_eq!(settings.snapshot(&c).unwrap()["status"], "installed_stopped", "no engine composed: nothing runs");
    let refused = settings.execute(&c, "stop_model", Some(&entry), &json!({"modelId":"fixture-model"})).unwrap_err();
    assert_eq!(refused.code, "codevalanche_local_engine_unreachable", "no engine of its own to act on");
    let one = Arc::new(OneEngine::default());
    settings.set_owner(one.clone());
    // What a conversation (or this Settings page) loaded in the one engine.
    one.start("fixture-model", false).unwrap();
    one.calls.lock().unwrap().clear();
    let ready = settings.snapshot(&c).unwrap();
    assert_eq!(ready["status"], "ready", "Settings shows the one engine's own state");
    assert_eq!(ready["tag"], "fixture:q4");
    let busy = settings.execute(&c, "remove", Some(&entry), &json!({"modelId":"fixture-model"})).unwrap_err();
    assert_eq!(busy.code, "registry_model_busy", "a model the one engine holds is not removed");
    settings.execute(&c, "stop_model", Some(&entry), &json!({"modelId":"fixture-model"})).unwrap();
    settings.execute(&c, "recover_runtime", None, &json!({})).unwrap();
    settings.execute(&c, "remove", None, &json!({"modelId":"codevalanche-engine"})).unwrap();
    assert_eq!(*one.calls.lock().unwrap(), ["stop fixture:q4", "recover", "shutdown"]);
}

/// 1.1.70 Astra #11: "Restart engine" restarts the one engine and reports its
/// state after that, never the old one; a refused restart is an error.
#[test]
fn n10_r9_11_restart_engine_restarts_and_reads_the_fresh_state() {
    use engine::{EngineOwner, EngineRuntime};
    use std::sync::Mutex;
    struct OneEngine {
        calls: Mutex<Vec<String>>,
        status: Mutex<Option<Value>>,
        refuse: bool,
    }
    impl EngineOwner for OneEngine {
        fn status(&self) -> Option<Value> { self.status.lock().unwrap().clone() }
        fn start(&self, _: &str, _: bool) -> Result<(), super::LocalError> { Ok(()) }
        fn stop_model(&self, _: &str) -> Result<(), super::LocalError> { Ok(()) }
        fn recover(&self) -> Result<(), super::LocalError> {
            self.calls.lock().unwrap().push("recover".into());
            if self.refuse {
                return Err(super::LocalError::new(503, "codevalanche_local_engine_unreachable", "down"));
            }
            *self.status.lock().unwrap() = Some(json!({"status":"installed_stopped","tag":null,"modelLoaded":false,"modelReady":false,"activeRequests":0,"activeRounds":0,"generation":4}));
            Ok(())
        }
        fn refresh_inference_runtime(&self) -> Result<(), super::LocalError> { Ok(()) }
        fn shutdown(&self) {}
    }
    let (_d, c) = fixture();
    std::fs::create_dir_all(c.user_data.join("codevalanche-engine")).unwrap();
    std::fs::write(c.user_data.join("codevalanche-engine/.path-check"), b"x").unwrap();
    for refuse in [false, true] {
        let settings = Arc::new(EngineRuntime::new());
        let one = Arc::new(OneEngine {
            calls: Mutex::new(vec![]),
            status: Mutex::new(Some(json!({"status":"ready","tag":"fixture:q4","modelLoaded":true,"modelReady":true,"activeRequests":0,"activeRounds":0,"generation":3}))),
            refuse,
        });
        settings.set_owner(one.clone());
        let answer = settings.execute(&c, "restart_engine", None, &json!({}));
        assert_eq!(*one.calls.lock().unwrap(), ["recover"], "the engine is really restarted");
        if refuse {
            assert_eq!(answer.unwrap_err().code, "codevalanche_local_engine_unreachable");
        } else {
            let message = answer.unwrap()["message"].as_str().unwrap().to_owned();
            assert!(message.contains("Start the model"), "the state after the restart, not the old ready one: {message}");
        }
    }
}

/// 1.1.70 Astra #4: a model listed as installed from its store receipt can be
/// started even when no Browse index entry names it.
#[test]
fn n10_r9_04_a_listed_receipt_model_resolves_for_start() {
    use sha2::{Digest, Sha256};
    let (_d, c) = fixture();
    let root = c.user_data.join("codevalanche-models/hf-fixture");
    std::fs::create_dir_all(&root).unwrap();
    let mut bytes = b"GGUF".to_vec();
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    std::fs::write(root.join("model.gguf"), &bytes).unwrap();
    std::fs::write(root.join("model.json"),serde_json::to_vec(&json!({"tag":"hf.fixture:q4","modelId":"creator-local:hf.fixture:q4","label":"Fixture","repo":"fixture/repo","file":"model.gguf","quant":"Q4_K_M","sizeBytes":bytes.len(),"downloadedAt":"2026-10-28T00:00:00.000Z","sha256":format!("{:x}",Sha256::digest(&bytes)),"source":"discovery"})).unwrap()).unwrap();
    assert!(super::status::installed_models(&c).iter().any(|m| m.model_id == "creator-local:hf.fixture:q4"), "listed");
    let model = super::lifecycle_model(&c, "creator-local:hf.fixture:q4").expect("a listed model resolves for start");
    assert_eq!(model.tag, "hf.fixture:q4");
    assert!(super::lifecycle_model(&c, "creator-local:nothing:q4").is_none());
}
