use super::*;
use tempfile::tempdir;

#[path = "connections_mutation_effect_tests.rs"]
mod mutation_effects;
#[path = "connections_deletion_authority_tests.rs"]
mod deletion;
#[path = "connections_address_key_tests.rs"]
mod address_key;

fn authority(
    path: &std::path::Path,
    transport: super::super::connections_publication::ConnectionsTransport,
) -> SecurityStateAuthorityImpl {
    SecurityStateAuthorityImpl::new(SecurityStateConfig {
        user_data_path: path.to_owned(),
        safe_reset: Arc::new(super::super::safe_reset::SafeResetAuthorityImpl::new(
            super::super::safe_reset::SafeResetConfig::unavailable(
                super::super::safe_reset::SafeResetRoots {
                    state_root: path.to_owned(),
                    workspace_storage_root: path.join("workspaces"),
                    allowed_external_roots: vec![path.to_owned()],
                    legacy_settings: None,
                },
            ),
        )),
        sidecar_state: unknown_sidecar_state(),
        reload_secrets: restart_required_reloader(),
    })
    .with_connections_transport(transport)
}
/// The authority as the app runs it with its sidecar up: since 2 Nov 2026 the
/// first keyed instance of a provider becomes its legacy default, so activating
/// it reloads the running sidecar's key, and a running sidecar takes it. Tests
/// about publication use this; the restart-required reloader is for the tests
/// about a stopped sidecar (W69: five Windows tests still assumed no default).
#[cfg(windows)]
fn live_authority(
    path: &std::path::Path,
    transport: super::super::connections_publication::ConnectionsTransport,
) -> SecurityStateAuthorityImpl {
    let mut live = authority(path, transport);
    live.config.reload_secrets = Arc::new(|_kind: &str, _provider_id: &str| true);
    live
}

