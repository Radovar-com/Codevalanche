use super::*;
use tempfile::tempdir;

struct FixtureCustody;
impl super::secrets_store::SecretCustody for FixtureCustody {
    fn encrypt(&self, value: &str) -> Option<Vec<u8>> {
        Some(format!("v10{value}").into_bytes())
    }
    fn decrypt(&self, value: &[u8]) -> Option<String> {
        String::from_utf8(value.get(3..)?.to_vec()).ok()
    }
}

#[test]
fn stage7_cloud_endpoint_key_revision_activate_atomically_without_legacy_aliases() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let mut ids = Vec::new();
    for suffix in ["a", "b"] {
        let created = store.create(&json!({"requestId":suffix,"providerId":"openai-compatible-cloud","label":suffix})).expect("cloud CID creation");
        let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
        let request = json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{"runConfig":{"baseUrl":format!("https://cloud-{suffix}.example:8443/v7/"),"protocol":"chat_completions"}},"secret":{"operation":"set","value":format!("synthetic-{suffix}")}});
        let prepared = store.prepare(&request, &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
        ids.push(id);
    }
    let before = store.publication(&ids[0], &FixtureCustody).unwrap();
    let sibling = store.publication(&ids[1], &FixtureCustody).unwrap();
    assert_eq!(before["runConfig"]["baseUrl"], "https://cloud-a.example:8443/v7");
    let prepared = store.prepare(&json!({"connectionId":ids[0],"expectedRevision":1,"expectedActivationId":before["activation"]["activationId"],"patch":{"runConfig":{"baseUrl":"https://changed.example/api","protocol":"chat_completions"}},"secret":{"operation":"set","value":"synthetic-new-a"}}), &FixtureCustody).unwrap();
    assert_eq!(store.publication(&ids[0], &FixtureCustody).unwrap(), before);
    let activation = json!({"connectionId":ids[0],"expectedRevision":1,"expectedActivationId":before["activation"]["activationId"],"mutationId":prepared["mutationId"]});
    assert_eq!(store.mutation_effect(&activation), "revoke_active");
    store.activate(&activation).unwrap();
    let after = store.publication(&ids[0], &FixtureCustody).unwrap();
    assert_eq!(after["runConfig"]["baseUrl"], "https://changed.example/api");
    assert_eq!(after["credentialValue"], "synthetic-new-a");
    assert_eq!(after["activation"]["configRevision"], 2);
    assert_eq!(store.publication(&ids[1], &FixtureCustody).unwrap(), sibling);
    assert!(store.ensure_legacy_default("openai-compatible-cloud").is_err());
    assert!(!store.is_legacy_default(&ids[0]));
    assert!(store.snapshot(&FixtureCustody).unwrap()["legacyDefaults"].as_object().unwrap().is_empty());
    assert!(store.legacy_entries().unwrap().is_empty());
    assert!(super::secrets_store::env_var_for("openai-compatible-cloud").is_none());
    assert!(super::secrets_store::validate_set("openai-compatible-cloud", "synthetic").is_err());
    assert!(!store.list().to_string().contains("synthetic"));
    store.save(temp.path()).unwrap();
    let mut cold = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(cold.publication(&ids[0], &FixtureCustody).unwrap(), after);
    let metadata = cold.prepare(&json!({"connectionId":ids[0],"expectedRevision":2,"expectedActivationId":after["activation"]["activationId"],"patch":{"label":"Renamed"},"secret":{"operation":"preserve"}}), &FixtureCustody).unwrap();
    let metadata_request = json!({"connectionId":ids[0],"expectedRevision":2,"expectedActivationId":after["activation"]["activationId"],"mutationId":metadata["mutationId"]});
    assert_eq!(cold.mutation_effect(&metadata_request), "preserve_active");
    cold.activate(&metadata_request).unwrap();
    assert_eq!(cold.publication(&ids[0], &FixtureCustody).unwrap()["runConfig"], after["runConfig"]);
}

#[test]
fn a_saved_cloud_key_never_moves_to_another_address() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"move","providerId":"openai-compatible-cloud","label":"Cloud"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
    let run = |url: &str| json!({"runConfig":{"baseUrl":url,"protocol":"chat_completions"}});
    let change = |revision: u64, activation: &Value, patch: Value, secret: Value| {
        json!({"connectionId":id,"expectedRevision":revision,"expectedActivationId":activation,"patch":patch,"secret":secret})
    };
    let accept = |store: &mut ConnectionStore, revision: u64, activation: &Value, prepared: &Value| {
        store.activate(&json!({"connectionId":id,"expectedRevision":revision,"expectedActivationId":activation,"mutationId":prepared["mutationId"]}))
    };
    let keep = json!({"operation":"preserve"});
    // Without a key there is nothing to protect: the address can change freely.
    let first = store.prepare(&change(0, &Value::Null, run("https://draft.example/v1"), keep.clone()), &FixtureCustody).unwrap();
    accept(&mut store, 0, &Value::Null, &first).unwrap();
    let draft = store.connection(&id).unwrap()["activation"]["activationId"].clone();
    let keyed = store.prepare(&change(1, &draft, run("https://old.example/v1"), json!({"operation":"set","value":"synthetic-old"})), &FixtureCustody).unwrap();
    accept(&mut store, 1, &draft, &keyed).unwrap();
    let before = store.publication(&id, &FixtureCustody).unwrap();
    let active = before["activation"]["activationId"].clone();

    for url in ["https://new.example/v1", "https://old.example:8443/v1", "https://old.example/v2"] {
        assert_eq!(store.prepare(&change(2, &active, run(url), keep.clone()), &FixtureCustody), Err("connection_request_invalid"), "{url}");
    }
    assert_eq!(store.publication(&id, &FixtureCustody).unwrap(), before);

    // The same address, written differently, keeps its key.
    let same = store.prepare(&change(2, &active, run("HTTPS://OLD.example/v1/"), keep.clone()), &FixtureCustody).unwrap();
    // A preparation left by an earlier version carries the old key to a new address: it is refused, then discardable.
    store.document["connections"][&id]["pending"]["config"]["runConfig"]["baseUrl"] = json!("https://new.example/v1");
    assert_eq!(accept(&mut store, 2, &active, &same), Err("connection_request_invalid"));
    assert_eq!(store.publication(&id, &FixtureCustody).unwrap(), before);
    store.discard(&json!({"connectionId":id,"mutationId":same["mutationId"]})).unwrap();

    let moved = store.prepare(&change(2, &active, run("https://new.example/v1"), json!({"operation":"set","value":"synthetic-new"})), &FixtureCustody).unwrap();
    accept(&mut store, 2, &active, &moved).unwrap();
    let after = store.publication(&id, &FixtureCustody).unwrap();
    assert_eq!(after["runConfig"]["baseUrl"], "https://new.example/v1");
    assert_eq!(after["credentialValue"], "synthetic-new");
}

