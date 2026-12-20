use super::*;
fn entry() -> CatalogEntry {
    CatalogEntry { id:"fixture".into(), tag:"fixture".into(), model_id:"creator-local:fixture".into(),
        label:"Fixture".into(), repo:"synthetic".into(), file:"fixture.gguf".into(), quant:"fixture".into(),
        size_bytes:4, sha256:"a".repeat(64), download_url:String::new(), architecture_runnable:true, chat_template:None, extra_parts: Vec::new() }
}
fn document(entry: &CatalogEntry, context: u64) -> Value {
    let key = format!("{}@sha256:{}",entry.model_id,entry.sha256);
    json!({"format":crate::RUNTIME_SETTINGS_FORMAT,"settings":{"loadGuardrails":"off"},
        "modelSettings":{key:{"binding":{"modelId":entry.model_id,"artifactSha256":entry.sha256},
            "settings":{"contextTokens":context,"keepInMemory":false,"parallelRequests":2,
                "sampling":{"topK":17,"temperature":0.7},"kvCachePreference":"disable_quantization"}}}})
}
#[test]
fn snapshot_captures_one_document_and_key_tracks_actual_inputs() {
    let entry=entry(); let mut doc=document(&entry,32768);
    let a=RuntimeSettingsSnapshot::from_document(&entry,&doc).unwrap();
    let key=format!("{}@sha256:{}",entry.model_id,entry.sha256);
    doc["modelSettings"][&key]["settings"]["contextTokens"]=json!(16384);
    let b=RuntimeSettingsSnapshot::from_document(&entry,&doc).unwrap();
    assert_eq!(a.context_tokens(),Some(32768));
    assert_eq!(a.keep_in_memory(),Some(false));
    assert_eq!(a.parallel_requests(),Some(2));
    assert_eq!(a.sampling().unwrap()["topK"],17);
    assert_eq!(a.kv_cache_preference(),ModelKvCachePreference::DisableQuantization);
    assert_ne!(a.input_key(),b.input_key());
    assert_eq!(b.context_tokens(),Some(16384));
    let restored=RuntimeSettingsSnapshot::from_document(&entry,&document(&entry,32768)).unwrap();
    assert_eq!(a.input_key(),restored.input_key());
    assert_ne!(b.input_key(),restored.input_key(),"store the consumed capture's key, never a prior ambient observation");
}
#[test]
fn snapshot_binding_is_exact_and_the_load_guardrail_mode_never_enters_the_key() {
    let entry=entry();let snapshot=RuntimeSettingsSnapshot::from_document(&entry,&document(&entry,32768)).unwrap();
    snapshot.ensure_binding(&entry).unwrap();
    let mut other=entry.clone();other.sha256="b".repeat(64);
    assert!(snapshot.ensure_binding(&other).is_err());
    other=entry.clone();other.model_id.push_str("-other");
    assert!(snapshot.ensure_binding(&other).is_err());
    let mut changed=document(&entry,32768);changed["settings"]["loadGuardrails"]=json!("strict");
    assert_eq!(RuntimeSettingsSnapshot::from_document(&entry,&changed).unwrap().input_key(),snapshot.input_key());
}
#[test]
fn snapshot_missing_preferences_stay_automatic() {
    let entry=entry();let auto=RuntimeSettingsSnapshot::from_document(&entry,&json!({})).unwrap();
    assert_eq!(auto.context_tokens(),None);assert_eq!(auto.keep_in_memory(),None);
    assert_eq!(auto.parallel_requests(),None);assert!(auto.sampling().is_none());
    assert_eq!(auto.kv_cache_preference(),ModelKvCachePreference::Automatic);
}
#[test]
fn snapshot_capture_does_not_reread_the_file() {
    const NAME:&str="runtime_settings::snapshot::tests::snapshot_capture_does_not_reread_the_file";
    if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()!=Ok("snapshot") {
        let file=std::env::temp_dir().join(format!("l1-snapshot-settings-{}.json",std::process::id()));
        let output=crate::tests::settings_probe(NAME,&file,"snapshot");let _=std::fs::remove_file(file);
        assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));return;
    }
    let entry=entry();let file=std::env::var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH").unwrap();
    std::fs::write(&file,document(&entry,32768).to_string()).unwrap();
    let capture=capture_runtime_settings(&entry).unwrap();
    std::fs::write(&file,document(&entry,16384).to_string()).unwrap();
    assert_eq!(capture.context_tokens(),Some(32768));
    let changed=capture_runtime_settings(&entry).unwrap();assert_eq!(changed.context_tokens(),Some(16384));
    std::fs::write(&file,"unreadable").unwrap();
    assert!(capture_runtime_settings(&entry).is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(),"unreadable");
}

#[test]
fn snapshot_consumes_the_real_mounted_settings_command_document() {
    const NAME:&str="runtime_settings::snapshot::tests::snapshot_consumes_the_real_mounted_settings_command_document";
    if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()!=Ok("mounted-command") {
        let file=std::env::temp_dir().join(format!("l1-mounted-command-settings-{}.json",std::process::id()));
        // This fixture is emitted by the real mounted UI -> serializer -> POST -> writer test.
        std::fs::write(&file,include_bytes!("runtime_settings_command_fixture.json")).unwrap();
        let output=crate::tests::settings_probe(NAME,&file,"mounted-command");let _=std::fs::remove_file(file);
        assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));return;
    }
    let mut entry=entry();entry.model_id="creator-local:wire-fixture".into();entry.tag="wire-fixture".into();
    let capture=capture_runtime_settings(&entry).unwrap();
    assert_eq!(capture.context_tokens(),Some(65536));
    assert_eq!(capture.keep_in_memory(),Some(true));assert_eq!(capture.parallel_requests(),Some(2));
    assert_eq!(capture.kv_cache_preference(),ModelKvCachePreference::DisableQuantization);
    assert_eq!(capture.sampling().unwrap()["topK"],17);
}