fn create(a: &SecurityStateAuthorityImpl) -> Value {
    a.invoke("secrets.connectionCreate",&json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai","label":"Synthetic"}))["connection"].clone()
}

#[test]
fn delete_request_is_a_distinct_strict_instance_command() {
    let temp = tempdir().unwrap();
    let a = authority(temp.path(), Arc::new(|_| None));
    let row = create(&a);
    let request = json!({"requestId":uuid::Uuid::new_v4().to_string(),"connectionId":row["connectionId"],"expectedRevision":99,"expectedActivationId":null});
    assert_eq!(a.invoke("secrets.connectionDelete", &request)["error"], "connection_revision_conflict");
    assert_eq!(a.invoke("secrets.connectionsList", &Value::Null)["connections"].as_array().unwrap().len(), 1);
}

#[cfg(windows)]
#[test]
fn exports_native_inventory_trace() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let probes = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..").join(".dev-profile").join("probes");
    std::fs::create_dir_all(&probes).unwrap();
    let temp = tempfile::tempdir_in(&probes).unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let drop_metadata = Arc::new(AtomicBool::new(false));
    let dropping = drop_metadata.clone();
    let base = ready_transport(frames.clone(), Arc::new(AtomicBool::new(true)));
    let transport: super::super::connections_publication::ConnectionsTransport = Arc::new(move |frame| {
        let answer = base(frame);
        if frame["operation"] == "inventory" && dropping.load(Ordering::SeqCst) { None } else { answer }
    });
    let native = live_authority(temp.path(), transport.clone());
    let mut steps = Vec::new();
    let mut call = |name: &str, path: &str, request: Value| {
        let answer = native.invoke(path, &request);
        assert_eq!(answer["ok"], true, "{name}: {answer}");
        assert!(crate::commands::security_state::validate_response(path, &request, &answer).is_ok(), "invalid bridge result: {answer}");
        steps.push(json!({"name":name,"path":path,"request":request,"answer":answer,
            "frames":std::mem::take(&mut *frames.lock().unwrap())}));
        answer
    };
    let a = call("draft-a", "secrets.connectionCreate", json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai","label":"Native A"}))["connection"].clone();
    assert!(!temp.path().join("Local State").exists(), "metadata minted custody");
    let b = call("draft-b", "secrets.connectionCreate", json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai","label":"Native B"}))["connection"].clone();
    let p = call("prepared-a", "secrets.connectionPrepare", json!({"connectionId":a["connectionId"],"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"inventory-synthetic-A"}}));
    let active = call("active-a", "secrets.connectionActivate", json!({"connectionId":a["connectionId"],"expectedRevision":0,"expectedActivationId":null,"mutationId":p["mutationId"]}))["connection"].clone();
    let p = call("prepared-b", "secrets.connectionPrepare", json!({"connectionId":b["connectionId"],"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"inventory-synthetic-B"}}));
    call("discarded-b", "secrets.connectionDiscard", json!({"connectionId":b["connectionId"],"mutationId":p["mutationId"]}));
    let p = call("prepared-disable", "secrets.connectionPrepare", json!({"connectionId":a["connectionId"],"expectedRevision":1,"expectedActivationId":active["activation"]["activationId"],"patch":{"label":"Native renamed","enabledForNewRuns":false},"secret":{"operation":"preserve"}}));
    drop_metadata.store(true, Ordering::SeqCst);
    let answer = call("disabled-metadata-lost", "secrets.connectionActivate", json!({"connectionId":a["connectionId"],"expectedRevision":1,"expectedActivationId":active["activation"]["activationId"],"mutationId":p["mutationId"]}));
    assert_eq!(answer["runtimeState"], "ready");
    assert_eq!(answer["metadataState"], "pending");
    drop_metadata.store(false, Ordering::SeqCst);
    call("read-reconciles-metadata", "secrets.connectionsList", Value::Null);
    let future = call("future-draft", "secrets.connectionCreate", json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai","label":"Future native"}))["connection"].clone();
    drop(call);
    let mut store = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    store.document["connections"][future["connectionId"].as_str().unwrap()]["config"]["runConfig"] = json!({"futurePrivateConfig":"never public"});
    // A future owner would advance its sequence with its durable configuration.
    store.document["storeRevision"] = json!(store.revision() + 1);
    store.document["metadataRevision"] = json!(store.metadata_revision() + 1);
    store.save(temp.path()).unwrap();
    let answer = native.invoke("secrets.connectionsList", &Value::Null);
    assert!(crate::commands::security_state::validate_response("secrets.connectionsList", &Value::Null, &answer).is_ok());
    steps.push(json!({"name":"unsupported-read","path":"secrets.connectionsList","request":null,"answer":answer,"frames":std::mem::take(&mut *frames.lock().unwrap())}));
    let restarted = live_authority(temp.path(), ready_transport(frames.clone(), Arc::new(AtomicBool::new(true))));
    assert!(restarted.republish_connections());
    steps.push(json!({"name":"restart","frames":std::mem::take(&mut *frames.lock().unwrap())}));
    let restarted_again = live_authority(temp.path(), ready_transport(frames.clone(), Arc::new(AtomicBool::new(true))));
    assert!(restarted_again.republish_connections());
    steps.push(json!({"name":"restart-again","frames":std::mem::take(&mut *frames.lock().unwrap())}));
    let trace = json!({"a":a["connectionId"],"b":b["connectionId"],"future":future["connectionId"],"steps":steps});
    for step in trace["steps"].as_array().unwrap() {
        for frame in step["frames"].as_array().unwrap().iter().filter(|frame| frame["operation"] == "inventory") {
            assert!(!frame.to_string().contains("inventory-synthetic"));
            assert!(!frame.to_string().contains("futurePrivateConfig"));
            assert!(!frame.to_string().contains("credentialValue"));
        }
    }
    if let Some(file) = std::env::var_os("CODEVALANCHE_TEST_CONNECTION_INVENTORY_TRACE") {
        let target = std::path::PathBuf::from(file);
        assert!(target.parent().unwrap().canonicalize().unwrap().starts_with(probes.canonicalize().unwrap()));
        std::fs::write(target, serde_json::to_vec(&trace).unwrap()).unwrap();
    }
}

#[test]
fn connection_creation_and_list_are_real_durable_metadata_without_custody_open() {
    let temp = tempdir().unwrap();
    let a = authority(temp.path(), Arc::new(|_| None));
    let row = create(&a);
    assert!(row["connectionId"].as_str().unwrap().starts_with("cvconn_"));
    assert!(
        !temp.path().join("Local State").exists(),
        "metadata unexpectedly minted a crypto key"
    );
    let cold = authority(temp.path(), Arc::new(|_| None));
    assert_eq!(
        cold.invoke("secrets.connectionsList", &Value::Null)["connections"][0],
        row
    );
}

#[cfg(windows)]
#[test]
fn a_missing_fence_ack_cannot_activate_prepared_disk_state() {
    let temp = tempdir().unwrap();
    let a = authority(
        temp.path(),
        Arc::new(|frame| {
            if frame["operation"] == "challenge" {
                Some(json!({"ok":true,"incarnationId":"9b69b583-69c2-4589-aad7-204dfc30c3dc"}))
            } else {
                None
            }
        }),
    );
    let row = create(&a);
    let id = &row["connectionId"];
    let prep=a.invoke("secrets.connectionPrepare",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"native-synthetic-only"}}));
    assert_eq!(prep["ok"], true, "{prep}");
    let activation=a.invoke("secrets.connectionActivate",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prep["mutationId"]}));
    assert_eq!(activation["error"], "connection_publication_failed");
    let cold = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(
        cold.connection(id.as_str().unwrap()).unwrap()["activation"],
        Value::Null
    );
}

#[cfg(windows)]
#[test]
fn fence_precedes_disk_switch_and_failed_publish_reports_pending_without_old_env_reload() {
    let temp = tempdir().unwrap();
    let path = temp.path().to_owned();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let a = authority(
        temp.path(),
        Arc::new(move |frame| {
            recorded
                .lock()
                .unwrap()
                .push(frame["operation"].as_str().unwrap_or("").to_owned());
            match frame["operation"].as_str() {
                Some("challenge") => {
                    Some(json!({"ok":true,"incarnationId":"9b69b583-69c2-4589-aad7-204dfc30c3dc"}))
                }
                Some("fence") => {
                    let store =
                        super::super::connections_store::ConnectionStore::load(&path).unwrap();
                    assert_eq!(
                        store
                            .connection(frame["connectionId"].as_str().unwrap())
                            .unwrap()["activation"],
                        Value::Null
                    );
                    Some(
                        json!({"ok":true,"incarnationId":frame["incarnationId"],"storeEpoch":frame["storeEpoch"],"connectionId":frame["connectionId"],"mutationId":frame["mutationId"],"state":"fenced"}),
                    )
                }
                Some("publish") => {
                    assert_eq!(frame["credentialValue"], "native-synthetic-only");
                    None
                }
                _ => None,
            }
        }),
    );
    let row = create(&a);
    let id = &row["connectionId"];
    let prep=a.invoke("secrets.connectionPrepare",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"native-synthetic-only"}}));
    let activation=a.invoke("secrets.connectionActivate",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prep["mutationId"]}));
    assert_eq!(activation["ok"], true, "{activation}");
    assert_eq!(activation["runtimeState"], "mutation_pending");
    assert_eq!(activation["connection"]["configRevision"], 1);
    assert!(!activation.to_string().contains("native-synthetic-only"));
    assert_eq!(
        calls.lock().unwrap().as_slice(),
        ["challenge", "inventory", "challenge", "inventory", "challenge", "status", "fence", "publish", "status", "challenge", "inventory"]
    );
}