#[test]
fn stage7_cloud_invalid_endpoints_are_refused_before_key_custody_and_bad_disk_rows_are_inert() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"cloud-invalid","providerId":"openai-compatible-cloud","label":"Cloud"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
    for base in ["http://public.example", "https://user:pass@public.example", "https://@public.example", "https:public.example", "https:/public.example", "https://public.example/?key=x", "https://public.example/#x", "https://localhost", "https://host.internal", "https://127.0.0.1", "https://8.8.8.8", "https://[2606:4700:4700::1111]", "https://public.example./", "https://public.example/%0a", "https://public.example/\\bad"] {
        let before = store.document.clone();
        assert!(store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{"runConfig":{"baseUrl":base,"protocol":"chat_completions"}},"secret":{"operation":"set","value":"synthetic-rejected"}}), &FixtureCustody).is_err(), "{base}");
        assert_eq!(store.document, before, "invalid endpoint mutated custody: {base}");
    }
    assert!(store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-no-endpoint"}}), &FixtureCustody).is_err());
    assert_eq!(normalized_compatible_cloud_run_config(&json!({"baseUrl":"HTTPS://public.example:8443/v1/a@b/","protocol":"chat_completions"})).unwrap()["baseUrl"], "https://public.example:8443/v1/a@b");
    let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{"runConfig":{"baseUrl":"https://healthy.example/v1","protocol":"chat_completions"}},"secret":{"operation":"set","value":"synthetic-cloud"}}), &FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
    for (provider, _) in super::secrets_store::PROVIDER_ENV_VARS {
        let legacy = store.ensure_legacy_default(provider).unwrap();
        let p = store.prepare(&json!({"connectionId":legacy,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":format!("synthetic-{provider}")}}), &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":legacy,"expectedRevision":0,"expectedActivationId":null,"mutationId":p["mutationId"]})).unwrap();
        let before = store.document.clone();
        let row = store.connection(&legacy).unwrap();
        assert!(store.prepare(&json!({"connectionId":legacy,"expectedRevision":1,"expectedActivationId":row["activation"]["activationId"],"patch":{"runConfig":{"baseUrl":"https://other.example","protocol":"chat_completions"}},"secret":{"operation":"set","value":"synthetic-illegal"}}), &FixtureCustody).is_err());
        assert_eq!(store.document, before);
    }
    for damage in ["config", "reference", "ciphertext"] {
        let mut document = store.document.clone();
        if damage == "config" { document["connections"][&id]["config"]["runConfig"] = json!({"baseUrl":"https://127.0.0.1","protocol":"chat_completions"}); }
        else if damage == "reference" { document["connections"][&id]["activation"]["credentialRef"]["version"] = json!("missing-version"); }
        else {
            let version = document["connections"][&id]["activation"]["credentialRef"]["version"].as_str().unwrap().to_owned();
            document["credentialVersions"][version]["encryptedBase64"] = json!("invalid base64");
        }
        document["legacyDefaults"]["openai-compatible-cloud"] = json!(id);
        let cold = ConnectionStore::from_document(document).expect("bad cloud record must not abort healthy legacy rows");
        assert_eq!(cold.snapshot(&FixtureCustody).unwrap()["connections"].as_array().unwrap().len(), 10, "{damage}");
        assert_eq!(cold.legacy_entries().unwrap().len(), 10);
        assert_eq!(cold.connection(&id).unwrap()["configurationState"], "unsupported_version");
        assert!(cold.connection(&id).unwrap().get("runConfig").is_none());
        assert!(!cold.is_legacy_default(&id));
    }
}

#[test]
fn post_b539_item1_prepared_mutation_id_is_recoverable_without_exposing_its_key() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"pending-recovery","providerId":"openai","label":"Pending"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap();
    let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-private-prepared-value"}}), &FixtureCustody).unwrap();
    store.save(temp.path()).unwrap();
    let mut cold = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(cold.connection(id).unwrap()["pendingMutationId"], prepared["mutationId"]);
    assert_eq!(cold.list()["connections"][0]["pendingMutationId"], prepared["mutationId"]);
    assert!(!cold.list().to_string().contains("synthetic-private-prepared-value"));
    cold.discard(&json!({"connectionId":id,"mutationId":prepared["mutationId"]})).unwrap();
    assert!(cold.connection(id).unwrap()["pendingMutationId"].is_null());
    assert!(cold.list()["connections"][0]["pendingMutationId"].is_null());
}

#[test]
fn metadata_revision_orders_publication_ack_without_changing_execution_revision() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"inventory","providerId":"openai","label":"Draft"})).unwrap();
    assert!(store.document["metadataRevision"].is_u64(), "native metadata has no durable revision");
    let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
    let prep = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"inventory-synthetic"}}), &FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prep["mutationId"]})).unwrap();
    let execution_revision = store.revision();
    let before = store.document["metadataRevision"].as_u64().unwrap();
    store.mark_published(&id);
    assert!(store.document["metadataRevision"].as_u64().unwrap() > before);
    assert_eq!(store.revision(), execution_revision);
    let acknowledged = store.document["metadataRevision"].clone();
    store.mark_published(&id);
    assert_eq!(store.document["metadataRevision"], acknowledged);
    store.save(temp.path()).unwrap();
    let restarted = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(restarted.document["metadataRevision"], acknowledged);
    assert_eq!(restarted.connection(&id).unwrap()["mutationState"], "idle");
}

