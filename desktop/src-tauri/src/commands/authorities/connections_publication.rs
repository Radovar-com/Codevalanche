//! Shell-private frames to the exact sidecar incarnation. No renderer reader,
//! process-global environment mutation, or credential-bearing diagnostics.
use serde_json::{json, Value};
use std::sync::Arc;

pub const ROUTE: &str = "/api/codevalanche-desktop/secrets/connections/reload";
pub type ConnectionsTransport = Arc<dyn Fn(&Value) -> Option<Value> + Send + Sync>;

pub fn transport(
    config: super::security_state::SidecarSecretsReloaderConfig,
) -> ConnectionsTransport {
    Arc::new(move |body| {
        let response = super::sidecar_http::request_private_json(
            &config.sidecar_origin,
            ROUTE,
            body,
            &config.launch_token,
            &config.admission_secret,
            None,
            Some(config.timeout),
        )
        .ok()?;
        if !(200..300).contains(&response.status) {
            return None;
        }
        response.body
    })
}

/// The sidecar stays the authority for as long as it runs; the native runtime
/// authority (`connections_runtime`) is fed the same private frames under its
/// own incarnation, so a native run captures the same leases Node would. The
/// primary's answer is the shell's answer: a native mirror that is behind only
/// ever refuses a native run (cold, stale), never a Node one. When the sidecar
/// is gone, `native(...)` below is the whole transport.
pub fn mirrored(primary: ConnectionsTransport, authority: Arc<codevalanche_ai_connections::connections_runtime::RuntimeAuthority>) -> ConnectionsTransport {
    let incarnation: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
    Arc::new(move |body| {
        let answer = primary(body);
        let mut held = incarnation.lock().unwrap_or_else(|e| e.into_inner());
        if body["operation"] == "challenge" {
            *held = authority.apply(body)["incarnationId"].as_str().map(str::to_owned);
        } else if let Some(own) = held.as_deref() {
            let mut frame = body.clone();
            if frame.get("incarnationId").is_some() {
                frame["incarnationId"] = json!(own);
            }
            authority.apply(&frame);
        }
        answer
    })
}
/// The in-process authority alone: no sidecar to publish to.
pub fn native(authority: Arc<codevalanche_ai_connections::connections_runtime::RuntimeAuthority>) -> ConnectionsTransport {
    Arc::new(move |body| Some(authority.apply(body)))
}

pub fn challenge(transport: &ConnectionsTransport) -> Option<String> {
    let answer = transport(&json!({"operation":"challenge"}))?;
    let object = answer.as_object()?;
    let id = answer.get("incarnationId")?.as_str()?;
    if object.len() != 2 || answer["ok"] != true || uuid::Uuid::parse_str(id).is_err() {
        return None;
    }
    Some(id.to_owned())
}

/// Descriptive publication has its own exact receipt. Failure never changes
/// credential bindings, a fence, or the saved business mutation's result.
pub fn inventory_for(
    transport: &ConnectionsTransport,
    incarnation: &str,
    store: &super::connections_store::ConnectionStore,
) -> bool {
    let mut frame = store.inventory();
    frame["operation"] = json!("inventory");
    frame["incarnationId"] = json!(incarnation);
    transport(&frame).is_some_and(|answer| answer == json!({"ok":true,
        "incarnationId":incarnation,"storeEpoch":store.epoch(),"storeRevision":store.revision(),
        "metadataRevision":store.metadata_revision(),"state":"current"}))
}

pub fn is_cold(transport: &ConnectionsTransport, incarnation: &str, connection_id: &Value) -> bool {
    transport(&json!({"operation":"status","incarnationId":incarnation,"connectionId":connection_id})).is_some_and(|answer|
        answer==json!({"ok":true,"incarnationId":incarnation,"connectionId":connection_id,"storeEpoch":null,"storeRevision":null,"mutationId":null,"activationId":null,"state":"cold"}))
}

pub fn fence(
    transport: &ConnectionsTransport,
    incarnation: &str,
    epoch: &str,
    request: &Value,
) -> bool {
    fence_with_effect(transport, incarnation, epoch, request, "revoke_active")
}

pub fn fence_with_effect(
    transport: &ConnectionsTransport, incarnation: &str, epoch: &str,
    request: &Value, mutation_effect: &str,
) -> bool {
    let frame = json!({"operation":"fence","incarnationId":incarnation,"storeEpoch":epoch,"connectionId":request["connectionId"],"mutationId":request["mutationId"],"expectedActivationId":request["expectedActivationId"],"mutationEffect":mutation_effect});
    let mut expected = json!({"ok":true,"incarnationId":incarnation,"storeEpoch":epoch,"connectionId":request["connectionId"],"mutationId":request["mutationId"],"state":"fenced"});
    if mutation_effect == "preserve_active" { expected["mutationEffect"] = json!(mutation_effect); }
    if transport(&frame).is_some_and(|answer| answer == expected) {
        return true;
    }
    status_matches_with_effect(transport, incarnation, epoch, request, None, "fenced", mutation_effect)
}

