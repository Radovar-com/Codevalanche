fn fn2_discovery_gguf() -> Vec<u8> {
    let mut bytes = b"GGUF".to_vec();
    bytes.extend_from_slice(&3u32.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes.extend_from_slice(&0u64.to_le_bytes());
    bytes
}
fn fn2_discovery_artifact(bytes: &[u8]) -> Value {
    use sha2::{Digest, Sha256};
    json!({"repoId":"fixture/model","file":"model.gguf","quant":"Q4_K_M","sizeBytes":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes)),"revision":"a".repeat(40),"displayName":"Fixture","architecture":null,"licenseId":"apache-2.0","emitsReasoningChannel":true})
}
fn fn2_wait_job(owner: &engine::EngineRuntime, ctx: &Context, status: &str) -> Value {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let jobs = owner.jobs(ctx);
        if let Some(job) = jobs.iter().find(|j| j["status"] == status) {
            return job.clone();
        }
        assert!(
            std::time::Instant::now() < until,
            "waiting for {status}: {jobs:?}"
        );
        std::thread::yield_now()
    }
}
#[test]
fn resume_preserves_registered_parts() {
    use sha2::{Digest, Sha256};
    let (_dir, c) = fixture();
    let weights = fn2_discovery_gguf();
    let vision = b"GGUF-vision";
    let mut artifact = fn2_discovery_artifact(&weights);
    artifact["mmproj"] = json!({"file":"mmproj-F16.gguf","sha256":format!("{:x}", Sha256::digest(vision)),"sizeBytes":vision.len()});
    let spec = browse::artifact_spec(&artifact, c.now_ms).unwrap();
    let store = model_store(&c).unwrap();
    crate::storage::write_json_atomic(&c.user_data.join(browse_installs::FILE),
        &json!({"format":browse_installs::FORMAT,"installs":[spec]})).unwrap();
    let id = spec["id"].as_str().unwrap();
    let staging = store.join(".staging").join(id);
    std::fs::create_dir_all(&staging).unwrap();
    for (part, bytes) in [(&spec, weights.as_slice()), (&spec["extraParts"][0], vision.as_slice())] {
        std::fs::write(staging.join(format!("{}.part", part["sha256"].as_str().unwrap())), bytes).unwrap();
    }
    let owner = engine::EngineRuntime::with_retry_delays(vec![]);
    let paused = owner.jobs(&c);
    assert_eq!(paused[0]["status"], "paused");
    owner.execute(&c, "resume", None, &json!({"modelId": spec["modelId"]})).unwrap();
    fn2_wait_job(&owner, &c, "succeeded");
    let installed = store.join(id);
    let receipt = crate::storage::read_json(&installed.join("model.json")).unwrap().unwrap();
    assert_eq!(receipt["splitParts"][0]["sha256"], artifact["mmproj"]["sha256"]);
    assert_eq!(std::fs::read(installed.join("mmproj-F16.gguf")).unwrap(), vision.as_slice());
}