fn ready_transport(
    frames: Arc<Mutex<Vec<Value>>>,
    cold: Arc<std::sync::atomic::AtomicBool>,
) -> super::super::connections_publication::ConnectionsTransport {
    use std::sync::atomic::Ordering;
    Arc::new(move |frame| {
        frames.lock().unwrap().push(frame.clone());
        let base = json!({"ok":true,"incarnationId":"9b69b583-69c2-4589-aad7-204dfc30c3dc"});
        let mut answer = base;
        match frame["operation"].as_str() {
            Some("challenge") => Some(answer),
            Some("inventory") => {
                for key in ["storeEpoch", "storeRevision", "metadataRevision"] { answer[key] = frame[key].clone(); }
                answer["state"] = json!("current");
                Some(answer)
            }
            Some("status") if cold.load(Ordering::SeqCst) => Some(
                json!({"ok":true,"incarnationId":answer["incarnationId"],"connectionId":frame["connectionId"],"storeEpoch":null,"storeRevision":null,"mutationId":null,"activationId":null,"state":"cold"}),
            ),
            Some("snapshot") => {
                cold.store(false, Ordering::SeqCst);
                answer["storeEpoch"] = frame["storeEpoch"].clone();
                answer["storeRevision"] = frame["storeRevision"].clone();
                answer["state"] = json!("ready");
                Some(answer)
            }
            Some("fence") if !cold.load(Ordering::SeqCst) => {
                for key in ["storeEpoch", "connectionId", "mutationId"] {
                    answer[key] = frame[key].clone();
                }
                answer["state"] = json!("fenced");
                if frame["mutationEffect"] == "preserve_active" { answer["mutationEffect"] = frame["mutationEffect"].clone(); }
                Some(answer)
            }
            Some("publish") if !cold.load(Ordering::SeqCst) => {
                for key in ["storeEpoch", "connectionId", "mutationId"] {
                    answer[key] = frame[key].clone();
                }
                answer["activationId"] = frame["activation"]["activationId"].clone();
                answer["state"] = json!("ready");
                if frame["mutationEffect"] == "preserve_active" { answer["mutationEffect"] = frame["mutationEffect"].clone(); }
                Some(answer)
            }
            _ => None,
        }
    })
}

