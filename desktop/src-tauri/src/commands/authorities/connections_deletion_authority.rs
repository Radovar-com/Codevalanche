use super::connections_publication::{self, ConnectionsTransport};
use super::connections_store::ConnectionStore;
use super::secrets_custody::OsCryptCustody;
use super::secrets_store::SecretCustody;
use super::security_state::SecurityStateAuthorityImpl;
use serde_json::{json, Value};

struct NoCredentials;
impl SecretCustody for NoCredentials {
    fn encrypt(&self, _: &str) -> Option<Vec<u8>> { None }
    fn decrypt(&self, _: &[u8]) -> Option<String> { None }
}

impl SecurityStateAuthorityImpl {
    fn delete_status(store: &ConnectionStore, request: &Value, transport: &ConnectionsTransport, incarnation: &str) -> Option<Value> {
        let answer = transport(&json!({"operation":"status","incarnationId":incarnation,"connectionId":request["connectionId"]}))?;
        let object = answer.as_object()?;
        if object.len() != 8 + usize::from(object.contains_key("mutationEffect"))
            || object.keys().any(|key| !matches!(key.as_str(), "ok"|"incarnationId"|"storeEpoch"|"storeRevision"|"connectionId"|"mutationId"|"activationId"|"state"|"mutationEffect"))
            || answer["ok"] != true || answer["incarnationId"] != incarnation || answer["connectionId"] != request["connectionId"]
            || connections_publication::reported_effect(&answer).is_none() { return None; }
        if answer["state"] == "cold" {
            return (answer == json!({"ok":true,"incarnationId":incarnation,"storeEpoch":null,"storeRevision":null,"connectionId":request["connectionId"],"mutationId":null,"activationId":null,"state":"cold"})).then_some(answer);
        }
        if answer["storeEpoch"] != store.epoch() || answer["storeRevision"].as_u64().is_none_or(|revision| revision > store.revision())
            || answer["activationId"] != request["expectedActivationId"] { return None; }
        Some(answer)
    }
    fn unused_prepare_status(status: &Value, record: &Value) -> bool {
        status["state"] == "cold"
            || (status["state"] == "ready" && !status["activationId"].is_null())
            || (status["state"] == "missing" && status["activationId"].is_null() && status["mutationId"].is_null())
            || (status["state"] == "fenced" && status["mutationId"] == record["mutationId"] && connections_publication::reported_effect(status) == Some("revoke_active"))
    }
    /// A late normal-activation fence can win after preflight. Only exact native
    /// pending ownership proves our different delete fence never acquired it.
    fn abandon_delete_for_owned_activation(&self, store: &mut ConnectionStore, request: &Value, status: &Value) -> Result<bool, &'static str> {
        let record = &store.document["deletionRequests"][request["requestId"].as_str().unwrap_or_default()];
        let row = &store.document["connections"][request["connectionId"].as_str().unwrap_or_default()];
        let pending = &row["pending"];
        if record["committed"] != false || pending.is_null() || status["state"] != "fenced"
            || status["mutationId"] != pending["mutationId"] || status["mutationId"] == record["mutationId"] { return Ok(false); }
        store.validate_unused_deletion_preparation(row)?;
        let activation_request = json!({"connectionId":request["connectionId"],"mutationId":pending["mutationId"],"expectedRevision":pending["baseRevision"],"expectedActivationId":pending["expectedActivationId"]});
        if connections_publication::reported_effect(status) != Some(store.mutation_effect(&activation_request)) { return Ok(false); }
        let mut draft = ConnectionStore::from_document(store.document.clone()).map_err(|_| "connection_store_invalid")?;
        draft.abort_unfenced_deletion(request)?;
        draft.save(&self.config.user_data_path).map_err(|error| error.code())?;
        *store = draft;
        Ok(true)
    }
    pub(super) fn delete_connection_locked(&self, store: &mut ConnectionStore, request: &Value) -> Value {
        let mut draft = match ConnectionStore::from_document(store.document.clone()) { Ok(value) => value, Err(_) => return json!({"ok":false,"error":"connection_store_invalid"}) };
        let record = match draft.stage_deletion(request) { Ok(value) => value, Err(error) => return json!({"ok":false,"error":error}) };
        if record["committed"] != true && !store.document["connections"][request["connectionId"].as_str().unwrap_or_default()]["pending"].is_null() {
            let Some(transport) = self.connections_transport.as_ref() else { return json!({"ok":false,"error":"connection_publication_failed"}); };
            let Some(incarnation) = connections_publication::challenge(transport) else { return json!({"ok":false,"error":"connection_publication_failed"}); };
            let Some(status) = Self::delete_status(store, request, transport, &incarnation) else { return json!({"ok":false,"error":"connection_publication_failed"}); };
            if !Self::unused_prepare_status(&status, &record) {
                if let Err(error) = self.abandon_delete_for_owned_activation(store, request, &status) { return json!({"ok":false,"error":error}); }
                return json!({"ok":false,"error":"connection_delete_pending"});
            }
        }
        *store = draft;
        // The recoverable native operation identity is durable before its fence.
        if let Err(error) = store.save(&self.config.user_data_path) { return json!({"ok":false,"error":error.code()}); }
        let Some(transport) = self.connections_transport.as_ref() else { return json!({"ok":false,"error":"connection_publication_failed"}); };
        let Some(incarnation) = connections_publication::challenge(transport) else { return json!({"ok":false,"error":"connection_publication_failed"}); };
        match self.finish_deletion_locked(store, request, transport, &incarnation) {
            Ok(ready) => json!({"ok":true,"connectionId":request["connectionId"],"runtimeState":super::connections_authority::receipt_view::runtime(ready)}),
            Err(error) => json!({"ok":false,"error":error}),
        }
    }

    fn finish_deletion_locked(&self, store: &mut ConnectionStore, request: &Value, transport: &ConnectionsTransport, incarnation: &str) -> Result<bool, &'static str> {
        let record = store.stage_deletion(request)?;
        if record["committed"] != true && !store.document["connections"][request["connectionId"].as_str().unwrap_or_default()]["pending"].is_null() {
            let status = Self::delete_status(store, request, transport, incarnation).ok_or("connection_publication_failed")?;
            if !Self::unused_prepare_status(&status, &record) {
                self.abandon_delete_for_owned_activation(store, request, &status)?;
                return Err("connection_delete_pending");
            }
        }
        // Deletion never mints custody. Drafts need none; existing active peers
        // can be hydrated only through the existing owned custody key.
        let custody = OsCryptCustody::open(&self.config.user_data_path).ok();
        let empty = NoCredentials;
        let custody: &dyn SecretCustody = custody.as_ref().map(|value| value as &dyn SecretCustody).unwrap_or(&empty);
        let cold = connections_publication::is_cold(transport, incarnation, &request["connectionId"]);
        if cold && !connections_publication::snapshot_for(transport, incarnation, store, custody) { return Err("connection_publication_failed"); }
        let fence_request = json!({"connectionId":request["connectionId"],"mutationId":record["mutationId"],"expectedActivationId":request["expectedActivationId"]});
        if record["committed"] != true {
            if !connections_publication::fence(transport, incarnation, store.epoch(), &fence_request) {
                if let Some(status) = Self::delete_status(store, request, transport, incarnation) {
                    if self.abandon_delete_for_owned_activation(store, request, &status)? { return Err("connection_delete_pending"); }
                }
                return Err("connection_publication_failed");
            }
            let mut draft = ConnectionStore::from_document(store.document.clone()).map_err(|_| "connection_store_invalid")?;
            draft.commit_deletion(request)?;
            draft.save(&self.config.user_data_path).map_err(|error| error.code())?;
            *store = draft;
        }
        let record = store.stage_deletion(request)?;
        // Clearing the default must reach legacy process.env readers too.
        // Retry the same callback on an exact delete retry or reconciliation.
        let environment_ready = record["legacyDefault"] != true
            || store.document["legacyDefaults"].get(record["providerId"].as_str().unwrap_or_default()).is_some()
            || (self.config.reload_secrets)("delete", record["providerId"].as_str().unwrap_or_default());
        let mut ready = connections_publication::remove_for(transport, incarnation, store, &record);
        if !ready && connections_publication::fence(transport, incarnation, store.epoch(), &fence_request) {
            ready = connections_publication::remove_for(transport, incarnation, store, &record);
        }
        ready = ready && environment_ready;
        if ready {
            store.mark_deletion_published(request);
            if store.save(&self.config.user_data_path).is_err() { return Ok(false); }
        }
        Ok(ready)
    }

    pub(super) fn reconcile_deletions_locked(&self, store: &mut ConnectionStore, transport: &ConnectionsTransport, incarnation: &str) -> bool {
        for request in store.deletion_requests() {
            match self.finish_deletion_locked(store, &request, transport, incarnation) {
                Ok(true) => {},
                Err("connection_delete_pending") if store.document["deletionRequests"].get(request["requestId"].as_str().unwrap_or_default()).is_none() => {},
                _ => return false,
            }
        }
        true
    }
}
