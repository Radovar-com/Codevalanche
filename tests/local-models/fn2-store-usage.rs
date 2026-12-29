fn legacy_store_after_same_size_rewrite(
    time_delta: std::time::Duration,
) -> (tempfile::TempDir, Context, std::path::PathBuf, std::path::PathBuf) {
    let (dir, mut c) = fixture();
    let current = model_store(&c).unwrap();
    let legacy = c.user_data.join("creator-models");
    for root in [&current, &legacy] {
        std::fs::create_dir_all(root.join("model")).unwrap()
    }
    // The logical cache clock and the filesystem modification time are independent.
    let model = current.join("model/model.gguf");
    let write_at = |bytes: &[u8; 9], time: std::time::SystemTime| {
        std::fs::write(&model, bytes).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&model)
            .unwrap()
            .set_modified(time)
            .unwrap();
        let metadata = std::fs::metadata(&model).unwrap();
        assert_eq!(metadata.len(), 9);
        assert_eq!(metadata.modified().unwrap(), time);
    };
    let initial = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
    write_at(b"identical", initial);
    std::fs::write(legacy.join("model/model.gguf"), b"identical").unwrap();
    std::fs::write(legacy.join("only.gguf"), b"only here").unwrap();
    std::fs::write(legacy.join("paused.part"), b"part").unwrap();
    let known = vec!["model".to_owned()];
    let first = store_usage::section(&c, &current, &known);
    assert_eq!(first["legacyStoresPending"], true);
    assert!(first.get("legacyStores").is_none());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let settled = loop {
        let v = store_usage::section(&c, &current, &known);
        if v["legacyStoresPending"] != true {
            break v;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::yield_now()
    };
    let row = &settled["legacyStores"][0];
    assert_eq!(row["root"], legacy.to_string_lossy().as_ref());
    assert_eq!(row["usage"]["totalBytes"], 22);
    assert_eq!(row["reclaimableBytes"], 13);
    assert_eq!(row["reclaimable"].as_array().unwrap().len(), 2);
    assert!(row["reclaimable"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["relativePath"] != "only.gguf"));
    write_at(b"different", initial + time_delta);
    c.now_ms += 15001;
    (dir, c, current, legacy)
}

#[test]
fn legacy_store_duplicate_preview_is_background_fingerprinted_and_exact() {
    let (_dir, c, current, _legacy) =
        legacy_store_after_same_size_rewrite(std::time::Duration::from_secs(120));
    let known = vec!["model".to_owned()];
    let next = store_usage::section(&c, &current, &known);
    assert_eq!(next["legacyStoresPending"], true);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let settled = loop {
        let v = store_usage::section(&c, &current, &known);
        if v["legacyStoresPending"] != true {
            break v;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::yield_now()
    };
    assert_eq!(settled["legacyStores"][0]["reclaimableBytes"], 4);
}

#[test]
fn legacy_store_reclaim_rechecks_content_after_same_size_same_time_rewrite() {
    let (_dir, c, current, legacy) = legacy_store_after_same_size_rewrite(std::time::Duration::ZERO);
    // The preview may reuse its result or refresh it. Reclaim must check the bytes either way.
    let _preview = store_usage::section(&c, &current, &["model".to_owned()]);
    let response = LocalAiService::new()
        .handle(
            &c,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({
                    "action": "reclaim_orphaned_model",
                    "directoryName": "creator-models",
                    "storeRoot": legacy,
                    "confirmationToken": "CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL"
                }),
            ),
        )
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(body(response)["action"]["reclaimedBytes"], 4);
    assert!(!legacy.join("paused.part").exists());
    assert_eq!(std::fs::read(current.join("model/model.gguf")).unwrap(), b"different");
    assert_eq!(std::fs::read(legacy.join("model/model.gguf")).unwrap(), b"identical");
    assert_eq!(std::fs::read(legacy.join("only.gguf")).unwrap(), b"only here");
}