#[cfg(windows)]
#[test]
fn cold_cache_recovery_precedes_first_activation_and_parallel_instances_remain_distinct() {
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let cold = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let a = Arc::new(live_authority(
        temp.path(),
        ready_transport(frames.clone(), cold),
    ));
    let mut threads = Vec::new();
    for label in ["A", "B"] {
        let a = a.clone();
        threads.push(std::thread::spawn(move||{
            let row=a.invoke("secrets.connectionCreate",&json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai","label":label}))["connection"].clone();let id=row["connectionId"].clone();
            let prep=a.invoke("secrets.connectionPrepare",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":format!("native-synthetic-{label}")}}));
            let result=a.invoke("secrets.connectionActivate",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prep["mutationId"]}));
            assert_eq!(result["runtimeState"],"ready","{result}");id
        }));
    }
    let ids: Vec<Value> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    assert_ne!(ids[0], ids[1]);
    let store = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    let custody = super::super::secrets_custody::OsCryptCustody::open(temp.path()).unwrap();
    let rows = store.snapshot(&custody).unwrap()["connections"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .any(|r| r["credentialValue"] == "native-synthetic-A"));
    assert!(rows
        .iter()
        .any(|r| r["credentialValue"] == "native-synthetic-B"));
    let recorded = frames.lock().unwrap();
    let snapshot = recorded
        .iter()
        .position(|f| f["operation"] == "snapshot")
        .unwrap();
    let firstfence = recorded
        .iter()
        .position(|f| f["operation"] == "fence")
        .unwrap();
    assert!(snapshot < firstfence);
}