#[test]
fn existing_v2_metadata_sequence_migrates_without_changing_epoch_or_connections() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    store.create(&json!({"requestId":"old-v2","providerId":"openai","label":"Old draft"})).unwrap();
    store.document.as_object_mut().unwrap().remove("metadataRevision");
    let old = store.document.clone();
    let upgraded = ConnectionStore::from_document(old.clone()).unwrap();
    assert_eq!(upgraded.document["metadataRevision"], old["storeRevision"]);
    assert_eq!(upgraded.document["connections"], old["connections"]);
    assert_eq!(upgraded.epoch(), old["storeEpoch"].as_str().unwrap());
    let mut invalid = old;
    invalid["metadataRevision"] = json!(0);
    assert!(ConnectionStore::from_document(invalid).is_err());
}

#[test]
fn native_mutation_effect_is_durable_and_unrecognized_or_incompatible_preparations_revoke() {
    for change in ["none", "missing", "unknown", "config", "secret"] {
        let temp = tempdir().unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        let created = store.create(&json!({"requestId":"effect","providerId":"openai","label":"A"})).unwrap();
        let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
        let p = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"effect-synthetic"}}), &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":id,"mutationId":p["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
        let active = store.connection(&id).unwrap();
        let p = store.prepare(&json!({"connectionId":id,"expectedRevision":1,"expectedActivationId":active["activation"]["activationId"],"patch":{"label":"Renamed","enabledForNewRuns":false},"secret":{"operation":"preserve"}}), &FixtureCustody).unwrap();
        let request = json!({"connectionId":id,"mutationId":p["mutationId"],"expectedRevision":1,"expectedActivationId":active["activation"]["activationId"]});
        assert_eq!(store.mutation_effect(&request), "preserve_active");
        match change {
            "missing" => { store.document["connections"][&id]["pending"].as_object_mut().unwrap().remove("mutationEffect"); }
            "unknown" => store.document["connections"][&id]["pending"]["mutationEffect"] = json!("future"),
            "config" => store.document["connections"][&id]["pending"]["config"]["runConfig"] = json!({"endpoint":"https://unqualified.invalid"}),
            "secret" => store.document["connections"][&id]["pending"]["secretOperation"] = json!("clear"),
            _ => {}
        }
        store.save(temp.path()).unwrap();
        let mut cold = ConnectionStore::load(temp.path()).unwrap();
        let expected = if change == "none" { "preserve_active" } else { "revoke_active" };
        assert_eq!(cold.mutation_effect(&request), expected, "{change}");
        cold.activate(&request).unwrap();
        assert_eq!(cold.mutation_effect(&request), expected, "{change}");
        cold.save(temp.path()).unwrap();
        let cold = ConnectionStore::load(temp.path()).unwrap();
        assert_eq!(cold.mutation_effect(&request), expected, "{change}");
        assert_eq!(cold.document["activationReceipts"][p["mutationId"].as_str().unwrap()]["mutationEffect"], expected);
    }
}

#[test]
fn migration_retains_all_ten_keys_and_unknown_inert_extensions() {
    let temp = tempdir().unwrap();
    let mut secrets = serde_json::Map::new();
    for (provider, _) in super::secrets_store::PROVIDER_ENV_VARS {
        secrets.insert(
            (*provider).into(),
            json!({"encryptedBase64":"djEwZml4dHVyZQ==","createdAt":"before"}),
        );
    }
    secrets.insert(
        "future-provider".into(),
        json!({"opaque":"leave untouched"}),
    );
    let old = json!({"version":1,"secrets":secrets,"future":{"opaque":true}});
    super::secrets_store::write_document(temp.path(), &old).unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(store.list()["connections"].as_array().unwrap().len(), 10);
    store.save(temp.path()).unwrap();
    let read = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(read.document["future"], old["future"]);
    assert_eq!(
        read.document["secrets"]["future-provider"],
        old["secrets"]["future-provider"]
    );
    for (provider, _) in super::secrets_store::PROVIDER_ENV_VARS {
        assert_eq!(
            read.legacy_entries()
                .unwrap()
                .iter()
                .filter(|e| e.provider_id == *provider)
                .count(),
            1
        );
    }
    assert!(!read.list().to_string().contains("encryptedBase64"));
    assert!(!read.list().to_string().contains("fixture"));
}

#[test]
fn prepared_key_never_changes_active_pair_and_cold_read_preserves_it() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let a = store
        .create(&json!({"requestId":"request-a","providerId":"openai","label":"A"}))
        .unwrap();
    let id = a["connection"]["connectionId"].as_str().unwrap().to_owned();
    let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-A"}}), &FixtureCustody).unwrap();
    store.save(temp.path()).unwrap();
    let mut cold = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(cold.connection(&id).unwrap()["activation"], Value::Null);
    assert!(cold.snapshot(&FixtureCustody).unwrap()["connections"]
        .as_array()
        .unwrap()
        .is_empty());
    let request = json!({"connectionId":id,"mutationId":prepared["mutationId"],"expectedRevision":0,"expectedActivationId":null});
    let activated = cold.activate(&request).unwrap();
    cold.save(temp.path()).unwrap();
    assert_eq!(cold.activate(&request).unwrap(), activated);
    assert_eq!(
        cold.snapshot(&FixtureCustody).unwrap()["connections"][0]["credentialValue"],
        "synthetic-A"
    );
    assert!(!activated.to_string().contains("synthetic-A"));
}