#[test]
fn orphan_reclaim_accepts_only_current_or_actually_discovered_legacy_roots() {
    let (_d, c) = fixture();
    let current = model_store(&c).unwrap();
    let legacy = c.user_data.join("creator-models");
    std::fs::create_dir_all(legacy.join("old-orphan")).unwrap();
    std::fs::write(legacy.join("old-orphan/model.gguf"), b"legacy").unwrap();
    assert_eq!(
        store_usage::reclaim_root(&c, &current, Some(&legacy.to_string_lossy())).unwrap(),
        legacy
    );
    assert!(store_usage::reclaim_root(&c, &current, Some(&c.user_data.to_string_lossy())).is_err());
    let r=LocalAiService::new().handle(&c,&Request::new("POST","/api/codevalanche-desktop/local-ai",json!({"action":"reclaim_orphaned_model","directoryName":"old-orphan","storeRoot":legacy,"confirmationToken":"CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL"}))).unwrap();
    assert_eq!(r.status, 200);
    assert!(!legacy.join("old-orphan").exists());
}
#[test]
fn a_model_installed_from_discover_is_never_an_unclaimed_download() {
    // 6 Dec 2026 (1.1.79): Qwen4 from Discover sat under "Unclaimed downloads"
    // with a Remove button; only the catalog's ids counted as known.
    let (_d, c) = fixture();
    let current = model_store(&c).unwrap();
    let discover = "hf-ggml-org-qwen4-35b-a3b-gguf-q4_k_m";
    std::fs::create_dir_all(current.join(discover)).unwrap();
    std::fs::write(current.join(discover).join("model.gguf"), b"weights").unwrap();
    std::fs::create_dir_all(current.join("old-orphan")).unwrap();
    std::fs::write(current.join("old-orphan/model.gguf"), b"left over").unwrap();
    std::fs::write(
        c.user_data.join("codevalanche-local-ai-browse-installs.json"),
        serde_json::to_vec(&json!({"format":"codevalanche-local-ai-browse-installs/v1","installs":[{"id":discover}]})).unwrap(),
    )
    .unwrap();
    let claimed = status::claimed_model_ids(&c, &[]);
    assert!(claimed.iter().any(|id| id == discover));
    let listed = orphans::orphans_list(&current, &claimed);
    assert!(listed.iter().all(|o| o.directory_name != discover), "a Discover model is not unclaimed");
    assert!(listed.iter().any(|o| o.directory_name == "old-orphan"), "a real leftover still is");
    let refused = LocalAiService::new().handle(&c,&Request::new("POST","/api/codevalanche-desktop/local-ai",json!({"action":"reclaim_orphaned_model","directoryName":discover,"confirmationToken":"CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL"}))).unwrap();
    assert!(refused.status >= 400, "removing a Discover model as unclaimed is refused");
    assert!(current.join(discover).join("model.gguf").exists(), "the Discover model is still on disk");
}
#[test]
fn a_saved_model_without_its_name_stays_in_the_list_under_its_repository() {
    let (_d, c) = fixture();
    let saved = |fields: Value| {
        let mut row = json!({"id":"hf-a","tag":"hf-a","modelId":"creator-local:hf-a","sizeBytes":3});
        row.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        row
    };
    std::fs::write(
        c.user_data.join("codevalanche-local-ai-browse-installs.json"),
        serde_json::to_vec(&json!({"format":"codevalanche-local-ai-browse-installs/v1","installs":[
            saved(json!({"displayName":"Named","repoId":"org/Model-GGUF","quant":"Q4_K_M"})),
            saved(json!({"repoId":"org/Model-GGUF","quant":"Q4_K_M"})),
            saved(json!({"displayName":null})),
        ]})).unwrap(),
    )
    .unwrap();
    let answer = body(LocalAiService::new().handle(&c, &Request::new("GET", "/api/codevalanche-desktop/local-ai", Value::Null)).unwrap());
    let labels: Vec<_> = answer["browseInstalls"].as_array().unwrap().iter().map(|row| row["label"].clone()).collect();
    assert_eq!(labels, ["Named", "Model-GGUF Q4_K_M", "hf-a"]);
}
#[test]
fn legacy_store_reclaim_space_button_reclaims_duplicates_and_partials_without_404() {
    let (_d, c) = fixture();
    let current = model_store(&c).unwrap();
    let legacy = c.user_data.join("creator-models");
    for root in [&current, &legacy] {
        std::fs::create_dir_all(root.join("model")).unwrap();
    }
    std::fs::write(current.join("model/model.gguf"), b"identical").unwrap();
    std::fs::write(legacy.join("model/model.gguf"), b"identical").unwrap();
    std::fs::write(legacy.join("only.gguf"), b"only here").unwrap();
    std::fs::write(legacy.join("paused.part"), b"part").unwrap();

    // The Settings "Reclaim space" button sends directoryName="creator-models" and storeRoot=legacy.
    let response = LocalAiService::new()
        .handle(
            &c,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/local-ai",
                json!({
                    "action": "reclaim_orphaned_model",
                    "directoryName": "creator-models",
                    "storeRoot": legacy,
                    "confirmationToken": "CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL"
                }),
            ),
        )
        .unwrap();
    assert_eq!(response.status, 200, "Reclaim space must not 404: {}", String::from_utf8_lossy(&response.body));
    let payload = body(response);
    assert_eq!(payload["action"]["reclaimedBytes"], json!(13));
    assert!(!legacy.join("model/model.gguf").exists(), "duplicate must be reclaimed");
    assert!(!legacy.join("paused.part").exists(), "partial must be reclaimed");
    assert!(legacy.join("only.gguf").exists(), "unique non-duplicate model must be preserved");
}
