use super::*;

#[cfg(windows)]
fn mutate(
    authority: &SecurityStateAuthorityImpl,
    row: &Value,
    patch: Value,
    secret: Value,
) -> Value {
    let prepare = authority.invoke("secrets.connectionPrepare", &json!({
        "connectionId":row["connectionId"], "expectedRevision":row["configRevision"],
        "expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null),
        "patch":patch, "secret":secret,
    }));
    assert_eq!(prepare["ok"], true, "{prepare}");
    let answer = authority.invoke("secrets.connectionActivate", &json!({
        "connectionId":row["connectionId"], "expectedRevision":row["configRevision"],
        "expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null),
        "mutationId":prepare["mutationId"],
    }));
    assert_eq!(answer["runtimeState"], "ready", "{answer}");
    answer["connection"].clone()
}

#[cfg(windows)]
fn native_trace() -> Value {
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let cold = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let authority = live_authority(temp.path(), ready_transport(frames.clone(), cold));
    let mut a = create(&authority);
    let mut b = create(&authority);
    a = mutate(&authority, &a, json!({}), json!({"operation":"set","value":"native-effect-synthetic-A"}));
    b = mutate(&authority, &b, json!({}), json!({"operation":"set","value":"native-effect-synthetic-B"}));
    let initial = std::mem::take(&mut *frames.lock().unwrap());
    let mut steps = Vec::new();
    for (name, patch, secret) in [
        ("rename", json!({"label":"Renamed native fixture"}), json!({"operation":"preserve"})),
        ("disable", json!({"enabledForNewRuns":false}), json!({"operation":"preserve"})),
        ("enable", json!({"enabledForNewRuns":true}), json!({"operation":"preserve"})),
        ("rotate", json!({}), json!({"operation":"set","value":"native-effect-synthetic-A"})),
        ("clear", json!({}), json!({"operation":"clear"})),
    ] {
        a = mutate(&authority, &a, patch, secret);
        let emitted = std::mem::take(&mut *frames.lock().unwrap());
        steps.push(json!({"name":name,"frames":emitted,"connection":a}));
    }
    json!({"initial":initial,"steps":steps,"a":a["connectionId"],"b":b["connectionId"],"recoveryTrace":native_preserve_recovery_trace()})
}

#[cfg(windows)]
fn native_preserve_recovery_trace() -> Value {
    use std::sync::atomic::{AtomicBool, Ordering};
    let temp = tempdir().unwrap();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let base = ready_transport(frames.clone(), Arc::new(AtomicBool::new(true)));
    let failed = Arc::new(AtomicBool::new(false));
    let failing = failed.clone();
    let fence = Arc::new(Mutex::new(Value::Null));
    let fenced = fence.clone();
    let revision = Arc::new(Mutex::new(0_u64));
    let sidecar_revision = revision.clone();
    let profile = temp.path().to_owned();
    let transport: super::super::super::connections_publication::ConnectionsTransport = Arc::new(move |frame| {
        let answer = base(frame);
        match frame["operation"].as_str() {
            Some("fence") if frame["mutationEffect"] == "preserve_active" => {
                *fenced.lock().unwrap() = frame.clone();
                *sidecar_revision.lock().unwrap() = super::super::super::connections_store::ConnectionStore::load(&profile).unwrap().revision();
                answer
            }
            Some("publish") if failing.load(Ordering::SeqCst) => None,
            Some("status") if failing.load(Ordering::SeqCst) => {
                let fence = fenced.lock().unwrap();
                if fence.is_null() { return answer; }
                let target = frame["connectionId"] == fence["connectionId"];
                let mut status = json!({"ok":true,"incarnationId":frame["incarnationId"],"storeEpoch":fence["storeEpoch"],"storeRevision":*sidecar_revision.lock().unwrap(),"connectionId":frame["connectionId"],"mutationId":if target {fence["mutationId"].clone()} else {Value::Null},"activationId":if target {fence["expectedActivationId"].clone()} else {Value::Null},"state":if target {"fenced"} else {"missing"}});
                if target { status["mutationEffect"] = json!("preserve_active"); }
                Some(status)
            }
            Some("snapshot") => { failing.store(false, Ordering::SeqCst); answer }
            _ => answer,
        }
    });
    let native = live_authority(temp.path(), transport.clone());
    let row = create(&native);
    let active = mutate(&native, &row, json!({}), json!({"operation":"set","value":"native-recovery-synthetic"}));
    let initial = std::mem::take(&mut *frames.lock().unwrap());
    failed.store(true, Ordering::SeqCst);
    let p = native.invoke("secrets.connectionPrepare", &json!({"connectionId":active["connectionId"],"expectedRevision":active["configRevision"],"expectedActivationId":active["activation"]["activationId"],"patch":{"enabledForNewRuns":false},"secret":{"operation":"preserve"}}));
    let answer = native.invoke("secrets.connectionActivate", &json!({"connectionId":active["connectionId"],"expectedRevision":active["configRevision"],"expectedActivationId":active["activation"]["activationId"],"mutationId":p["mutationId"]}));
    assert_eq!(answer["runtimeState"], "mutation_pending", "{answer}");
    let pending = std::mem::take(&mut *frames.lock().unwrap());
    // Reconstruct the authority from the durable switched custody, exactly as
    // shell restart/republication does; no captured old boot document is used.
    let restarted = live_authority(temp.path(), transport);
    assert!(restarted.republish_connections());
    let recovery = std::mem::take(&mut *frames.lock().unwrap());
    let snapshot = recovery.iter().find(|frame| frame["operation"] == "snapshot").unwrap();
    assert_eq!(snapshot["recovery"][active["connectionId"].as_str().unwrap()]["mutationEffect"], "preserve_active");
    json!({"initial":initial,"pending":pending,"recovery":recovery,"a":active["connectionId"]})
}

#[cfg(windows)]
#[test]
fn exports_native_mutation_effect_trace() {
    let trace = native_trace();
    if let Some(file) = std::env::var_os("CODEVALANCHE_TEST_CONNECTION_MUTATION_TRACE") {
        let target = std::path::PathBuf::from(file);
        let probes = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..").join(".dev-profile").join("probes").canonicalize().unwrap();
        assert!(target.parent().unwrap().canonicalize().unwrap().starts_with(probes));
        std::fs::write(target, serde_json::to_vec(&trace).unwrap()).unwrap();
    }
}

#[cfg(windows)]
#[test]
fn actual_native_rename_and_availability_only_preserve_but_same_plaintext_rotation_revokes() {
    let trace = native_trace();
    for frame in trace["initial"].as_array().unwrap().iter().filter(|frame| {
        frame["operation"] == "fence" || frame["operation"] == "publish"
    }) {
        assert_eq!(frame["mutationEffect"], "revoke_active");
    }
    for step in trace["steps"].as_array().unwrap() {
        assert!(!step["connection"].to_string().contains("mutationEffect"));
        let expected = match step["name"].as_str().unwrap() {
            "rename" | "disable" | "enable" => "preserve_active",
            _ => "revoke_active",
        };
        for frame in step["frames"].as_array().unwrap().iter().filter(|frame| {
            frame["operation"] == "fence" || frame["operation"] == "publish"
        }) {
            assert_eq!(frame["mutationEffect"], expected, "{} {}", step["name"], frame["operation"]);
        }
    }
}