#[cfg(windows)]
#[test]
fn v2_legacy_mutation_saves_offline_and_reports_unconfirmed_environment_reload() {
    let temp = tempdir().unwrap();
    let a = authority(temp.path(), Arc::new(|_| None));
    let _ = create(&a);
    let mut a = a;
    a.connections_transport = None;
    let reloads = Arc::new(Mutex::new(Vec::new()));
    let recorded = reloads.clone();
    a.config.reload_secrets = Arc::new(move |kind, provider| {
        recorded.lock().unwrap().push((kind.to_owned(), provider.to_owned()));
        false
    });
    let response = a.invoke(
        "secrets.set",
        &json!({"providerId":"openai","value":"native-synthetic-only"}),
    );
    assert_eq!(response["ok"], true);
    assert_eq!(response["runtimeState"], "restart_required");
    assert_eq!(*reloads.lock().unwrap(), vec![("set".to_owned(), "openai".to_owned())]);
    let store = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    let default = store.document["legacyDefaults"]["openai"].as_str().unwrap();
    assert!(store.connection(default).unwrap()["activation"].is_object());
    assert!(store.document["connections"][default]["pending"].is_null());
}

#[cfg(windows)]
#[test]
fn discard_after_fence_crash_reconciles_only_owned_draft_tombstone() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let temp = tempdir().unwrap();
    let path = temp.path().to_owned();
    let crash = Arc::new(AtomicBool::new(true));
    let crash_transport = crash.clone();
    let fence = Arc::new(Mutex::new(None::<Value>));
    let fence_transport = fence.clone();
    let recovery_seen = Arc::new(AtomicBool::new(false));
    let recovery_transport = recovery_seen.clone();
    let a = authority(
        temp.path(),
        Arc::new(move |frame| {
            let incarnation = "9b69b583-69c2-4589-aad7-204dfc30c3dc";
            match frame["operation"].as_str() {
                Some("challenge") => Some(json!({"ok":true,"incarnationId":incarnation})),
                Some("fence") => {
                    *fence_transport.lock().unwrap() = Some(frame.clone());
                    if crash_transport.swap(false, Ordering::SeqCst) {
                        panic!("synthetic process crash after child fence");
                    }
                    Some(
                        json!({"ok":true,"incarnationId":incarnation,"storeEpoch":frame["storeEpoch"],"connectionId":frame["connectionId"],"mutationId":frame["mutationId"],"state":"fenced"}),
                    )
                }
                Some("status") => {
                    let store =
                        super::super::connections_store::ConnectionStore::load(&path).unwrap();
                    let fence = fence_transport.lock().unwrap().clone();
                    let matching = fence.filter(|f| f["connectionId"] == frame["connectionId"]);
                    Some(
                        json!({"ok":true,"incarnationId":incarnation,"storeEpoch":store.epoch(),"storeRevision":store.revision(),"connectionId":frame["connectionId"],"mutationId":matching.as_ref().map(|f|f["mutationId"].clone()),"activationId":null,"state":if matching.is_some(){"fenced"}else{"missing"}}),
                    )
                }
                Some("snapshot") => {
                    let old = fence_transport.lock().unwrap().take().unwrap();
                    assert_eq!(
                        frame["recovery"][old["connectionId"].as_str().unwrap()],
                        old["mutationId"]
                    );
                    assert!(frame["connections"].as_array().unwrap().is_empty());
                    recovery_transport.store(true, Ordering::SeqCst);
                    Some(
                        json!({"ok":true,"incarnationId":incarnation,"storeEpoch":frame["storeEpoch"],"storeRevision":frame["storeRevision"],"state":"ready"}),
                    )
                }
                _ => None,
            }
        }),
    );
    let row = create(&a);
    let id = &row["connectionId"];
    let prep=a.invoke("secrets.connectionPrepare",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"native-synthetic-only"}}));
    let activation = json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prep["mutationId"]});
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || a.invoke("secrets.connectionActivate", &activation)
    ))
    .is_err());
    assert!(fence.lock().unwrap().is_some());
    let discarded = a.invoke(
        "secrets.connectionDiscard",
        &json!({"connectionId":id,"mutationId":prep["mutationId"]}),
    );
    assert_eq!(discarded["ok"], true, "{discarded}");
    assert_eq!(discarded["connection"]["activation"], Value::Null);
    assert_eq!(discarded["connection"]["mutationState"], "idle");
    assert!(recovery_seen.load(Ordering::SeqCst));
    assert!(fence.lock().unwrap().is_none());
}