#[test]
fn discovered_download_runs_original_native_store_collision_gate_before_network() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Origin(AtomicUsize);
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(TransportError::Upstream)
        }
    }
    let (_d, mut c) = fixture();
    let origin = Arc::new(Origin(AtomicUsize::new(0)));
    c.transport = origin.clone();
    let bytes = fn2_discovery_gguf();
    let artifact = fn2_discovery_artifact(&bytes);
    let spec = browse::artifact_spec(&artifact, c.now_ms).unwrap();
    let store = model_store(&c).unwrap();
    let old = store.join("older-copy");
    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join("model.gguf"), &bytes).unwrap();
    crate::storage::write_json_atomic(&old.join("model.json"),&json!({"tag":spec["tag"],"modelId":spec["modelId"],"label":"Existing","repo":"fixture/old","file":"model.gguf","quant":"Q4_K_M","sizeBytes":bytes.len(),"downloadedAt":"2026-10-28T00:00:00.000Z","sha256":artifact["sha256"],"source":"discovery"})).unwrap();
    let owner = engine::EngineRuntime::with_retry_delays(vec![]);
    owner
        .execute(
            &c,
            "install_browse_model",
            None,
            &json!({"artifact":artifact}),
        )
        .unwrap();
    let job = fn2_wait_job(&owner, &c, "failed");
    assert!(
        job["error"]
            .as_str()
            .unwrap()
            .contains("artifact_tag_reserved_by_store"),
        "{job}"
    );
    assert_eq!(origin.0.load(Ordering::SeqCst), 0);
    assert!(!store
        .join(spec["id"].as_str().unwrap())
        .join("model.gguf")
        .exists());
}
#[test]
fn discovered_resume_reuses_immutable_register_coordinates_and_keeps_receipt_provenance() {
    use crate::HttpStreamResponse;
    use std::{
        io::Cursor,
        sync::atomic::{AtomicUsize, Ordering},
    };
    struct Origin {
        bytes: Vec<u8>,
        calls: AtomicUsize,
    }
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, r: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            let first = self.calls.fetch_add(1, Ordering::SeqCst) == 0;
            if first {
                Ok(HttpStreamResponse {
                    status: 200,
                    headers: BTreeMap::new(),
                    reader: Box::new(Cursor::new(self.bytes[..3].to_vec())),
                })
            } else {
                assert_eq!(r.headers["range"], "bytes=3-");
                Ok(HttpStreamResponse {
                    status: 206,
                    headers: BTreeMap::from([(
                        "content-range".into(),
                        format!("bytes 3-{}/{}", self.bytes.len() - 1, self.bytes.len()),
                    )]),
                    reader: Box::new(Cursor::new(self.bytes[3..].to_vec())),
                })
            }
        }
    }
    let (_d, mut c) = fixture();
    let bytes = fn2_discovery_gguf();
    c.transport = Arc::new(Origin {
        bytes: bytes.clone(),
        calls: AtomicUsize::new(0),
    });
    let artifact = fn2_discovery_artifact(&bytes);
    let spec = browse::artifact_spec(&artifact, c.now_ms).unwrap();
    let owner = engine::EngineRuntime::with_retry_delays(vec![]);
    owner
        .execute(
            &c,
            "install_browse_model",
            None,
            &json!({"artifact":artifact}),
        )
        .unwrap();
    fn2_wait_job(&owner, &c, "failed");
    owner
        .execute(&c, "resume", None, &json!({"modelId":spec["modelId"]}))
        .unwrap();
    fn2_wait_job(&owner, &c, "succeeded");
    let receipt = crate::storage::read_json(
        &model_store(&c)
            .unwrap()
            .join(spec["id"].as_str().unwrap())
            .join("model.json"),
    )
    .unwrap()
    .unwrap();
    assert_eq!(receipt["source"], "discovery");
    assert_eq!(receipt["sourceRevision"], "a".repeat(40));
    assert_eq!(receipt["sourceUrl"], spec["url"]);
    assert_eq!(receipt["license"], "apache-2.0");
    assert_eq!(receipt["emitsReasoningChannel"], true);
}

#[test]
fn catalog_recommendations_respect_saved_limits_even_with_plenty_of_memory() {
    let (_dir, ctx) = fixture();
    let catalog = load_catalog().unwrap();
    let starter = catalog.iter().find(|m| m.tag == "qwen3.8:27b").unwrap();
    for limit in [starter.total_size_bytes(), starter.total_size_bytes() - 1, 8_000_000_000] {
        settings::write(&ctx, &json!({"loadGuardrails":"custom","customMaxModelBytes":limit}), &[]).unwrap();
        let response = status::build_with_probe(&ctx, Value::Null, vec![], &json!({}), || {
            codevalanche_engine_control::hardware::HardwareProfile {
                total_ram_bytes: Some(64 << 30), available_ram_bytes: Some(64 << 30), logical_cpu_count: 8,
                physical_cpu_count: 4, gpus: vec![], primary_gpu_index: None, gpu_probe_status: "observed",
                gpu_vram_source: None,
            }
        }).unwrap();
        let rows = response["hardware"]["agentModels"].as_array().unwrap();
        assert!(!rows.is_empty());
        for row in rows {
            let model = catalog.iter().find(|m| row["modelId"] == m.model_id).unwrap();
            assert_eq!(row["withinLoadBudget"], model.total_size_bytes() <= limit);
            if model.model_id == starter.model_id {
                assert_eq!(row["verdict"], "runnable");
                assert_eq!(row["withinLoadBudget"] == true, response["firstRun"]["hardwareVerdict"] != "insufficient");
            }
        }
    }
}

