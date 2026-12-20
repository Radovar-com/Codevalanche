use super::*;

const INCARNATION: &str = "9b69b583-69c2-4589-aad7-204dfc30c3dc";
fn request() -> Value {
    json!({"connectionId":"cvconn_60abf512-5799-4a1c-b0c5-3642cb424d7e","mutationId":"cvmut_exact","expectedActivationId":"cvact_old"})
}

#[test]
fn lost_fence_ack_is_reconciled_only_by_exact_status_tuple() {
    let request = request();
    let wanted = request.clone();
    let transport: ConnectionsTransport = Arc::new(move |frame| {
        if frame["operation"] != "status" {
            return None;
        }
        Some(
            json!({"ok":true,"incarnationId":INCARNATION,"storeEpoch":"epoch","storeRevision":7,"connectionId":wanted["connectionId"],"mutationId":wanted["mutationId"],"activationId":"cvact_old","state":"fenced"}),
        )
    });
    assert!(fence(&transport, INCARNATION, "epoch", &request));
}

#[test]
fn foreign_or_additive_status_is_not_an_acknowledgement() {
    for field in [
        "incarnationId",
        "storeEpoch",
        "connectionId",
        "mutationId",
        "activationId",
        "extra",
    ] {
        let request = request();
        let wanted = request.clone();
        let transport: ConnectionsTransport = Arc::new(move |frame| {
            if frame["operation"] != "status" {
                return None;
            }
            let mut answer = json!({"ok":true,"incarnationId":INCARNATION,"storeEpoch":"epoch","storeRevision":7,"connectionId":wanted["connectionId"],"mutationId":wanted["mutationId"],"activationId":"cvact_old","state":"fenced"});
            answer[field] = json!("wrong");
            Some(answer)
        });
        assert!(
            !fence(&transport, INCARNATION, "epoch", &request),
            "accepted wrong {field}"
        );
    }
}

#[test]
fn a_snapshot_status_can_reconcile_ready_activation_without_a_mutation_id() {
    let request = request();
    let wanted = request.clone();
    let transport: ConnectionsTransport = Arc::new(move |_| {
        Some(
            json!({"ok":true,"incarnationId":INCARNATION,"storeEpoch":"epoch","storeRevision":7,"connectionId":wanted["connectionId"],"mutationId":null,"activationId":"cvact_new","state":"ready"}),
        )
    });
    assert!(status_matches_with_effect(
        &transport,
        INCARNATION,
        "epoch",
        &request,
        Some("cvact_new"),
        "ready",
        "revoke_active"
    ));
    assert!(!status_matches_with_effect(
        &transport,
        INCARNATION,
        "epoch",
        &request,
        Some("cvact_other"),
        "ready",
        "revoke_active"
    ));
}

#[test]
fn preserving_ready_ack_requires_its_exact_effect_and_mutation() {
    for (effect, mutation) in [(Value::Null, json!("cvmut_exact")), (json!("revoke_active"), json!("cvmut_exact")), (json!("preserve_active"), json!("foreign"))] {
        let wanted = request();
        let transport: ConnectionsTransport = Arc::new(move |_| {
            let mut answer = json!({"ok":true,"incarnationId":INCARNATION,"storeEpoch":"epoch","storeRevision":7,"connectionId":wanted["connectionId"],"mutationId":mutation,"activationId":"cvact_new","state":"ready"});
            if !effect.is_null() { answer["mutationEffect"] = effect.clone(); }
            Some(answer)
        });
        assert!(!status_matches_with_effect(&transport, INCARNATION, "epoch", &request(), Some("cvact_new"), "ready", "preserve_active"));
    }
}

#[test]
fn inventory_receipt_is_exact_and_never_accepts_a_credential_status_as_metadata_ack() {
    let temp = tempfile::tempdir().unwrap();
    let mut store = super::super::connections_store::ConnectionStore::load(temp.path()).unwrap();
    store.create(&json!({"requestId":"inventory-ack","providerId":"openai","label":"Draft"})).unwrap();
    for wrong in ["none", "metadataRevision", "storeEpoch", "incarnationId", "extra", "state"] {
        let transport: ConnectionsTransport = Arc::new(move |frame| {
            assert_eq!(frame["operation"], "inventory");
            assert_eq!(frame["connections"][0]["activation"], Value::Null);
            let mut answer = json!({"ok":true,"incarnationId":INCARNATION,"storeEpoch":frame["storeEpoch"],
                "storeRevision":frame["storeRevision"],"metadataRevision":frame["metadataRevision"],"state":"current"});
            if wrong != "none" { answer[wrong] = json!("wrong"); }
            Some(answer)
        });
        assert_eq!(inventory_for(&transport, INCARNATION, &store), wrong == "none", "{wrong}");
    }
}

#[test]
fn the_native_authority_is_fed_the_frames_under_its_own_incarnation() {
    use codevalanche_ai_connections::connections_runtime::RuntimeAuthority;
    // The sidecar's incarnation is not the native one; the mirror translates.
    let sidecar_frames: Arc<std::sync::Mutex<Vec<Value>>> = Arc::default();
    let seen = sidecar_frames.clone();
    let primary: ConnectionsTransport = Arc::new(move |frame| {
        seen.lock().unwrap().push(frame.clone());
        Some(json!({"ok":true,"incarnationId":INCARNATION}))
    });
    let authority = Arc::new(RuntimeAuthority::new());
    let transport = mirrored(primary, authority.clone());
    assert_eq!(challenge(&transport).as_deref(), Some(INCARNATION), "the shell keeps the primary's incarnation");
    // A frame addressed to the primary's incarnation reaches the native one as its own.
    let id = "cvconn_60abf512-5799-4a1c-b0c5-3642cb424d7e";
    let reached = transport(&json!({"operation":"status","incarnationId":INCARNATION,"connectionId":id}));
    assert_eq!(reached, Some(json!({"ok":true,"incarnationId":INCARNATION})), "the primary answers");
    assert_eq!(sidecar_frames.lock().unwrap()[1]["incarnationId"], INCARNATION);
    assert!(!authority.has_native_snapshot());
    let native_only = native(authority.clone());
    let native_incarnation = challenge(&native_only).expect("the authority answers a challenge");
    let status = native_only(&json!({"operation":"status","incarnationId":native_incarnation,"connectionId":id})).unwrap();
    assert_eq!(status["state"], "cold");
    // The mirror reached it: under the primary's incarnation the same frame is refused.
    let refused = native_only(&json!({"operation":"status","incarnationId":INCARNATION,"connectionId":id})).unwrap();
    assert_eq!(refused["reason"], "connection_incarnation_mismatch");
}