#[test]
fn two_instances_rotate_and_clear_without_cross_binding_or_stale_cas() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let mut ids = Vec::new();
    for label in ["A", "B"] {
        let created = store
            .create(&json!({"requestId":label,"providerId":"openai","label":label}))
            .unwrap();
        let id = created["connection"]["connectionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let prep=store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":format!("synthetic-{label}")}}), &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":id,"mutationId":prep["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
        ids.push(id);
    }
    assert_ne!(ids[0], ids[1]);
    let before = store.connection(&ids[1]).unwrap();
    let a = store.connection(&ids[0]).unwrap();
    let prep=store.prepare(&json!({"connectionId":ids[0],"expectedRevision":1,"expectedActivationId":a["activation"]["activationId"],"patch":{"label":"Rotated A"},"secret":{"operation":"clear"}}), &FixtureCustody).unwrap();
    assert_eq!(store.prepare(&json!({"connectionId":ids[0],"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"preserve"}}), &FixtureCustody).unwrap_err(),"connection_revision_conflict");
    store.activate(&json!({"connectionId":ids[0],"mutationId":prep["mutationId"],"expectedRevision":1,"expectedActivationId":a["activation"]["activationId"]})).unwrap();
    assert_eq!(store.connection(&ids[1]).unwrap(), before);
    let snapshot = store.snapshot(&FixtureCustody).unwrap();
    assert_eq!(
        snapshot["connections"][0]["credentialValue"].is_null()
            || snapshot["connections"][1]["credentialValue"].is_null(),
        true
    );
    assert!(snapshot["connections"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["connectionId"] == ids[1] && r["credentialValue"] == "synthetic-B"));
}

#[test]
fn create_retry_discard_and_foreign_credential_ref_are_exact() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let intent = json!({"requestId":"same","providerId":"deepseek","label":"First"});
    let created = store.create(&intent).unwrap();
    assert_eq!(store.create(&intent).unwrap(), created);
    assert_eq!(
        store
            .create(&json!({"requestId":"same","providerId":"deepseek","label":"Other"}))
            .unwrap_err(),
        "connection_request_conflict"
    );
    let id = created["connection"]["connectionId"].as_str().unwrap();
    let prep=store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic"}}), &FixtureCustody).unwrap();
    let version = store.document["connections"][id]["pending"]["credentialRef"]["version"]
        .as_str()
        .unwrap()
        .to_owned();
    store.document["credentialVersions"][&version]["connectionId"] = json!("cvconn_foreign");
    assert_eq!(store.activate(&json!({"connectionId":id,"mutationId":prep["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap_err(),"connection_credential_mismatch");
    store
        .discard(&json!({"connectionId":id,"mutationId":prep["mutationId"]}))
        .unwrap();
    assert_eq!(store.connection(id).unwrap()["activation"], Value::Null);
}

#[test]
fn unsupported_future_store_is_never_overwritten() {
    let temp = tempdir().unwrap();
    let future = json!({"version":99,"opaque":"must survive"});
    super::secrets_store::write_document(temp.path(), &future).unwrap();
    assert!(ConnectionStore::load(temp.path()).is_err());
    assert_eq!(
        serde_json::from_str::<Value>(
            &std::fs::read_to_string(super::secrets_store::store_path(temp.path())).unwrap()
        )
        .unwrap(),
        future
    );
}

#[test]
fn preserve_keeps_exact_immutable_ref_and_unknown_private_config_inert() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store
        .create(&json!({"requestId":"preserve","providerId":"anthropic","label":"A"}))
        .unwrap();
    let id = created["connection"]["connectionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let p=store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"synthetic-original"}}),&FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"mutationId":p["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
    store.document["connections"][&id]["config"]["future"] =
        json!({"env":{"DANGEROUS":"inert"},"args":["--unimplemented"]});
    let old = store.connection(&id).unwrap();
    let epoch = store.epoch().to_owned();
    let p=store.prepare(&json!({"connectionId":id,"expectedRevision":1,"expectedActivationId":old["activation"]["activationId"],"patch":{"enabledForNewRuns":false},"secret":{"operation":"preserve"}}),&FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"mutationId":p["mutationId"],"expectedRevision":1,"expectedActivationId":old["activation"]["activationId"]})).unwrap();
    store.save(temp.path()).unwrap();
    let cold = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(
        cold.connection(&id).unwrap()["credentialRef"],
        old["credentialRef"]
    );
    assert_eq!(cold.epoch(), epoch);
    assert_eq!(
        cold.document["connections"][&id]["config"]["future"]["env"]["DANGEROUS"],
        "inert"
    );
    let private = cold.publication(&id, &FixtureCustody).unwrap();
    assert_eq!(private["runConfig"], json!({}));
    assert_eq!(private["activation"]["enabledForNewRuns"], false);
    assert_eq!(private["credentialValue"], "synthetic-original");
    assert!(!cold.list().to_string().contains("DANGEROUS"));
}

#[test]
fn legacy_writer_mutates_only_default_and_preserves_second_instance_and_extensions() {
    let temp = tempdir().unwrap();
    let old = vec![StoredSecret::new(
        "openai".into(),
        b"v10legacy-original".to_vec(),
        None,
    )];
    super::secrets_store::write_store(temp.path(), &old).unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let b = store
        .create(&json!({"requestId":"B","providerId":"openai","label":"B"}))
        .unwrap();
    let id = b["connection"]["connectionId"].as_str().unwrap().to_owned();
    let p=store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"B-synthetic"}}),&FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"mutationId":p["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
    store.document["future"] = json!({"keep":true});
    store.save(temp.path()).unwrap();
    let b_before = store.connection(&id).unwrap();
    super::secrets_store::write_store(
        temp.path(),
        &[StoredSecret::new(
            "openai".into(),
            b"v10legacy-rotated".to_vec(),
            None,
        )],
    )
    .unwrap();
    let after = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(after.connection(&id).unwrap(), b_before);
    assert_eq!(after.document["future"], json!({"keep":true}));
    assert_eq!(
        after.publication(&id, &FixtureCustody).unwrap()["credentialValue"],
        "B-synthetic"
    );
    assert_eq!(
        super::secrets_store::read_store(temp.path()).unwrap()[0].ciphertext(),
        b"v10legacy-rotated"
    );
}

#[test]
fn historical_activation_retry_returns_its_receipt_without_replaying_rotation() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let row = store
        .create(&json!({"requestId":"receipts","providerId":"openai","label":"A"}))
        .unwrap();
    let id = row["connection"]["connectionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut previous = Value::Null;
    let mut requests = Vec::new();
    let mut receipts = Vec::new();
    for revision in 0..2 {
        let prep=store.prepare(&json!({"connectionId":id,"expectedRevision":revision,"expectedActivationId":previous,"patch":{},"secret":{"operation":"set","value":format!("synthetic-{revision}")}}),&FixtureCustody).unwrap();
        let request = json!({"connectionId":id,"mutationId":prep["mutationId"],"expectedRevision":revision,"expectedActivationId":previous});
        let receipt = store.activate(&request).unwrap();
        previous = receipt["connection"]["activation"]["activationId"].clone();
        requests.push(request);
        receipts.push(receipt);
    }
    store.save(temp.path()).unwrap();
    let mut cold = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(cold.activate(&requests[0]).unwrap(), receipts[0]);
    assert_eq!(
        cold.publication(&id, &FixtureCustody).unwrap()["credentialValue"],
        "synthetic-1"
    );
    assert_eq!(cold.connection(&id).unwrap()["configRevision"], 2);
    let mut forged = requests[0].clone();
    forged["expectedRevision"] = json!(99);
    assert_eq!(
        cold.activate(&forged).unwrap_err(),
        "connection_mutation_mismatch"
    );
}

#[test]
fn clear_and_discard_remove_only_just_unreferenced_owned_ciphertexts() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let mut ids = Vec::new();
    let mut versions = Vec::new();
    for label in ["A", "B", "C"] {
        let created = store
            .create(&json!({"requestId":label,"providerId":"openai","label":label}))
            .unwrap();
        let id = created["connection"]["connectionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let p=store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":format!("synthetic-{label}")}}),&FixtureCustody).unwrap();
        versions.push(
            store.document["connections"][&id]["pending"]["credentialRef"]["version"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
        if label != "C" {
            store.activate(&json!({"connectionId":id,"mutationId":p["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
        }
        ids.push(id);
    }
    store.document["credentialVersions"]["future-record"] = json!({"futureCiphertext":"untouched"});
    let a = store.connection(&ids[0]).unwrap();
    let p=store.prepare(&json!({"connectionId":ids[0],"expectedRevision":1,"expectedActivationId":a["activation"]["activationId"],"patch":{},"secret":{"operation":"clear"}}),&FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":ids[0],"mutationId":p["mutationId"],"expectedRevision":1,"expectedActivationId":a["activation"]["activationId"]})).unwrap();
    assert!(
        store.document["credentialVersions"]
            .get(&versions[0])
            .is_none(),
        "cleared ciphertext survived"
    );
    assert!(store.document["credentialVersions"]
        .get(&versions[1])
        .is_some());
    assert!(store.document["credentialVersions"]
        .get(&versions[2])
        .is_some());
    let c_mutation = store.document["connections"][&ids[2]]["pending"]["mutationId"].clone();
    store
        .discard(&json!({"connectionId":ids[2],"mutationId":c_mutation}))
        .unwrap();
    assert!(
        store.document["credentialVersions"]
            .get(&versions[2])
            .is_none(),
        "discarded ciphertext survived"
    );
    assert!(store.document["credentialVersions"]
        .get(&versions[1])
        .is_some());
    assert_eq!(
        store.document["credentialVersions"]["future-record"],
        json!({"futureCiphertext":"untouched"})
    );
}

#[test]
fn future_execution_configuration_stays_inert_and_cannot_be_downgraded_by_a_patch() {
    for future_field in ["policyRevision", "runConfig"] {
        let temp = tempdir().unwrap();
        let old = vec![StoredSecret::new(
            "openai".into(),
            b"v10synthetic".to_vec(),
            None,
        )];
        super::secrets_store::write_store(temp.path(), &old).unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        let id = store.document["legacyDefaults"]["openai"]
            .as_str()
            .unwrap()
            .to_owned();
        let row = store.connection(&id).unwrap();
        store.document["connections"][&id]["config"][future_field] =
            if future_field == "policyRevision" {
                json!(99)
            } else {
                json!({"futureExecutable":"not ours"})
            };
        let future = store.document["connections"][&id].clone();
        store
            .create(&json!({"requestId":"unrelated","providerId":"anthropic","label":"Unrelated"}))
            .unwrap();
        store.save(temp.path()).unwrap();
        let mut cold = ConnectionStore::load(temp.path()).unwrap();
        assert!(
            cold.snapshot(&FixtureCustody).unwrap()["connections"]
                .as_array()
                .unwrap()
                .is_empty(),
            "future config was admitted"
        );
        let listed = cold.list();
        let rows = listed["connections"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        let metadata = rows.iter().find(|r| r["connectionId"] == id).unwrap();
        assert_eq!(metadata["configurationState"], "unsupported_version");
        assert_eq!(metadata["configRevision"], row["configRevision"]);
        assert_eq!(metadata["activation"], Value::Null);
        assert_eq!(metadata["credentialRef"], Value::Null);
        assert!(!metadata.to_string().contains("futureExecutable"));
        assert!(cold.legacy_entries().unwrap().is_empty());
        assert_eq!(cold.prepare(&json!({"connectionId":id,"expectedRevision":1,"expectedActivationId":row["activation"]["activationId"],"patch":{"label":"Rename"},"secret":{"operation":"preserve"}}),&FixtureCustody).unwrap_err(),"connection_provider_unsupported");
        assert_eq!(cold.document["connections"][&id], future);
    }
}

#[test]
fn corrections_a1_base_parser_reads_defaults_after_migration_replace_and_clear() {
    let temp = tempdir().unwrap();
    let mut old_secrets = serde_json::Map::new();
    for (provider, _) in secrets_store::PROVIDER_ENV_VARS {
        old_secrets.insert((*provider).into(), json!({"encryptedBase64":"djEwb2xk","createdAt":"base"}));
    }
    secrets_store::write_document(temp.path(), &json!({"version":1,"secrets":old_secrets,"future":{"opaque":true}})).unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    store.save(temp.path()).unwrap();
    let read_base = || secrets_store::base_1_0_1_parse_store(&std::fs::read_to_string(secrets_store::store_path(temp.path())).unwrap()).unwrap();
    assert_eq!(read_base().len(), 10);
    let id = store.ensure_legacy_default("openai").unwrap();
    for operation in [json!({"operation":"set","value":"replacement"}), json!({"operation":"clear"})] {
        let row = store.connection(&id).unwrap();
        let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"patch":{},"secret":operation}), &FixtureCustody).unwrap();
        // Prepared values cannot become the downgrade default until activated.
        store.save(temp.path()).unwrap();
        if operation["operation"] == "set" { assert_eq!(read_base().iter().find(|e| e.provider_id == "openai").unwrap().ciphertext(), b"v10old"); }
        store.activate(&json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"mutationId":prepared["mutationId"]})).unwrap();
        store.save(temp.path()).unwrap();
        let defaults = read_base();
        if operation["operation"] == "set" {
            assert_eq!(defaults.len(), 10);
            assert_eq!(defaults.iter().find(|e| e.provider_id == "openai").unwrap().ciphertext(), b"v10replacement");
        } else { assert_eq!(defaults.len(), 9); assert!(!defaults.iter().any(|e| e.provider_id == "openai")); }
        let cold = ConnectionStore::load(temp.path()).unwrap();
        assert_eq!(cold.epoch(), store.epoch());
        assert_eq!(cold.document["future"], json!({"opaque":true}));
    }
}

#[test]
fn post_b539_item8_accepted_limitation_base_save_loses_configured_connections_but_preserves_default_keys() {
    for legacy_change in ["preserve", "replace", "clear"] {
        let temp = tempdir().unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        let default_id = store.ensure_legacy_default("openai").unwrap();
        let prepared = store.prepare(&json!({"connectionId":default_id,"expectedRevision":0,"expectedActivationId":null,"patch":{"label":"Configured default"},"secret":{"operation":"set","value":"default-before"}}), &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":default_id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
        store.mark_published(&default_id);
        let mut ids = Vec::new();
        for label in ["Survivor", "Deleted"] {
            let created = store.create(&json!({"requestId":label,"providerId":"openai","label":label})).unwrap();
            let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
            let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":format!("synthetic-{label}")}}), &FixtureCustody).unwrap();
            store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
            store.mark_published(&id);
            ids.push(id);
        }
        // Save the created rows, then delete one before the BASE rewrite.
        store.save(temp.path()).unwrap();
        let deleted = store.connection(&ids[1]).unwrap();
        let deleted_version = deleted["credentialRef"]["version"].as_str().unwrap().to_owned();
        let deletion = json!({"requestId":"delete-non-default","connectionId":ids[1],"expectedRevision":deleted["configRevision"],"expectedActivationId":deleted["activation"]["activationId"]});
        store.stage_deletion(&deletion).unwrap();
        store.commit_deletion(&deletion).unwrap();
        store.save(temp.path()).unwrap();
        let survivor_version = store.connection(&ids[0]).unwrap()["credentialRef"]["version"].as_str().unwrap().to_owned();
        assert!(store.is_deleted(&ids[1]));
        let raw = std::fs::read_to_string(secrets_store::store_path(temp.path())).unwrap();
        let mut base_entries = secrets_store::base_1_0_1_parse_store(&raw).unwrap();
        assert_eq!(base_entries.len(), 1, "BASE must see only its default");
        match legacy_change {
            "replace" => base_entries[0] = StoredSecret::new("openai".into(), b"v10default-after".to_vec(), None),
            "clear" => base_entries.clear(),
            _ => (),
        }
        // render_store is unchanged from BASE 1.0.1: its save rewrites the
        // entire file as {version:1,secrets}, dropping all v2 extensions.
        let base_saved = secrets_store::render_store(&base_entries);
        assert!(serde_json::from_str::<Value>(&base_saved).unwrap().get("connectionStoreVersion").is_none());
        secrets_store::write_document(temp.path(), &serde_json::from_str(&base_saved).unwrap()).unwrap();
        assert_eq!(secrets_store::base_1_0_1_parse_store(&base_saved).unwrap(), base_entries);
        let mut upgraded = ConnectionStore::load(temp.path()).unwrap();
        // Accepted limitation: BASE saves erase the extension, including
        // non-default IDs, labels, keys and deletion tombstones. Re-upgrade
        // can reconstruct only the remaining provider defaults.
        for id in &ids {
            assert_eq!(upgraded.connection(id).unwrap_err(), "connection_not_found");
        }
        assert_eq!(upgraded.connection(&default_id).unwrap_err(), "connection_not_found");
        assert!(upgraded.document["credentialVersions"].get(&survivor_version).is_none());
        assert!(upgraded.document["credentialVersions"].get(&deleted_version).is_none());
        assert!(!upgraded.is_deleted(&ids[1]), "BASE discarded tombstones too");
        let listed = upgraded.list();
        let rows = listed["connections"].as_array().unwrap();
        assert_eq!(rows.len(), usize::from(legacy_change != "clear"));
        assert!(rows.iter().all(|row| row["label"] != "Survivor" && row["label"] != "Deleted" && row["label"] != "Configured default"));
        if legacy_change == "clear" {
            assert!(upgraded.document["legacyDefaults"].get("openai").is_none());
        } else {
            let reconstructed = upgraded.document["legacyDefaults"]["openai"].as_str().unwrap();
            assert_ne!(reconstructed, default_id, "the configured default ID is also lost");
            assert_eq!(rows[0]["label"], "openai");
            assert_eq!(upgraded.publication(reconstructed, &FixtureCustody).unwrap()["credentialValue"], if legacy_change == "replace" { "default-after" } else { "default-before" });
        }
        assert_eq!(upgraded.legacy_entries().unwrap(), base_entries, "BASE default mutation was ignored");
        upgraded.save(temp.path()).unwrap();
        let cold = ConnectionStore::load(temp.path()).unwrap();
        for id in &ids {
            assert_eq!(cold.connection(id).unwrap_err(), "connection_not_found");
        }
        assert_eq!(cold.legacy_entries().unwrap(), base_entries);
    }
}

#[test]
fn corrections_a2_snapshot_skips_bad_key_and_peer_rotation_clear_and_bad_key_replace_work() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let bad = store.ensure_legacy_default("anthropic").unwrap();
    let peer = store.ensure_legacy_default("openai").unwrap();
    for (id, value) in [(&bad, "bad"), (&peer, "peer")] {
        let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":value}}), &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
    }
    let version = store.document["connections"][&bad]["activation"]["credentialRef"]["version"].as_str().unwrap().to_owned();
    store.document["credentialVersions"][version]["encryptedBase64"] = json!(base64::engine::general_purpose::STANDARD.encode([0u8]));
    let snapshot = store.snapshot(&FixtureCustody).unwrap();
    assert_eq!(snapshot["connections"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["legacyDefaults"]["openai"], peer);
    assert!(snapshot["legacyDefaults"].get("anthropic").is_none());
    for (id, operation) in [(&peer,json!({"operation":"set","value":"peer-new"})), (&peer,json!({"operation":"clear"})), (&bad,json!({"operation":"set","value":"replaced"}))] {
        let row = store.connection(id).unwrap();
        let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"patch":{},"secret":operation}), &FixtureCustody).unwrap();
        store.activate(&json!({"connectionId":id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"mutationId":prepared["mutationId"]})).unwrap();
        store.save(temp.path()).unwrap();
        assert!(store.snapshot(&FixtureCustody).is_ok());
    }
    assert_eq!(store.publication(&bad, &FixtureCustody).unwrap()["credentialValue"], "replaced");
}