/// An ordinary laptop is offered the model that fits it, with one download the
/// card, the button and the size all name.
#[test]
fn first_run_offers_the_small_starter_where_the_large_one_does_not_fit() {
    let (_dir, ctx) = fixture();
    let gpu = |gib: u64| codevalanche_engine_control::hardware::GpuAdapter {
        name: "Fixture GPU".into(), driver_version: None, vram_bytes: gib << 30, integrated: false,
    };
    for (ram, card, expected, size) in [
        (Some(16), None, "creator-local:qwen3.5:9b", "5.7 GB"),
        (Some(32), None, "creator-local:qwen3.5:9b", "5.7 GB"),
        (Some(32), Some(8), "creator-local:qwen3.5:9b", "5.7 GB"),
        (None, None, "creator-local:qwen3.5:9b", "5.7 GB"),
        (Some(64), None, "creator-local:qwen3.8:27b", "16 GB"),
        (Some(32), Some(24), "creator-local:qwen3.8:27b", "16 GB"),
    ] {
        let response = status::build_with_probe(&ctx, Value::Null, vec![], &json!({}), || {
            let ram = ram.map(|gib: u64| gib << 30);
            codevalanche_engine_control::hardware::HardwareProfile {
                total_ram_bytes: ram, available_ram_bytes: ram, logical_cpu_count: 8,
                physical_cpu_count: 4, gpus: card.map(gpu).into_iter().collect(),
                primary_gpu_index: card.map(|_| 0), gpu_probe_status: "observed", gpu_vram_source: None,
            }
        }).unwrap();
        let step = &response["firstRun"];
        assert_eq!(step["primaryAction"]["modelId"], expected, "{ram:?} {card:?}");
        assert_eq!(step["starterLaunch"]["modelId"], expected);
        assert!(step["primaryAction"]["label"].as_str().unwrap().contains(size), "{step}");
    }
}

#[test]
fn catalog_fit_reaches_settings() {
    let (_dir, ctx) = fixture();
    for (ram, expected) in [(Some(128u64 << 30), "runnable"), (Some(4u64 << 30), "insufficient"), (None, "unverified")] {
        let response = status::build_with_probe(&ctx, Value::Null, vec![], &json!({}), || {
            codevalanche_engine_control::hardware::HardwareProfile {
                total_ram_bytes: ram, available_ram_bytes: ram, logical_cpu_count: 8,
                physical_cpu_count: 4, gpus: vec![], primary_gpu_index: None, gpu_probe_status: "observed",
                gpu_vram_source: None,
            }
        }).unwrap();
        let fits = response["hardware"]["agentModels"].as_array().unwrap();
        let catalog = response["status"]["catalog"].as_array().unwrap().iter()
            .flat_map(|section| section["models"].as_array().unwrap())
            .filter(|model| model["downloadable"] == true && model["cloudOnly"] == false)
            .collect::<Vec<_>>();
        assert!(!catalog.is_empty());
        for model in catalog {
            let fit = fits.iter().find(|row| row["modelId"] == model["modelId"]).expect("missing catalog estimate");
            assert_eq!(fit["verdict"], expected, "{model}");
        }
    }
}