#[cfg(windows)]
#[test]
fn restart_after_disk_activation_reads_current_custody_without_replacing_oscrypt_key() {
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let ready = ready_transport(
        frames.clone(),
        Arc::new(std::sync::atomic::AtomicBool::new(true)),
    );
    let mut a = live_authority(temp.path(), ready.clone());
    let row = create(&a);
    let id = &row["connectionId"];
    let first=a.invoke("secrets.connectionPrepare",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"native-synthetic-before"}}));
    let first=a.invoke("secrets.connectionActivate",&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":first["mutationId"]}));
    assert_eq!(first["runtimeState"], "ready");
    let key_before = std::fs::read(temp.path().join("Local State")).unwrap();
    a.connections_transport = Some(Arc::new(move |frame| {
        if frame["operation"] == "publish" {
            panic!("synthetic process crash after atomic activation");
        }
        ready(frame)
    }));
    let second=a.invoke("secrets.connectionPrepare",&json!({"connectionId":id,"expectedRevision":1,"expectedActivationId":first["connection"]["activation"]["activationId"],"patch":{},"secret":{"operation":"set","value":"native-synthetic-current"}}));
    let request = json!({"connectionId":id,"expectedRevision":1,"expectedActivationId":first["connection"]["activation"]["activationId"],"mutationId":second["mutationId"]});
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || a.invoke("secrets.connectionActivate", &request)
    ))
    .is_err());
    let pending = super::super::connections_store::ConnectionStore::load(temp.path())
        .unwrap()
        .connection(id.as_str().unwrap())
        .unwrap();
    assert_eq!(pending["configRevision"], 2);
    assert_eq!(pending["mutationState"], "mutation_pending");
    let new_frames = Arc::new(Mutex::new(Vec::new()));
    let cold = live_authority(
        temp.path(),
        ready_transport(
            new_frames.clone(),
            Arc::new(std::sync::atomic::AtomicBool::new(true)),
        ),
    );
    assert!(cold.republish_connections());
    let snapshot = new_frames
        .lock()
        .unwrap()
        .iter()
        .find(|f| f["operation"] == "snapshot")
        .unwrap()
        .clone();
    assert_eq!(
        snapshot["connections"][0]["credentialValue"],
        "native-synthetic-current"
    );
    assert_eq!(
        snapshot["connections"][0]["activation"],
        pending["activation"]
    );
    assert_eq!(
        std::fs::read(temp.path().join("Local State")).unwrap(),
        key_before
    );
    let after = cold.invoke("secrets.connectionsList", &Value::Null);
    assert_eq!(after["connections"][0]["mutationState"], "idle");
}