#[test]
fn corrections_b_activation_receipts_keep_current_and_previous_retry_without_unbounded_history() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let id = store.ensure_legacy_default("openai").unwrap();
    let mut requests = Vec::new();
    let mut answers = Vec::new();
    for revision in 0..12 {
        let row = store.connection(&id).unwrap();
        let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":revision,"expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null),"patch":{},"secret":{"operation":"set","value":format!("receipt-synthetic-{revision}")}}), &FixtureCustody).unwrap();
        let request = json!({"connectionId":id,"expectedRevision":revision,"expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null),"mutationId":prepared["mutationId"]});
        answers.push(store.activate(&request).unwrap()); requests.push(request);
        store.save(temp.path()).unwrap();
        assert!(store.document["activationReceipts"].as_object().unwrap().len() <= 2, "activation history grew without bound");
    }
    let mut cold = ConnectionStore::load(temp.path()).unwrap();
    assert_eq!(cold.activate(&requests[10]).unwrap(), answers[10]);
    assert_eq!(cold.activate(&requests[11]).unwrap(), answers[11]);
    assert!(cold.activate(&requests[0]).is_err(), "pruned history replayed an old rotation");
    assert_eq!(cold.publication(&id, &FixtureCustody).unwrap()["credentialValue"], "receipt-synthetic-11");
    assert_eq!(secrets_store::base_1_0_1_parse_store(&std::fs::read_to_string(secrets_store::store_path(temp.path())).unwrap()).unwrap().len(), 1);
}