/// Bug 11: the Qwen4 repository layout (unsloth/Qwen4-35B-A3B-GGUF at
/// 85a51187d9): quants live one per folder and the large ones are split into
/// `-0000i-of-0000N.gguf` parts. Each complete set is ONE download option
/// carrying every part; the multi-token-prediction head and nested files are
/// not options. Before the fix the projection listed nothing.
#[test]
fn bug11_folder_per_quant_split_sets_are_one_option_each() {
    let lfs = |sha: char, size: u64| json!({"sha256": sha.to_string().repeat(64), "size": size});
    let raw = json!({
        "id": "unsloth/Qwen4-35B-A3B-GGUF",
        "sha": "85a51187d937d87d799be9a10fa30732ee31432c",
        "gguf": {"architecture": "qwen4exp"},
        "siblings": [
            {"rfilename": "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf", "lfs": lfs('b', 7)},
            {"rfilename": "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf", "lfs": lfs('a', 10)},
            {"rfilename": "BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf", "lfs": lfs('c', 5)},
            {"rfilename": "BF16/Qwen4-35B-A3B-BF16-00003-of-00003.gguf", "lfs": lfs('d', 5)},
            {"rfilename": "Q8_0/Qwen4-35B-A3B-Q8_0.gguf", "lfs": lfs('e', 9)},
            {"rfilename": "MTP/mtp-Qwen4-35B-A3B-Q8_0.gguf", "lfs": lfs('f', 3)},
            {"rfilename": "mmproj-BF16.gguf", "lfs": lfs('1', 2)},
            {"rfilename": "a/b/deep.gguf", "lfs": lfs('2', 2)},
            {"rfilename": "engram/x.gguf_file", "lfs": lfs('3', 2)}
        ]
    });
    let detail = browse::normalize_detail(&raw, &json!({}));
    let quants = detail["quants"].as_array().unwrap();
    let split = quants.iter().find(|q| q["quant"] == "UD-Q4_K_M").expect("the split set is an option");
    assert_eq!(split["file"], "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf");
    assert_eq!(split["sizeBytes"], 17, "the option weighs the whole set");
    assert_eq!(split["sha256"], "a".repeat(64));
    assert_eq!(split["parts"].as_array().unwrap().len(), 2);
    assert_eq!(split["parts"][1]["file"], "UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf");
    assert!(quants.iter().any(|q| q["quant"] == "Q8_0" && q["file"] == "Q8_0/Qwen4-35B-A3B-Q8_0.gguf"));
    assert_eq!(quants.len(), 2, "no MTP head, no incomplete BF16 set, no nested file: {quants:?}");
    assert_eq!(detail["shardedFileCount"], 2, "only the incomplete set's parts stay unlisted");
    assert_eq!(detail["mmprojFiles"].as_array().unwrap().len(), 1);
}

/// Bug 11: installing a split option downloads EVERY part from its folder,
/// verifies each, and publishes the set side by side so llama.cpp can load it
/// from the first part; the installed model reads back as one model.
#[test]
fn bug11_a_split_option_downloads_every_part_and_installs_one_model() {
    use crate::HttpStreamResponse;
    use sha2::{Digest, Sha256};
    use std::io::Cursor;
    struct Origin(BTreeMap<String, Vec<u8>>);
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, r: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            let name = r.url.rsplit('/').next().unwrap().to_string();
            assert!(r.url.contains("/resolve/") && r.url.contains("/UD-Q4_K_M/"), "{}", r.url);
            let bytes = self.0.get(&name).unwrap_or_else(|| panic!("unexpected {}", r.url)).clone();
            Ok(HttpStreamResponse { status: 200, headers: BTreeMap::new(), reader: Box::new(Cursor::new(bytes)) })
        }
    }
    let first = fn2_discovery_gguf();
    let second = b"second part bytes".to_vec();
    let names = ["Fixture-UD-Q4_K_M-00001-of-00002.gguf", "Fixture-UD-Q4_K_M-00002-of-00002.gguf"];
    let (_d, mut c) = fixture();
    c.transport = Arc::new(Origin(BTreeMap::from([
        (names[0].to_string(), first.clone()),
        (names[1].to_string(), second.clone()),
    ])));
    let digest = |b: &[u8]| format!("{:x}", Sha256::digest(b));
    let parts = json!([
        {"file": format!("UD-Q4_K_M/{}", names[0]), "sha256": digest(&first), "sizeBytes": first.len()},
        {"file": format!("UD-Q4_K_M/{}", names[1]), "sha256": digest(&second), "sizeBytes": second.len()}
    ]);
    let mut artifact = fn2_discovery_artifact(&first);
    artifact["file"] = json!(format!("UD-Q4_K_M/{}", names[0]));
    artifact["quant"] = json!("UD-Q4_K_M");
    artifact["sizeBytes"] = json!(first.len() + second.len());
    artifact["parts"] = parts.clone();
    let spec = browse::artifact_spec(&artifact, c.now_ms).expect("a complete split set is accepted");
    // A set missing a part is refused before any byte moves.
    let mut lone = artifact.clone();
    lone["parts"] = json!([parts[0]]);
    assert!(browse::artifact_spec(&lone, c.now_ms).is_err());
    let owner = engine::EngineRuntime::with_retry_delays(vec![]);
    owner.execute(&c, "install_browse_model", None, &json!({"artifact": artifact})).unwrap();
    fn2_wait_job(&owner, &c, "succeeded");
    let dir = model_store(&c).unwrap().join(spec["id"].as_str().unwrap());
    assert_eq!(std::fs::read(dir.join(names[0])).unwrap(), first);
    assert_eq!(std::fs::read(dir.join(names[1])).unwrap(), second);
    let receipt = crate::storage::read_json(&dir.join("model.json")).unwrap().unwrap();
    assert_eq!(receipt["file"], names[0], "llama.cpp starts from the first part");
    assert_eq!(receipt["totalSizeBytes"], first.len() + second.len());
    assert_eq!(receipt["splitParts"][0]["file"], names[1]);
}

