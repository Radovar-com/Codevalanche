use super::*;
#[test]
fn l1_exact_artifact_and_model_id_required() {
    let digest = "a".repeat(64);
    let key = format!("one@sha256:{digest}");
    let document = json!({"modelSettings": {&key: {"binding": {"modelId":"one", "artifactSha256":digest},
        "settings":{"contextTokens":131072,"parallelRequests":2}}}});
    assert_eq!(model_settings(&document, "one", &digest).unwrap()["contextTokens"], 131072);
    assert_eq!(model_settings(&document, "two", &digest).unwrap(), automatic());
    assert_eq!(model_settings(&document, "one", &"b".repeat(64)).unwrap(), automatic());
    let mut wrong = document;
    wrong["modelSettings"][&key]["binding"]["modelId"] = json!("two");
    assert!(model_settings(&wrong, "one", &digest).is_err());
}
#[test]
fn l1_unknown_or_invalid_model_settings_refuse_without_a_downgrade() {
    let digest = "a".repeat(64);
    let key = format!("one@sha256:{digest}");
    for settings in [json!({"contextTokens":1}), json!({"future":null}), json!({"sampling":{"topP":2}}), json!({"kvCachePreference":"q8_always"})] {
        let document = json!({"modelSettings": {&key: {"binding":{"modelId":"one","artifactSha256":digest},"settings":settings}}});
        assert!(model_settings(&document, "one", &digest).is_err());
    }
}

#[test]
fn l1_manual_knobs_without_a_launch_consumer_are_visible_to_the_launch_check() {
    if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()!=Ok("unsupported-options") {
        let file=std::env::temp_dir().join(format!("l1-unsupported-settings-{}.json",std::process::id()));
        let output=crate::tests::settings_probe("runtime_settings::tests::l1_manual_knobs_without_a_launch_consumer_are_visible_to_the_launch_check",&file,"unsupported-options");
        let _=std::fs::remove_file(file);
        assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));
        return;
    }
    let entry = CatalogEntry { id:"fixture".into(), tag:"fixture".into(), model_id:"creator-local:fixture".into(),
        label:"Fixture".into(), repo:"synthetic".into(), file:"fixture.gguf".into(), quant:"fixture".into(),
        size_bytes:4, sha256:"a".repeat(64), download_url:String::new(), architecture_runnable:true, chat_template:None, extra_parts: Vec::new() };
    let file=std::env::var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH").unwrap();
    let key = format!("{}@sha256:{}",entry.model_id,entry.sha256);
    let mut refusals = Vec::new();
    for settings in [json!({"keepInMemory":true}),json!({"parallelRequests":2}),json!({"sampling":{"temperature":0.8}}),json!({"kvCachePreference":"disable_quantization"})] {
        std::fs::write(&file,json!({"format":RUNTIME_SETTINGS_FORMAT,"settings":{"loadGuardrails":"off"},
            "modelSettings":{&key:{"binding":{"modelId":entry.model_id,"artifactSha256":entry.sha256},"settings":settings}}}).to_string()).unwrap();
        let capture=capture_runtime_settings(&entry).unwrap();
        refusals.push(capture.keep_in_memory()==Some(true)||capture.parallel_requests().is_some_and(|n|n>1)||capture.sampling().is_some()
            ||capture.kv_cache_preference()!=ModelKvCachePreference::Automatic);
    }
    assert_eq!(refusals,vec![true,true,true,true],"every saved manual value the launch cannot apply is reported to the launch check");
}

#[test]
fn l1_guardrail_mode_reader_never_turns_an_unreadable_policy_into_relaxed() {
    if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()!=Ok("guardrail-mode") {
        let file=std::env::temp_dir().join(format!("l1-mode-settings-{}.json",std::process::id()));
        let output=crate::tests::settings_probe("runtime_settings::tests::l1_guardrail_mode_reader_never_turns_an_unreadable_policy_into_relaxed",&file,"guardrail-mode");
        let _=std::fs::remove_file(file);
        assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));
        return;
    }
    let file=std::env::var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH").unwrap();
    let raw=json!({"format":"future-format","settings":{"loadGuardrails":"off"}}).to_string();
    std::fs::write(&file,&raw).unwrap();
    assert_eq!(saved_load_guardrail_mode(),"unavailable","an unreadable Off policy must not silently become Relaxed");
    assert!(saved_load_guardrail_mode_checked().is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(),raw);
    for mode in ["off","relaxed","balanced","strict","custom"] {
        std::fs::write(&file,json!({"format":RUNTIME_SETTINGS_FORMAT,"settings":{"loadGuardrails":mode}}).to_string()).unwrap();
        assert_eq!(saved_load_guardrail_mode_checked().unwrap(),mode);
    }
    for invalid in [json!("future-mode"),json!(true),json!(null)] {
        let raw=json!({"format":RUNTIME_SETTINGS_FORMAT,"settings":{"loadGuardrails":invalid}}).to_string();
        std::fs::write(&file,&raw).unwrap();assert!(saved_load_guardrail_mode_checked().is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(),raw);
    }
    std::fs::write(&file,json!({"format":RUNTIME_SETTINGS_FORMAT,"settings":{}}).to_string()).unwrap();
    assert_eq!(saved_load_guardrail_mode_checked().unwrap(),"relaxed","known absent setting keeps the default");
    for field in ["settings","modelSettings"] {
        let mut document=json!({"format":RUNTIME_SETTINGS_FORMAT,"settings":{"loadGuardrails":"off"}});
        document[field]=json!([]);let raw=document.to_string();std::fs::write(&file,&raw).unwrap();
        assert!(saved_load_guardrail_mode_checked().is_err(),"an incompatible {field} container cannot become a default policy");
        assert_eq!(std::fs::read_to_string(&file).unwrap(),raw);
    }
}

#[test]
fn saved_default_context_tokens_respects_explicit_fields_so_automatic_never_falls_back_to_8k() {
    let automatic_with_legacy_field = json!({
        "format": RUNTIME_SETTINGS_FORMAT,
        "settings": {"defaultContextTokens": 8192},
        "explicitFields": []
    });
    assert_eq!(
        saved_default_context_tokens(&automatic_with_legacy_field),
        None,
        "Automatic mode (explicitFields without defaultContextTokens) must never pin new models to 8192"
    );

    let explicit_doc = json!({
        "format": RUNTIME_SETTINGS_FORMAT,
        "settings": {"defaultContextTokens": 32768},
        "explicitFields": ["defaultContextTokens"]
    });
    assert_eq!(saved_default_context_tokens(&explicit_doc), Some(32768));

    let legacy_without_explicit_fields = json!({
        "format": RUNTIME_SETTINGS_FORMAT,
        "settings": {"defaultContextTokens": 32768}
    });
    assert_eq!(saved_default_context_tokens(&legacy_without_explicit_fields), Some(32768));
}

#[test]
fn a_saved_setting_is_accepted_and_refused_as_on_the_screen() {
    // The same cases as tests/contracts/shared-calculations.test.mts.
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/shared-calculations/local-model-settings.json"
    )).unwrap();
    let digest = "a".repeat(64);
    for case in cases {
        let record = json!({"binding": {"modelId": "m", "artifactSha256": digest}, "settings": case["patch"]});
        let document = json!({"modelSettings": {format!("m@sha256:{digest}"): record}});
        assert_eq!(model_settings(&document, "m", &digest).is_ok(), case["valid"] == true, "{}", case["patch"]);
    }
}