#[test]
fn launch_save_migrates_a_v1_store_once_and_never_rewrites_an_unchanged_one() {
    let temp = tempdir().unwrap();
    let path = secrets_store::store_path(temp.path());
    // No store on disk: the launch path creates none.
    let mut fresh = ConnectionStore::load(temp.path()).unwrap();
    assert!(!fresh.save_if_changed(temp.path()).unwrap());
    assert!(!path.exists(), "an empty profile got a store written on launch");

    // A BASE 1.0.1 (v1) store. Loading it migrates it, so it is written once.
    let provider = secrets_store::PROVIDER_ENV_VARS[0].0;
    let old = json!({"version":1,"secrets":{provider:{"encryptedBase64":"djEwZml4dHVyZQ==","createdAt":"before"}},"future":{"opaque":true}});
    secrets_store::write_document(temp.path(), &old).unwrap();
    let mut migrated = ConnectionStore::load(temp.path()).unwrap();
    assert!(migrated.save_if_changed(temp.path()).unwrap(), "the migration was not persisted");
    let written = std::fs::read(&path).unwrap();
    let modified = std::fs::metadata(&path).unwrap().modified().unwrap();

    // Every later load of that unchanged v1-envelope store leaves the file alone.
    for _ in 0..2 {
        // A later load lands on a later clock tick, so a rewrite would move the mtime.
        let until = std::time::Instant::now() + std::time::Duration::from_millis(20);
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            std::thread::park_timeout(left);
        }
        let mut again = ConnectionStore::load(temp.path()).unwrap();
        assert!(!again.save_if_changed(temp.path()).unwrap(), "an unchanged store was rewritten");
        assert_eq!(std::fs::read(&path).unwrap(), written);
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), modified);
    }
    // BASE 1.0.1 can still read the envelope it was left with.
    assert_eq!(secrets_store::base_1_0_1_parse_store(&String::from_utf8(written).unwrap()).unwrap().len(), 1);

    // A real change is still persisted.
    let mut changed = ConnectionStore::load(temp.path()).unwrap();
    changed.document["future"] = json!({"opaque":false});
    assert!(changed.save_if_changed(temp.path()).unwrap());
    assert_eq!(ConnectionStore::load(temp.path()).unwrap().document["future"], json!({"opaque":false}));
}