#[cfg(windows)]
#[test]
fn corrections_a3_offline_legacy_save_replace_and_delete_survive_failed_prepared_mutation() {
    let temp = tempdir().unwrap();
    let native = authority(temp.path(), Arc::new(|_| None));
    for value in ["first", "second"] {
        let result = native.invoke("secrets.set", &json!({"providerId":"openai","value":value}));
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["runtimeState"], "restart_required");
        let entries = secrets_store::read_store(temp.path()).unwrap();
        let custody = OsCryptCustody::open(temp.path()).unwrap();
        assert_eq!(secrets_store::resolve_secret_environment(&entries, &custody).env["OPENAI_API_KEY"], value);
    }
    let mut store = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    let id = store.document["legacyDefaults"]["openai"].as_str().unwrap().to_owned();
    let row = store.connection(&id).unwrap();
    let custody = OsCryptCustody::open(temp.path()).unwrap();
    store.prepare(&json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"patch":{"label":"Abandoned draft"},"secret":{"operation":"set","value":"abandoned"}}), &custody).unwrap();
    store.save(temp.path()).unwrap();
    let result = native.invoke("secrets.set", &json!({"providerId":"openai","value":"replacement-after-pending"}));
    assert_eq!(result["ok"], true, "{result}");
    let result = native.invoke("secrets.delete", &json!("openai"));
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["runtimeState"], "restart_required");
    assert!(secrets_store::read_store(temp.path()).unwrap().is_empty());
}

#[cfg(windows)]
#[test]
fn corrections_a4_default_environment_reload_follows_durable_activation_and_clear() {
    let temp = tempdir().unwrap();
    let mut native = authority(temp.path(), ready_transport(Arc::new(Mutex::new(Vec::new())), Arc::new(std::sync::atomic::AtomicBool::new(true))));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let recorded = observed.clone();
    let path = temp.path().to_owned();
    native.config.reload_secrets = Arc::new(move |kind, provider| {
        let custody = OsCryptCustody::open(&path).unwrap();
        let resolved = secrets_store::resolve_secret_environment(&secrets_store::read_store(&path).unwrap(), &custody);
        recorded.lock().unwrap().push((kind.to_owned(),provider.to_owned(),resolved.env.get("OPENAI_API_KEY").cloned()));
        true
    });
    let result = native.invoke("secrets.set", &json!({"providerId":"openai","value":"first"}));
    assert_eq!(result["runtimeState"], "ready", "{result}");
    // The Connections editor can rotate the same default; this must also reload env.
    let store = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    let id = store.document["legacyDefaults"]["openai"].as_str().unwrap();
    let row = store.connection(id).unwrap();
    let prepared = native.invoke("secrets.connectionPrepare", &json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"patch":{},"secret":{"operation":"set","value":"second"}}));
    let result = native.invoke("secrets.connectionActivate", &json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"mutationId":prepared["mutationId"]}));
    assert_eq!(result["runtimeState"], "ready", "{result}");
    let result = native.invoke("secrets.delete", &json!("openai"));
    assert_eq!(result["runtimeState"], "ready", "{result}");
    assert_eq!(*observed.lock().unwrap(), vec![("set".into(),"openai".into(),Some("first".into())),("set".into(),"openai".into(),Some("second".into())),("delete".into(),"openai".into(),None)]);
}