pub fn publish(
    transport: &ConnectionsTransport,
    incarnation: &str,
    store: &super::connections_store::ConnectionStore,
    request: &Value,
    custody: &dyn super::secrets_store::SecretCustody,
) -> bool {
    let Some(id) = request["connectionId"].as_str() else {
        return false;
    };
    let Ok(mut frame) = store.publication(id, custody) else {
        return false;
    };
    frame["operation"] = json!("publish");
    frame["incarnationId"] = json!(incarnation);
    frame["storeEpoch"] = json!(store.epoch());
    frame["storeRevision"] = json!(store.revision());
    frame["mutationId"] = request["mutationId"].clone();
    frame["legacyDefault"] = json!(store.is_legacy_default(id));
    let mutation_effect = store.mutation_effect(request);
    frame["mutationEffect"] = json!(mutation_effect);
    let mut expected = json!({"ok":true,"incarnationId":incarnation,"storeEpoch":store.epoch(),"connectionId":request["connectionId"],"mutationId":request["mutationId"],"activationId":frame["activation"]["activationId"],"state":"ready"});
    if mutation_effect == "preserve_active" { expected["mutationEffect"] = json!(mutation_effect); }
    if transport(&frame).is_some_and(|answer| answer == expected) {
        return true;
    }
    status_matches_with_effect(
        transport,
        incarnation,
        store.epoch(),
        request,
        frame["activation"]["activationId"].as_str(),
        "ready",
        mutation_effect,
    )
}

pub fn snapshot_for(
    transport: &ConnectionsTransport,
    incarnation: &str,
    store: &super::connections_store::ConnectionStore,
    custody: &dyn super::secrets_store::SecretCustody,
) -> bool {
    snapshot_with_recovery(transport, incarnation, store, custody, None)
}

/// Subtractive delivery and exact retry/absence acknowledgement. No secret is sent.
pub fn remove_for(transport: &ConnectionsTransport, incarnation: &str, store: &super::connections_store::ConnectionStore, record: &Value) -> bool {
    let request = &record["request"];
    let frame = json!({"operation":"remove","incarnationId":incarnation,"storeEpoch":store.epoch(),"storeRevision":store.revision(),
        "connectionId":request["connectionId"],"providerId":record["providerId"],"mutationId":record["mutationId"],
        "expectedActivationId":request["expectedActivationId"],"legacyDefault":record["legacyDefault"]});
    if transport(&frame).is_some_and(|answer| answer == json!({"ok":true,"incarnationId":incarnation,"storeEpoch":store.epoch(),"storeRevision":store.revision(),
        "connectionId":request["connectionId"],"mutationId":record["mutationId"],"state":"removed"})) { return true; }
    let Some(answer) = transport(&json!({"operation":"status","incarnationId":incarnation,"connectionId":request["connectionId"]})) else { return false; };
    answer.as_object().is_some_and(|object| object.len() == 8)
        && answer["ok"] == true && answer["incarnationId"] == incarnation && answer["storeEpoch"] == store.epoch()
        && answer["connectionId"] == request["connectionId"] && answer["activationId"].is_null()
        && answer["storeRevision"].as_u64().is_some_and(|revision| revision >= record["committedRevision"].as_u64().unwrap_or(u64::MAX) && revision <= store.revision())
        && ((answer["state"] == "removed" && answer["mutationId"] == record["mutationId"])
            || (answer["state"] == "missing" && answer["mutationId"].is_null()))
}
pub fn snapshot_with_recovery(
    transport: &ConnectionsTransport,
    incarnation: &str,
    store: &super::connections_store::ConnectionStore,
    custody: &dyn super::secrets_store::SecretCustody,
    recovery: Option<Value>,
) -> bool {
    let Ok(mut frame) = store.snapshot(custody) else {
        return false;
    };
    frame["incarnationId"] = json!(incarnation);
    if let Some(recovery) = recovery {
        frame["recovery"] = recovery;
    }
    transport(&frame).is_some_and(|answer|answer==json!({"ok":true,"incarnationId":incarnation,"storeEpoch":store.epoch(),"storeRevision":store.revision(),"state":"ready"}))
}

pub fn reported_effect(answer: &Value) -> Option<&str> {
    match answer.get("mutationEffect") {
        None => Some("revoke_active"),
        Some(Value::String(effect)) if effect == "preserve_active" || effect == "revoke_active" => Some(effect),
        _ => None,
    }
}

fn status_matches_with_effect(
    transport: &ConnectionsTransport, incarnation: &str, epoch: &str,
    request: &Value, activation: Option<&str>, state: &str, mutation_effect: &str,
) -> bool {
    let Some(answer) = transport(
        &json!({"operation":"status","incarnationId":incarnation,"connectionId":request["connectionId"]}),
    ) else {
        return false;
    };
    answer.as_object().is_some_and(|o| o.len() == 8 + usize::from(o.contains_key("mutationEffect")))
        && reported_effect(&answer) == Some(mutation_effect)
        && answer["ok"] == true
        && answer["incarnationId"] == incarnation
        && answer["storeEpoch"] == epoch
        && answer["connectionId"] == request["connectionId"]
        && ((state == "ready" && mutation_effect == "revoke_active") || answer["mutationId"] == request["mutationId"])
        && answer["state"] == state
        && answer["storeRevision"].as_u64().is_some()
        && answer["activationId"]
            == activation
                .map(json_string)
                .unwrap_or_else(|| request["expectedActivationId"].clone())
}
fn json_string(value: &str) -> Value {
    json!(value)
}

#[cfg(test)]
#[path = "connections_publication_tests.rs"]
mod tests;