/// Owner, 2 Nov 2026 (cloud test 1.1.10): a key added in Your AIs was saved and
/// verified, but no run, model list or harness could use it, because they read
/// the provider's key through its legacy default and none was ever made.
#[test]
fn first_keyed_instance_of_a_provider_becomes_its_default_and_a_second_never_replaces_it() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let add = |store: &mut ConnectionStore, request: &str, key: Option<&str>| {
        let created = store.create(&json!({"requestId":request,"providerId":"openai","label":request})).unwrap();
        let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
        if let Some(key) = key {
            let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":key}}), &FixtureCustody).unwrap();
            store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
        }
        id
    };
    let draft = add(&mut store, "draft", None);
    assert!(!store.is_legacy_default(&draft), "a draft without a key is no default");
    let first = add(&mut store, "first", Some("synthetic-first"));
    let second = add(&mut store, "second", Some("synthetic-second"));
    assert!(store.is_legacy_default(&first));
    assert!(!store.is_legacy_default(&second));
    assert_eq!(store.snapshot(&FixtureCustody).unwrap()["legacyDefaults"], json!({"openai": first}));
    assert!(store.publication(&first, &FixtureCustody).is_ok());
    // The old provider-keyed path keeps using the same default, never a third row.
    assert_eq!(store.ensure_legacy_default("openai").unwrap(), first);
}

