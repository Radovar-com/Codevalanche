use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use super::super::super::connections_store::ConnectionStore;

fn transport(frames: Arc<Mutex<Vec<Value>>>, drop_remove: Arc<AtomicBool>, drop_fence: Arc<AtomicBool>) -> super::super::super::connections_publication::ConnectionsTransport {
    let base = ready_transport(frames, Arc::new(AtomicBool::new(true)));
    let state = Arc::new(Mutex::new(json!({"storeEpoch":null,"storeRevision":null,"bindings":{},"fences":{},"removed":{}})));
    Arc::new(move |frame| {
        let answer = base(frame);
        if frame["operation"] == "fence" && drop_fence.load(Ordering::SeqCst) { return None; }
        let mut state = state.lock().unwrap();
        let id = frame["connectionId"].as_str().unwrap_or_default();
        if frame["operation"] == "snapshot" {
            state["storeEpoch"] = frame["storeEpoch"].clone(); state["storeRevision"] = frame["storeRevision"].clone(); state["bindings"] = json!({});
            for binding in frame["connections"].as_array().unwrap() { state["bindings"][binding["connectionId"].as_str().unwrap()] = binding.clone(); }
        }
        if frame["operation"] == "publish" { state["bindings"][id] = frame.clone(); state["storeRevision"] = frame["storeRevision"].clone(); state["fences"].as_object_mut().unwrap().remove(id); }
        if frame["operation"] == "fence" { state["fences"][id] = frame.clone(); }
        if frame["operation"] == "status" && answer.is_none() && !state["storeEpoch"].is_null() {
            let binding = &state["bindings"][id]; let fence = &state["fences"][id]; let removed = &state["removed"][id];
            let mut result = json!({"ok":true,"incarnationId":frame["incarnationId"],"storeEpoch":state["storeEpoch"],"storeRevision":state["storeRevision"],"connectionId":id,
                "mutationId":if !fence.is_null(){fence["mutationId"].clone()}else if !removed.is_null(){removed["mutationId"].clone()}else{Value::Null},
                "activationId":binding["activation"].get("activationId").cloned().unwrap_or(Value::Null),
                "state":if !fence.is_null(){"fenced"}else if !binding.is_null(){"ready"}else if !removed.is_null(){"removed"}else{"missing"}});
            if fence["mutationEffect"] == "preserve_active" { result["mutationEffect"] = json!("preserve_active"); }
            return Some(result);
        }
        if frame["operation"] == "remove" && !drop_remove.load(Ordering::SeqCst) {
            state["bindings"].as_object_mut().unwrap().remove(id); state["fences"].as_object_mut().unwrap().remove(id);
            state["removed"][id] = frame.clone(); state["storeRevision"] = frame["storeRevision"].clone();
            return Some(json!({"ok":true,"incarnationId":frame["incarnationId"],"storeEpoch":frame["storeEpoch"],"storeRevision":frame["storeRevision"],"connectionId":frame["connectionId"],"mutationId":frame["mutationId"],"state":"removed"}));
        }
        answer
    })
}
fn active(a: &SecurityStateAuthorityImpl, label: &str) -> Value {
    let row = create(a);
    let p = a.invoke("secrets.connectionPrepare", &json!({"connectionId":row["connectionId"],"expectedRevision":0,"expectedActivationId":null,"patch":{"label":label},"secret":{"operation":"set","value":format!("delete-synthetic-{label}")}}));
    let answer = a.invoke("secrets.connectionActivate", &json!({"connectionId":row["connectionId"],"expectedRevision":0,"expectedActivationId":null,"mutationId":p["mutationId"]}));
    assert_eq!(answer["runtimeState"], "ready", "{answer}"); answer["connection"].clone()
}
fn request(row: &Value) -> Value { json!({"requestId":uuid::Uuid::new_v4().to_string(),"connectionId":row["connectionId"],"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null)}) }

// These deletion scenarios fault publication or disk persistence, not the
// independent legacy-default environment reload. A ready transport alone does
// not acknowledge that reload; the production owner composes both seams.
fn ready_deletion_authority(path: &std::path::Path, transport: super::super::super::connections_publication::ConnectionsTransport) -> SecurityStateAuthorityImpl {
    let mut native = authority(path, transport);
    native.config.reload_secrets = Arc::new(|_, _| true);
    native
}

#[cfg(windows)]
#[test]
fn native_explicit_delete_discards_unactivated_owned_staged_key_after_lost_prepare_ack() {
    let temp = tempdir().unwrap(); let frames = Arc::new(Mutex::new(Vec::new()));
    let native = ready_deletion_authority(temp.path(), transport(frames, Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    let b = active(&native, "B"); let draft = create(&native);
    // The prepare reply is intentionally not retained by the renderer. Delete
    // only names the original draft CAS, never the unknown native mutation ID.
    assert_eq!(native.invoke("secrets.connectionPrepare", &json!({"connectionId":draft["connectionId"],"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-unused-staged-key"}}))["ok"], true);
    let before = ConnectionStore::load(temp.path()).unwrap();
    let staged = before.document["connections"][draft["connectionId"].as_str().unwrap()]["pending"]["credentialRef"].clone();
    let deletion = request(&draft);
    let response = native.invoke("secrets.connectionDelete", &deletion);
    assert_eq!(response["runtimeState"], "ready", "{response}");
    let saved = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(saved.connection(b["connectionId"].as_str().unwrap()).unwrap(), b);
    assert!(saved.document["credentialVersions"].get(staged["version"].as_str().unwrap()).is_none());
    assert_eq!(saved.connection(draft["connectionId"].as_str().unwrap()).unwrap_err(), "connection_deleted");
    assert!(!response.to_string().contains("synthetic-unused-staged-key"));
    assert_eq!(native.invoke("secrets.connectionDelete", &deletion), response);
}

#[cfg(windows)]
#[test]
fn staged_delete_refuses_an_in_progress_first_activation_before_writing_intent() {
    let temp = tempdir().unwrap(); let frames = Arc::new(Mutex::new(Vec::new()));
    let mut native = ready_deletion_authority(temp.path(), transport(frames.clone(), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    let b = active(&native, "B"); let draft = create(&native);
    let prepared = native.invoke("secrets.connectionPrepare", &json!({"connectionId":draft["connectionId"],"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-original-activation"}}));
    let original = native.connections_transport.take().unwrap();
    let prior = ConnectionStore::load(temp.path()).unwrap(); let epoch = prior.epoch().to_owned(); let revision = prior.revision();
    let owned_mutation = prepared["mutationId"].clone(); let id = draft["connectionId"].clone();
    let blocked = Arc::new(AtomicBool::new(true)); let blocking = blocked.clone();
    native.connections_transport = Some(Arc::new(move |frame| {
        if blocking.load(Ordering::SeqCst) && frame["operation"] == "status" && frame["connectionId"] == id {
            return Some(json!({"ok":true,"incarnationId":frame["incarnationId"],"storeEpoch":epoch,"storeRevision":revision,"connectionId":id,"mutationId":owned_mutation,"activationId":null,"state":"fenced"}));
        }
        original(frame)
    }));
    let before = std::fs::read(super::super::super::secrets_store::store_path(temp.path())).unwrap();
    frames.lock().unwrap().clear();
    assert_eq!(native.invoke("secrets.connectionDelete", &request(&draft))["error"], "connection_delete_pending");
    assert_eq!(std::fs::read(super::super::super::secrets_store::store_path(temp.path())).unwrap(), before);
    assert!(!frames.lock().unwrap().iter().any(|frame| frame["operation"] == "fence"));
    blocked.store(false, Ordering::SeqCst);
    let resumed = native.invoke("secrets.connectionActivate", &json!({"connectionId":draft["connectionId"],"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]}));
    assert_eq!(resumed["runtimeState"], "ready", "{resumed}");
    assert_eq!(ConnectionStore::load(temp.path()).unwrap().connection(b["connectionId"].as_str().unwrap()).unwrap(), b);
}

#[cfg(windows)]
#[test]
fn staged_delete_losing_a_late_activation_fence_aborts_only_its_unfenced_intent() {
    use std::sync::atomic::AtomicUsize;
    let temp = tempdir().unwrap(); let frames = Arc::new(Mutex::new(Vec::new()));
    let mut native = ready_deletion_authority(temp.path(), transport(frames, Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    let b = active(&native, "B"); let draft = create(&native);
    let prepared = native.invoke("secrets.connectionPrepare", &json!({"connectionId":draft["connectionId"],"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-late-original-activation"}}));
    let prior = ConnectionStore::load(temp.path()).unwrap(); let epoch = prior.epoch().to_owned(); let revision = prior.revision();
    let pending_ref = prior.document["connections"][draft["connectionId"].as_str().unwrap()]["pending"]["credentialRef"].clone();
    let original = native.connections_transport.take().unwrap(); let id = draft["connectionId"].clone(); let owned_mutation = prepared["mutationId"].clone();
    let race = Arc::new(AtomicBool::new(true)); let racing = race.clone(); let statuses = AtomicUsize::new(0);
    native.connections_transport = Some(Arc::new(move |frame| {
        if racing.load(Ordering::SeqCst) && frame["connectionId"] == id {
            if frame["operation"] == "status" {
                let fenced = statuses.fetch_add(1, Ordering::SeqCst) >= 2;
                return Some(json!({"ok":true,"incarnationId":frame["incarnationId"],"storeEpoch":epoch,"storeRevision":revision,"connectionId":id,
                    "mutationId":if fenced{owned_mutation.clone()}else{Value::Null},"activationId":null,"state":if fenced{"fenced"}else{"missing"}}));
            }
            if frame["operation"] == "fence" && frame["mutationId"] != owned_mutation { return None; }
        }
        original(frame)
    }));
    let deletion = request(&draft);
    assert_eq!(native.invoke("secrets.connectionDelete", &deletion)["error"], "connection_delete_pending");
    let saved = ConnectionStore::load(temp.path()).unwrap();
    assert!(saved.document["deletionRequests"].get(deletion["requestId"].as_str().unwrap()).is_none());
    let abandoned = &saved.document["abortedDeletionRequests"][deletion["requestId"].as_str().unwrap()];
    assert!(abandoned["mutationId"].is_string()); assert_ne!(abandoned["mutationId"], prepared["mutationId"]);
    assert!(saved.document["credentialVersions"].get(pending_ref["version"].as_str().unwrap()).is_some());
    assert_eq!(saved.connection(b["connectionId"].as_str().unwrap()).unwrap(), b);
    race.store(false, Ordering::SeqCst);
    let resumed = native.invoke("secrets.connectionActivate", &json!({"connectionId":draft["connectionId"],"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]}));
    assert_eq!(resumed["runtimeState"], "ready", "{resumed}");
    assert_eq!(native.invoke("secrets.connectionDelete", &deletion)["error"], "connection_revision_conflict");
}

#[cfg(windows)]
#[test]
fn native_delete_commits_only_a_and_retries_after_lost_remove_delivery_and_restart() {
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let drop_remove = Arc::new(AtomicBool::new(true));
    let native = ready_deletion_authority(temp.path(), transport(frames.clone(), drop_remove.clone(), Arc::new(AtomicBool::new(false))));
    let a = active(&native, "A"); let b = active(&native, "B");
    let request = request(&a);
    frames.lock().unwrap().clear();
    let answer = native.invoke("secrets.connectionDelete", &request);
    assert_eq!(answer["ok"], true, "{answer}"); assert_eq!(answer["runtimeState"], "mutation_pending");
    assert!(crate::commands::security_state::validate_response("secrets.connectionDelete", &request, &answer).is_ok());
    let saved = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(saved.connection(a["connectionId"].as_str().unwrap()).unwrap_err(), "connection_deleted");
    assert_eq!(saved.connection(b["connectionId"].as_str().unwrap()).unwrap(), b);
    let mutation = saved.document["deletionRequests"][request["requestId"].as_str().unwrap()]["mutationId"].clone();
    let recorded = frames.lock().unwrap();
    assert!(recorded.iter().position(|f| f["operation"] == "fence").unwrap() < recorded.iter().position(|f| f["operation"] == "remove").unwrap());
    drop(recorded);
    drop_remove.store(false, Ordering::SeqCst);
    let restarted = ready_deletion_authority(temp.path(), transport(frames.clone(), drop_remove, Arc::new(AtomicBool::new(false))));
    let ready = restarted.invoke("secrets.connectionDelete", &request);
    assert_eq!(ready["runtimeState"], "ready", "{ready}");
    let saved = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(saved.document["deletionRequests"][request["requestId"].as_str().unwrap()]["mutationId"], mutation);
    let custody = super::super::super::secrets_custody::OsCryptCustody::open(temp.path()).unwrap();
    let snapshot = saved.snapshot(&custody).unwrap();
    assert_eq!(snapshot["connections"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["connections"][0]["credentialValue"], "delete-synthetic-B");
    assert_eq!(native.invoke("secrets.connectionActivate", &json!({"connectionId":a["connectionId"],"expectedRevision":0,"expectedActivationId":null,"mutationId":"late"}))["error"], "connection_deleted");
}

#[cfg(windows)]
#[test]
fn native_delete_persists_intent_before_a_missing_fence_ack_and_resumes_it() {
    let temp = tempdir().unwrap(); let frames = Arc::new(Mutex::new(Vec::new()));
    let fail = Arc::new(AtomicBool::new(false));
    let native = ready_deletion_authority(temp.path(), transport(frames.clone(), Arc::new(AtomicBool::new(false)), fail.clone()));
    let a = active(&native, "A"); let request = request(&a);
    fail.store(true, Ordering::SeqCst);
    assert_eq!(native.invoke("secrets.connectionDelete", &request)["error"], "connection_publication_failed");
    let store = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(store.connection(a["connectionId"].as_str().unwrap()).unwrap()["activation"], a["activation"]);
    let mutation = store.document["deletionRequests"][request["requestId"].as_str().unwrap()]["mutationId"].clone();
    assert!(mutation.is_string());
    fail.store(false, Ordering::SeqCst);
    assert_eq!(native.invoke("secrets.connectionDelete", &request)["runtimeState"], "ready");
    assert_eq!(ConnectionStore::load(temp.path()).unwrap().document["connectionTombstones"][a["connectionId"].as_str().unwrap()]["mutationId"], mutation);
}

#[test]
fn native_delete_of_unsigned_draft_does_not_mint_custody_and_is_exactly_idempotent() {
    let temp = tempdir().unwrap(); let frames = Arc::new(Mutex::new(Vec::new()));
    let native = authority(temp.path(), transport(frames.clone(), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    let row = create(&native); let request = request(&row);
    let answer = native.invoke("secrets.connectionDelete", &request);
    assert_eq!(answer["runtimeState"], "ready", "{answer}");
    assert!(!temp.path().join("Local State").exists());
    assert_eq!(native.invoke("secrets.connectionDelete", &request), answer);
    assert_eq!(native.invoke("secrets.connectionsList", &Value::Null)["connections"], json!([]));
    let mut different = request.clone(); different["expectedRevision"] = json!(1);
    assert_eq!(native.invoke("secrets.connectionDelete", &different)["error"], "connection_request_conflict");
}

#[cfg(windows)]
#[test]
fn native_delete_atomic_save_faults_keep_the_exact_recoverable_intent() {
    for fault in ["fence", "remove"] {
        let temp = tempdir().unwrap();
        let frames = Arc::new(Mutex::new(Vec::new()));
        let base = transport(frames, Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let armed = Arc::new(AtomicBool::new(false)); let injecting = armed.clone();
        let store_path = super::super::super::secrets_store::store_path(temp.path());
        let backup = store_path.with_extension("delete-fault-backup");
        let target = store_path.clone(); let saved = backup.clone();
        let boundary = fault.to_owned();
        let injected = Arc::new(move |frame: &Value| {
            let answer = base(frame);
            if frame["operation"] == boundary && injecting.swap(false, Ordering::SeqCst) {
                std::fs::rename(&target, &saved).unwrap();
                std::fs::create_dir(&target).unwrap();
            }
            answer
        });
        let native = ready_deletion_authority(temp.path(), injected);
        let a = active(&native, "A"); let b = active(&native, "B"); let request = request(&a);
        assert_eq!(native.invoke("secrets.connectionPrepare", &json!({"connectionId":a["connectionId"],"expectedRevision":a["configRevision"],"expectedActivationId":a["activation"]["activationId"],"patch":{},"secret":{"operation":"set","value":"synthetic-unactivated-fault-key"}}))["ok"], true);
        let staged = ConnectionStore::load(temp.path()).unwrap().document["connections"][a["connectionId"].as_str().unwrap()]["pending"]["credentialRef"].clone();
        armed.store(true, Ordering::SeqCst);
        let answer = native.invoke("secrets.connectionDelete", &request);
        assert!(backup.starts_with(temp.path()));
        let durable: Value = serde_json::from_slice(&std::fs::read(&backup).unwrap()).unwrap();
        let intent = &durable["deletionRequests"][request["requestId"].as_str().unwrap()];
        assert!(intent["mutationId"].is_string());
        if fault == "fence" {
            assert_eq!(answer["ok"], false);
            assert_eq!(intent["committed"], false);
            assert!(durable["connections"].get(a["connectionId"].as_str().unwrap()).is_some());
            assert!(durable["credentialVersions"].get(staged["version"].as_str().unwrap()).is_some());
        } else {
            assert_eq!(answer["ok"], true); assert_eq!(answer["runtimeState"], "mutation_pending");
            assert_eq!(intent["committed"], true);
            assert!(durable["connections"].get(a["connectionId"].as_str().unwrap()).is_none());
            assert!(durable["credentialVersions"].get(staged["version"].as_str().unwrap()).is_none());
        }
        let mutation = intent["mutationId"].clone();
        std::fs::remove_dir(&store_path).unwrap(); std::fs::rename(&backup, &store_path).unwrap();
        let restarted = ready_deletion_authority(temp.path(), native.connections_transport.as_ref().unwrap().clone());
        assert_eq!(restarted.invoke("secrets.connectionDelete", &request)["runtimeState"], "ready");
        let restored = ConnectionStore::load(temp.path()).unwrap();
        assert_eq!(restored.document["deletionRequests"][request["requestId"].as_str().unwrap()]["mutationId"], mutation);
        assert_eq!(restored.connection(b["connectionId"].as_str().unwrap()).unwrap(), b);
        assert!(restored.document["credentialVersions"].get(staged["version"].as_str().unwrap()).is_none());
    }
}

#[cfg(windows)]
#[test]
fn native_delete_default_never_selects_b_and_legacy_clear_does_not_recreate_it() {
    let temp = tempdir().unwrap(); let frames = Arc::new(Mutex::new(Vec::new()));
    let mut native = authority(temp.path(), transport(frames.clone(), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    native.config.reload_secrets = Arc::new(|_, _| true);
    assert_eq!(native.invoke("secrets.set", &json!({"providerId":"openai","value":"delete-synthetic-default-A"}))["ok"], true);
    let a = native.invoke("secrets.connectionsList", &Value::Null)["connections"][0].clone();
    let b = active(&native, "B"); let request = request(&a);
    assert_eq!(native.invoke("secrets.connectionPrepare", &json!({"connectionId":a["connectionId"],"expectedRevision":a["configRevision"],"expectedActivationId":a["activation"]["activationId"],"patch":{},"secret":{"operation":"set","value":"synthetic-unused-default-replacement"}}))["ok"], true);
    let staged = ConnectionStore::load(temp.path()).unwrap().document["connections"][a["connectionId"].as_str().unwrap()]["pending"]["credentialRef"].clone();
    assert_eq!(native.invoke("secrets.connectionDelete", &request)["runtimeState"], "ready");
    assert_eq!(native.invoke("secrets.delete", &json!("openai"))["ok"], true);
    let before = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(before.document["connections"].as_object().unwrap().len(), 1);
    assert!(before.legacy_entries().unwrap().is_empty());
    assert!(before.document["credentialVersions"].get(staged["version"].as_str().unwrap()).is_none());
    assert_eq!(before.connection(b["connectionId"].as_str().unwrap()).unwrap(), b);
    assert_eq!(native.invoke("secrets.set", &json!({"providerId":"openai","value":"delete-synthetic-new-C"}))["ok"], true);
    let after = ConnectionStore::load(temp.path()).unwrap();
    let new_id = after.document["legacyDefaults"]["openai"].as_str().unwrap();
    assert_ne!(new_id, a["connectionId"]); assert_ne!(new_id, b["connectionId"]);
    assert_eq!(after.document["connections"].as_object().unwrap().len(), 2);
    assert_eq!(native.invoke("secrets.connectionDelete", &request)["runtimeState"], "ready");
    assert_eq!(ConnectionStore::load(temp.path()).unwrap().document["legacyDefaults"]["openai"], new_id);
    if let Some(file) = std::env::var_os("CODEVALANCHE_TEST_DELETE_TRACE") {
        let target = std::path::PathBuf::from(file);
        let probes = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..").join(".dev-profile").join("probes").canonicalize().unwrap();
        assert!(target.parent().unwrap().canonicalize().unwrap().starts_with(probes));
        std::fs::write(target, serde_json::to_vec(&json!({"a":a["connectionId"],"b":b["connectionId"],"c":new_id,"frames":*frames.lock().unwrap()})).unwrap()).unwrap();
    }
}

#[cfg(windows)]
#[test]
fn corrections_a4_deleting_legacy_default_reloads_clear_and_retry_repeats_failed_reload() {
    let temp = tempdir().unwrap();
    let mut native = authority(temp.path(), transport(Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = calls.clone();
    let profile = temp.path().to_owned();
    let fail = Arc::new(AtomicBool::new(false));
    let failing = fail.clone();
    native.config.reload_secrets = Arc::new(move |kind, provider| {
        let has_key = super::super::super::secrets_store::read_store(&profile).unwrap().iter().any(|entry| entry.provider_id == provider);
        observed.lock().unwrap().push((kind.to_owned(), provider.to_owned(), has_key));
        !failing.load(Ordering::SeqCst)
    });
    assert_eq!(native.invoke("secrets.set", &json!({"providerId":"openai","value":"default-only"}))["ok"], true);
    let store = ConnectionStore::load(temp.path()).unwrap();
    let id = store.document["legacyDefaults"]["openai"].as_str().unwrap();
    let deletion = request(&store.connection(id).unwrap());
    fail.store(true, Ordering::SeqCst);
    let result = native.invoke("secrets.connectionDelete", &deletion);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["runtimeState"], "mutation_pending");
    fail.store(false, Ordering::SeqCst);
    assert_eq!(native.invoke("secrets.connectionDelete", &deletion)["runtimeState"], "ready");
    assert_eq!(*calls.lock().unwrap(), vec![("set".into(),"openai".into(),true),("delete".into(),"openai".into(),false),("delete".into(),"openai".into(),false)]);
    assert_eq!(native.invoke("secrets.set", &json!({"providerId":"openai","value":"new-default"}))["ok"], true);
    let before_retry = calls.lock().unwrap().clone();
    assert_eq!(native.invoke("secrets.connectionDelete", &deletion)["runtimeState"], "ready");
    assert_eq!(*calls.lock().unwrap(), before_retry, "a historical deletion cleared the newer default environment");
}

#[cfg(windows)]
#[test]
fn corrections_a2_native_peer_save_delete_and_bad_default_replace_ignore_undecryptable_key() {
    use base64::Engine as _;
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let mut native = authority(temp.path(), transport(frames.clone(), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    for (provider,value) in [("anthropic","bad-before-corruption"),("openai","healthy-peer")] {
        assert_eq!(native.invoke("secrets.set", &json!({"providerId":provider,"value":value}))["ok"], true);
    }
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let bad_id = store.document["legacyDefaults"]["anthropic"].as_str().unwrap().to_owned();
    let peer_id = store.document["legacyDefaults"]["openai"].as_str().unwrap().to_owned();
    let version = store.document["connections"][&bad_id]["activation"]["credentialRef"]["version"].as_str().unwrap().to_owned();
    store.document["credentialVersions"][version]["encryptedBase64"] = json!(base64::engine::general_purpose::STANDARD.encode(b"undecryptable"));
    store.save(temp.path()).unwrap();
    // A cold sidecar has to hydrate a partial snapshot before the healthy peer mutation.
    native.connections_transport = Some(transport(frames.clone(), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false))));
    let openai_response = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 34\r\n\r\n{\"ok\":true,\"providerId\":\"openai\"}";
    let (origin, server) = super::super::tests::serve_once(openai_response);
    native.config.reload_secrets = super::super::tests::reloader_for(&origin, temp.path());
    assert!(native.republish_connections(), "an unreadable default aborted healthy peer republication");
    assert!(server.join().unwrap().contains("\"value\":\"healthy-peer\""));
    let snapshot = frames.lock().unwrap().iter().rev().find(|frame| frame["operation"] == "snapshot").unwrap().clone();
    assert_eq!(snapshot["connections"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["connections"][0]["connectionId"], peer_id);
    let saved = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(saved.connection(&bad_id).unwrap()["mutationState"], "mutation_pending");
    assert_eq!(saved.connection(&peer_id).unwrap()["mutationState"], "idle");
    let (origin, server) = super::super::tests::serve_once(openai_response);
    native.config.reload_secrets = super::super::tests::reloader_for(&origin, temp.path());
    let result = native.invoke("secrets.set", &json!({"providerId":"openai","value":"healthy-peer-rotated"}));
    assert_eq!(result["runtimeState"], "ready", "{result}");
    assert!(server.join().unwrap().contains("\"value\":\"healthy-peer-rotated\""));
    let saved = ConnectionStore::load(temp.path()).unwrap();
    let (origin, server) = super::super::tests::serve_once(openai_response);
    native.config.reload_secrets = super::super::tests::reloader_for(&origin, temp.path());
    let result = native.invoke("secrets.connectionDelete", &request(&saved.connection(&peer_id).unwrap()));
    assert_eq!(result["runtimeState"], "ready", "{result}");
    assert!(server.join().unwrap().contains("\"value\":\"\""));
    let (origin, server) = super::super::tests::serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 37\r\n\r\n{\"ok\":true,\"providerId\":\"anthropic\"}");
    native.config.reload_secrets = super::super::tests::reloader_for(&origin, temp.path());
    let result = native.invoke("secrets.set", &json!({"providerId":"anthropic","value":"bad-key-replaced"}));
    assert_eq!(result["runtimeState"], "ready", "{result}");
    assert!(server.join().unwrap().contains("\"value\":\"bad-key-replaced\""));
    let saved = ConnectionStore::load(temp.path()).unwrap();
    let custody = OsCryptCustody::open(temp.path()).unwrap();
    assert_eq!(saved.publication(&bad_id, &custody).unwrap()["credentialValue"], "bad-key-replaced");
    assert!(saved.is_deleted(&peer_id));
}