/// COR-L (owner, 5 Dec 2026): Cancel on a running Hugging Face download stops
/// the writer, removes the staged part and the discovery register entry, so a
/// fresh owner (an app restart) has nothing to resume.
#[test]
fn cor_l_cancel_removes_the_partial_and_the_resume_record_and_a_restart_does_not_resume() {
    use crate::HttpStreamResponse;
    struct Slow;
    impl std::io::Read for Slow {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            std::thread::sleep(std::time::Duration::from_millis(5));
            if buf.is_empty() { return Ok(0) }
            buf[0] = 0;
            Ok(1)
        }
    }
    struct Origin;
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, _: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            Ok(HttpStreamResponse { status: 200, headers: BTreeMap::new(), reader: Box::new(Slow) })
        }
    }
    let (_d, mut c) = fixture();
    c.transport = Arc::new(Origin);
    let mut bytes = fn2_discovery_gguf();
    bytes.resize(1 << 20, 0);
    let artifact = fn2_discovery_artifact(&bytes);
    let spec = browse::artifact_spec(&artifact, c.now_ms).unwrap();
    let partial = model_store(&c).unwrap().join(".staging").join(spec["id"].as_str().unwrap())
        .join(format!("{}.part", spec["sha256"].as_str().unwrap()));
    let owner = engine::EngineRuntime::with_retry_delays(vec![]);
    owner.execute(&c, "install_browse_model", None, &json!({"artifact": artifact})).unwrap();
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !(partial.is_file() && std::fs::metadata(&partial).map(|m| m.len() > 0).unwrap_or(false)) {
        assert!(std::time::Instant::now() < until, "the download never wrote a partial: {:?}", owner.jobs(&c));
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    owner.execute(&c, "cancel", None, &json!({"modelId": spec["modelId"]})).unwrap();
    assert_eq!(fn2_wait_job(&owner, &c, "canceled")["modelId"], spec["modelId"]);
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(!partial.exists(), "the staged part is removed");
    assert!(browse_installs::find(&c.user_data, spec["modelId"].as_str().unwrap()).is_none(), "the resume record is removed");
    let restarted = engine::EngineRuntime::with_retry_delays(vec![]);
    assert!(restarted.jobs(&c).iter().all(|j| j["modelId"] != spec["modelId"]), "a restart shows no card");
    assert!(restarted.execute(&c, "resume", None, &json!({"modelId": spec["modelId"]})).is_err(), "and nothing to resume");
    assert!(!partial.exists());
}

/// COR-L: a paused download the restart seeded back from its staged part is
/// canceled for good: the part goes, and the next restart seeds nothing.
#[test]
fn cor_l_cancel_of_a_seeded_paused_download_does_not_come_back_after_restart() {
    let (_d, c) = fixture();
    let entry = load_catalog().unwrap().into_iter().find(|e| e.sha256.len() == 64 && e.size_bytes > 16).unwrap();
    let partial = codevalanche_engine_control::transfer::staging_partial_path(&model_store(&c).unwrap(), &entry);
    std::fs::create_dir_all(partial.parent().unwrap()).unwrap();
    std::fs::write(&partial, b"0123456789").unwrap();
    let owner = engine::EngineRuntime::with_retry_delays(vec![]);
    assert!(owner.jobs(&c).iter().any(|j| j["modelId"] == entry.model_id.as_str() && j["status"] == "paused"), "the restart seeds a paused card");
    owner.execute(&c, "cancel", Some(&entry), &json!({"modelId": entry.model_id})).unwrap();
    assert!(!partial.exists(), "the staged part is removed");
    let restarted = engine::EngineRuntime::with_retry_delays(vec![]);
    assert!(restarted.jobs(&c).iter().all(|j| j["modelId"] != entry.model_id.as_str()), "the next restart seeds nothing");
}