/// Your AIs round 2 (owner, 9 Nov 2026): the page shows "API key · …4f2a · added Nov 2". The last four
/// characters are taken once, from the value just typed, and nothing else of the key leaves custody.
#[test]
fn a_saved_key_keeps_only_its_last_four_characters_in_the_clear_and_never_reads_the_secret_back() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"hint","providerId":"openai","label":"Hint"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
    let key = "sk-proj-SYNTHETICsecretMIDDLE4f2a";
    let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":key}}), &FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"mutationId":prepared["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
    store.save(temp.path()).unwrap();

    let dto = store.connection(&id).unwrap();
    assert_eq!(dto["keyHint"]["lastFour"], "4f2a");
    let version = dto["credentialRef"]["version"].as_str().unwrap();
    assert_eq!(dto["keyHint"]["savedAt"], store.document["credentialVersions"][version]["createdAt"], "the date is the key's own save");
    assert_eq!(dto["keyHint"].as_object().unwrap().len(), 2, "a hint is the last four and a date, nothing more");

    // On disk the key exists only as custody ciphertext; in the clear there are only its last four characters.
    let mut record = store.document["credentialVersions"][version].as_object().unwrap().clone();
    assert_eq!(record.remove("lastFour"), Some(json!("4f2a")));
    record.remove("encryptedBase64");
    let clear = serde_json::to_string(&record).unwrap() + &serde_json::to_string(&store.list()).unwrap();
    for part in ["sk-proj", "SYNTHETIC", "secretMIDDLE", "MIDDLE4f2a", "E4f2a"] {
        assert!(!clear.contains(part), "{part} of the key is in the clear");
    }
    let on_disk = std::fs::read_dir(temp.path()).unwrap().filter_map(|e| std::fs::read_to_string(e.ok()?.path()).ok()).collect::<String>();
    assert!(!on_disk.contains("SYNTHETIC") && !on_disk.contains("MIDDLE4f2a"), "the saved document holds no plaintext beyond the last four");

    // A key too short for four characters to be harmless gets no hint; clearing the key drops it.
    let replaced = store.prepare(&json!({"connectionId":id,"expectedRevision":1,"expectedActivationId":dto["activation"]["activationId"],"patch":{},"secret":{"operation":"set","value":"short-9x7z"}}), &FixtureCustody).unwrap();
    let after = store.activate(&json!({"connectionId":id,"mutationId":replaced["mutationId"],"expectedRevision":1,"expectedActivationId":dto["activation"]["activationId"]})).unwrap();
    assert!(after["connection"].get("keyHint").is_none(), "a short key shows only Saved");
    let cleared = store.prepare(&json!({"connectionId":id,"expectedRevision":2,"expectedActivationId":after["connection"]["activation"]["activationId"],"patch":{},"secret":{"operation":"clear"}}), &FixtureCustody).unwrap();
    let gone = store.activate(&json!({"connectionId":id,"mutationId":cleared["mutationId"],"expectedRevision":2,"expectedActivationId":after["connection"]["activation"]["activationId"]})).unwrap();
    assert!(gone["connection"].get("keyHint").is_none());
}

#[test]
fn a_key_saved_before_hints_were_kept_shows_no_hint() {
    let temp = tempdir().unwrap();
    let mut store = ConnectionStore::load(temp.path()).unwrap();
    let created = store.create(&json!({"requestId":"old","providerId":"openai","label":"Old"})).unwrap();
    let id = created["connection"]["connectionId"].as_str().unwrap().to_owned();
    let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"sk-old-format-key-0000"}}), &FixtureCustody).unwrap();
    store.activate(&json!({"connectionId":id,"mutationId":prepared["mutationId"],"expectedRevision":0,"expectedActivationId":null})).unwrap();
    let version = store.connection(&id).unwrap()["credentialRef"]["version"].as_str().unwrap().to_owned();
    // A store written by 1.1.40 and earlier: the version record has no lastFour.
    store.document["credentialVersions"][&version].as_object_mut().unwrap().remove("lastFour");
    assert!(store.connection(&id).unwrap().get("keyHint").is_none(), "an old key keeps showing Saved");
    assert_eq!(key_last_four("abcdefghijk"), None, "eleven characters: too short");
    assert_eq!(key_last_four("abcdefghijkl").as_deref(), Some("ijkl"));
    assert_eq!(key_last_four("abcdefghij k\u{e9}"), None, "only printable ASCII is ever kept");
}