#[test]
fn corrections_b_connections_list_is_read_only_and_legacy_ids_survive_first_mutation() {
    let empty = tempdir().unwrap();
    let native = authority(empty.path(), Arc::new(|_| None));
    assert_eq!(native.invoke("secrets.connectionsList", &Value::Null)["ok"], true);
    assert!(!empty.path().join("auth").exists(), "listing an empty profile wrote the store");
    let temp = tempdir().unwrap();
    secrets_store::write_document(temp.path(), &json!({"version":1,"secrets":{"openai":{"encryptedBase64":"djEwZml4dHVyZQ==","createdAt":"2026-10-20T00:00:00Z"}},"future":{"keep":true}})).unwrap();
    let before = std::fs::read(secrets_store::store_path(temp.path())).unwrap();
    let native = authority(temp.path(), Arc::new(|_| None));
    let first = native.invoke("secrets.connectionsList", &Value::Null);
    let second = native.invoke("secrets.connectionsList", &Value::Null);
    assert_eq!(std::fs::read(secrets_store::store_path(temp.path())).unwrap(), before);
    assert_eq!(first["connections"], second["connections"], "read-only migration changed identities");
    let row = first["connections"][0].clone();
    let epoch = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap().epoch().to_owned();
    let mut legacy: Value = serde_json::from_slice(&before).unwrap();
    legacy["secrets"]["anthropic"] = json!({"encryptedBase64":"djEwcGVlci1jaGFuZ2Vk"});
    secrets_store::write_document(temp.path(), &legacy).unwrap();
    let peer_changed = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(peer_changed.epoch(), epoch);
    assert_eq!(peer_changed.connection(row["connectionId"].as_str().unwrap()).unwrap()["activation"], row["activation"], "a peer credential changed legacy identity");
    legacy["secrets"]["openai"]["encryptedBase64"] = json!("djEwcm90YXRlZA==");
    secrets_store::write_document(temp.path(), &legacy).unwrap();
    let rotated = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(rotated.epoch(), epoch);
    let rotated_row = rotated.connection(row["connectionId"].as_str().unwrap()).unwrap();
    assert_eq!(rotated_row["connectionId"], row["connectionId"]);
    assert_ne!(rotated_row["credentialRef"], row["credentialRef"], "credential rotation reused the old version");
    secrets_store::write_document(temp.path(), &serde_json::from_slice::<Value>(&before).unwrap()).unwrap();
    let changed = native.invoke("secrets.connectionCreate", &json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"anthropic","label":"First real mutation"}));
    assert_eq!(changed["ok"], true, "{changed}");
    let cold = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(cold.connection(row["connectionId"].as_str().unwrap()).unwrap()["activation"], row["activation"]);
    let saved = std::fs::read(secrets_store::store_path(temp.path())).unwrap();
    assert_eq!(native.invoke("secrets.connectionsList", &Value::Null)["ok"], true);
    assert_eq!(std::fs::read(secrets_store::store_path(temp.path())).unwrap(), saved);
    assert!(!temp.path().join("Local State").exists(), "listing metadata minted custody");
    #[cfg(windows)]
    {
        let prepared = native.invoke("secrets.connectionPrepare", &json!({"connectionId":row["connectionId"],"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"patch":{},"secret":{"operation":"preserve"}}));
        assert_eq!(prepared["ok"], true, "list-to-prepare lost its stable CAS: {prepared}");
    }
}

#[test]
fn republish_of_an_empty_profile_creates_no_store_and_mints_no_key() {
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let a = authority(temp.path(), ready_transport(frames.clone(), Arc::new(std::sync::atomic::AtomicBool::new(true))));
    assert!(a.republish_connections());
    let operations: Vec<String> = frames.lock().unwrap().iter().map(|f| f["operation"].as_str().unwrap_or_default().to_owned()).collect();
    assert_eq!(operations, ["challenge", "inventory", "status", "snapshot", "inventory"]);
    assert!(!super::super::secrets_store::store_path(temp.path()).exists(), "launch wrote a store for an empty profile");
    assert!(!temp.path().join("Local State").exists(), "launch minted DPAPI custody with nothing to decrypt");
}

#[test]
fn repeated_republish_does_not_rewrite_an_unchanged_store() {
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let a = authority(temp.path(), ready_transport(frames.clone(), Arc::new(std::sync::atomic::AtomicBool::new(true))));
    create(&a);
    let path = super::super::secrets_store::store_path(temp.path());
    assert!(a.republish_connections());
    let written = std::fs::read(&path).unwrap();
    let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
    for _ in 0..2 {
        std::thread::sleep(std::time::Duration::from_millis(20));
        let restarted = authority(temp.path(), ready_transport(frames.clone(), Arc::new(std::sync::atomic::AtomicBool::new(true))));
        assert!(restarted.republish_connections());
        assert_eq!(std::fs::read(&path).unwrap(), written);
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), modified, "republish rewrote an unchanged store");
    }
    // A draft-only store has no ciphertext: republication minted no key.
    assert!(!temp.path().join("Local State").exists());
}
