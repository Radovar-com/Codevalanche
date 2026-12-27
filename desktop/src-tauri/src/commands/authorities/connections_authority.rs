use super::connections_publication::{self, ConnectionsTransport};
use super::connections_store::ConnectionStore;
use super::secrets_custody::OsCryptCustody;
use super::secrets_store::SecretCustody;
use super::security_state::SecurityStateAuthorityImpl;
use serde_json::{json, Value};

#[path = "connection_receipt_view.rs"]
pub(super) mod receipt_view;

/// Custody for a store that holds no ciphertext: there is nothing to decrypt
/// and republication never encrypts, so no key is opened or minted for it.
struct NoKeyCustody;

impl SecretCustody for NoKeyCustody {
    fn decrypt(&self, _ciphertext: &[u8]) -> Option<String> {
        None
    }
    fn encrypt(&self, _plaintext: &str) -> Option<Vec<u8>> {
        None
    }
}

impl SecurityStateAuthorityImpl {
    pub fn with_connections_transport(mut self, transport: ConnectionsTransport) -> Self {
        self.connections_transport = Some(transport);
        self
    }

    pub(super) fn connection_command(&self, path: &str, request: &Value) -> Value {
        if let Err(error) = crate::commands::security_state::validate_request(path, request) {
            return error.to_value();
        }
        let _serialized = self
            .mutations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut store = match ConnectionStore::load(&self.config.user_data_path) {
            Ok(store) => store,
            Err(error) => return json!({"ok":false,"error":error.code()}),
        };
        let result = match path {
            "secrets.connectionsList" => return self.with_current_inventory_receipt(store.list()),
            "secrets.connectionCreate" => store.create(request),
            "secrets.connectionDiscard" => store.discard(request),
            "secrets.connectionDelete" => {
                let answer = self.delete_connection_locked(&mut store, request);
                return self.with_current_inventory_receipt(answer);
            }
            "secrets.connectionPrepare" => {
                let Ok(custody) = OsCryptCustody::open_or_mint(&self.config.user_data_path) else {
                    return json!({"ok":false,"error":"encryption_unavailable"});
                };
                store.prepare(request, &custody)
            }
            "secrets.connectionActivate" => {
                let Ok(custody) = OsCryptCustody::open_or_mint(&self.config.user_data_path) else {
                    return json!({"ok":false,"error":"encryption_unavailable"});
                };
                let answer = self.activate_connection_locked(&mut store, request, &custody);
                return self.with_current_inventory_receipt(answer);
            }
            _ => Err("connection_request_invalid"),
        };
        match result {
            Ok(answer) => match store.save(&self.config.user_data_path) {
                Ok(()) => {
                    if path == "secrets.connectionDiscard" {
                        if let Ok(custody) =
                            OsCryptCustody::open_or_mint(&self.config.user_data_path)
                        {
                            let _ = self.reconcile_connections_locked(&mut store, &custody);
                        }
                        return self.with_current_inventory_receipt(json!({"ok":true,"connection":store.connection(request["connectionId"].as_str().unwrap_or_default()).unwrap_or(Value::Null)}));
                    }
                    self.with_current_inventory_receipt(answer)
                }
                Err(error) => json!({"ok":false,"error":error.code()}),
            },
            Err(error) => json!({"ok":false,"error":error}),
        }
    }

    /// Reload the saved owner document rather than replaying a mutation when a
    /// descriptive delivery was lost. This path never opens credential custody.
    fn with_current_inventory_receipt(&self, mut answer: Value) -> Value {
        let delivered = ConnectionStore::load(&self.config.user_data_path).ok().is_some_and(|store| {
            self.connections_transport.as_ref().is_some_and(|transport| {
                connections_publication::challenge(transport).is_some_and(|incarnation| {
                    connections_publication::inventory_for(transport, &incarnation, &store)
                })
            })
        });
        if answer["ok"] == true {
            answer["metadataState"] = json!(receipt_view::delivery(delivered));
        }
        answer
    }

    fn activate_connection_locked(
        &self,
        store: &mut ConnectionStore,
        request: &Value,
        custody: &dyn SecretCustody,
    ) -> Value {
        if store.is_deleted(request["connectionId"].as_str().unwrap_or_default()) { return json!({"ok":false,"error":"connection_deleted"}); }
        if store.deletion_pending(request["connectionId"].as_str().unwrap_or_default()) { return json!({"ok":false,"error":"connection_delete_pending"}); }
        if let Some(mut receipt) = store.old_receipt(request) {
            receipt["runtimeState"] = json!(receipt_view::MUTATION_PENDING);
            return receipt;
        }
        let Some(transport) = self.connections_transport.as_ref() else {
            return json!({"ok":false,"error":"connection_publication_failed"});
        };
        let Some(incarnation) = connections_publication::challenge(transport) else {
            return json!({"ok":false,"error":"connection_publication_failed"});
        };
        let cold = connections_publication::is_cold(transport, &incarnation, &request["connectionId"]);
        if cold
            && !connections_publication::snapshot_for(transport, &incarnation, store, custody)
        {
            return json!({"ok":false,"error":"connection_publication_failed"});
        }
        let retry = store.is_retry(request);
        // Validate CAS and ownership in an isolated draft before fencing. No
        // rejected request can strand somebody else's active instance.
        if !retry {
            let mut draft = match ConnectionStore::from_document(store.document.clone()) {
                Ok(s) => s,
                Err(_) => return json!({"ok":false,"error":"connection_store_invalid"}),
            };
            if let Err(error) = draft.activate(request) {
                return json!({"ok":false,"error":error});
            }
            if !connections_publication::fence_with_effect(transport, &incarnation, store.epoch(), request, draft.mutation_effect(request)) {
                return json!({"ok":false,"error":"connection_publication_failed"});
            }
            // The disk switch follows an exact ACK from this incarnation. On
            // an atomic-write failure the old pair remains durable and the
            // child stays fenced. A retry repeats the same checked mutation.
            *store = draft;
            if let Err(error) = store.save(&self.config.user_data_path) {
                return json!({"ok":false,"error":error.code()});
            }
        }
        // A fresh process has no surviving old lease. Its exact cold snapshot
        // already installed the durable retry pair, without inventing a fence.
        let published = (retry && cold) ||
            connections_publication::publish(transport, &incarnation, store, request, custody);
        let environment_ready = self.reload_legacy_default(store, request["connectionId"].as_str().unwrap_or_default());
        let ready = published && environment_ready;
        if ready {
            let Some(id) = request["connectionId"].as_str() else {
                return json!({"ok":false,"error":"connection_request_invalid"});
            };
            store.mark_published(id);
            // A failed metadata write must not claim a persisted readiness
            // receipt; exact retry/status can reconcile the already-live pair.
            if store.save(&self.config.user_data_path).is_err() {
                return json!({"ok":true,"connection":store.connection(id).unwrap_or(Value::Null),"runtimeState":receipt_view::MUTATION_PENDING});
            }
        }
        json!({"ok":true,"connection":store.connection(request["connectionId"].as_str().unwrap_or_default()).unwrap_or(Value::Null),"runtimeState":receipt_view::runtime(ready)})
    }

    fn reload_legacy_default(&self, store: &ConnectionStore, connection_id: &str) -> bool {
        if !store.is_legacy_default(connection_id) { return true; }
        let row = &store.document["connections"][connection_id];
        let kind = if row["activation"]["credentialRef"].is_null() { "delete" } else { "set" };
        (self.config.reload_secrets)(kind, row["providerId"].as_str().unwrap_or_default())
    }

    /// Reads CURRENT encrypted custody while holding the same mutation lock as
    /// activation. It never captures a boot snapshot in a restart closure.
    pub fn republish_connections(&self) -> bool {
        let _serialized = self
            .mutations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(transport) = self.connections_transport.as_ref() else {
            return false;
        };
        let Some(incarnation) = connections_publication::challenge(transport) else {
            return false;
        };
        let Ok(mut store) = ConnectionStore::load(&self.config.user_data_path) else {
            return false;
        };
        // Runs on every launch and every backend restart: persist only what
        // the load actually migrated/normalized, never an identical rewrite.
        if store.save_if_changed(&self.config.user_data_path).is_err() {
            return false;
        }
        // Even a profile with only drafts/unsupported configurations has an
        // inventory. Descriptive delivery does not require or mint custody.
        let _ = connections_publication::inventory_for(transport, &incarnation, &store);
        // A store with no encrypted material has nothing to decrypt: open an
        // existing key if there is one, but never MINT key material (DPAPI)
        // just to publish an empty snapshot at startup.
        let custody: Box<dyn SecretCustody> = if store.has_encrypted_material() {
            match OsCryptCustody::open_or_mint(&self.config.user_data_path) {
                Ok(custody) => Box::new(custody),
                Err(_) => return false,
            }
        } else {
            match OsCryptCustody::open(&self.config.user_data_path) {
                Ok(custody) => Box::new(custody),
                Err(_) => Box::new(NoKeyCustody),
            }
        };
        if !self.reconcile_connections_for_locked(&mut store, custody.as_ref(), transport, &incarnation) {
            return false;
        }
        let saved = store.save_if_changed(&self.config.user_data_path).is_ok();
        if saved { let _ = connections_publication::inventory_for(transport, &incarnation, &store); }
        saved
    }

    fn reconcile_connections_locked(
        &self,
        store: &mut ConnectionStore,
        custody: &dyn SecretCustody,
    ) -> bool {
        let Some(transport) = self.connections_transport.as_ref() else {
            return false;
        };
        let Some(incarnation) = connections_publication::challenge(transport) else {
            return false;
        };
        if !self.reconcile_connections_for_locked(store, custody, transport, &incarnation) {
            return false;
        }
        store.save(&self.config.user_data_path).is_ok()
    }

    fn reconcile_connections_for_locked(
        &self,
        store: &mut ConnectionStore,
        custody: &dyn SecretCustody,
        transport: &ConnectionsTransport,
        incarnation: &str,
    ) -> bool {
        if !self.reconcile_deletions_locked(store, transport, incarnation) { return false; }
        let probe = json!(format!("cvconn_{}", uuid::Uuid::new_v4()));
        let cold = connections_publication::is_cold(transport, incarnation, &probe);
        let mut recovery = serde_json::Map::new();
        let mut ready_ids = Vec::new();
        for (id, row) in store.document["connections"]
            .as_object()
            .into_iter()
            .flatten()
        {
            if !store.supports_configuration(id) {
                continue;
            }
            if cold {
                ready_ids.push(id.clone());
                continue;
            }
            let Some(status) = transport(
                &json!({"operation":"status","incarnationId":incarnation,"connectionId":id}),
            ) else {
                return false;
            };
            if !status.as_object().is_some_and(|o| o.len() == 8 + usize::from(o.contains_key("mutationEffect")))
                || connections_publication::reported_effect(&status).is_none()
                || status["ok"] != true
                || status["incarnationId"] != incarnation
                || status["connectionId"] != *id
                || status["storeEpoch"] != store.epoch()
            {
                return false;
            }
            match status["state"].as_str() {
                Some("fenced") => {
                    let mutation = &status["mutationId"];
                    if mutation.is_null() {
                        return false;
                    }
                    if *mutation == row["discardedMutationId"]
                        || (*mutation == row["lastMutation"]["request"]["mutationId"]
                            && row["publicationPending"] == true)
                    {
                        let expected_effect = if *mutation == row["discardedMutationId"] {
                            row["discardedMutationEffect"].as_str().unwrap_or("revoke_active")
                        } else {
                            store.mutation_effect(&row["lastMutation"]["request"])
                        };
                        if connections_publication::reported_effect(&status) != Some(expected_effect) { return false; }
                        recovery.insert(id.clone(), if expected_effect == "preserve_active" {
                            json!({"mutationId":mutation,"mutationEffect":expected_effect})
                        } else { mutation.clone() });
                        ready_ids.push(id.clone());
                    } else if *mutation != row["pending"]["mutationId"] {
                        return false;
                    }
                }
                Some("ready") | Some("missing") => ready_ids.push(id.clone()),
                _ => return false,
            }
        }
        let recovery = if recovery.is_empty() {
            None
        } else {
            Some(Value::Object(recovery))
        };
        if !connections_publication::snapshot_with_recovery(
            transport,
            incarnation,
            store,
            custody,
            recovery,
        ) {
            return false;
        }
        for id in ready_ids {
            // The snapshot omitted this unreadable credential. Leave that row
            // pending, and keep reconciling the healthy rows it did publish.
            if matches!(store.publication(&id, custody), Err("connection_decrypt_failed")) {
                continue;
            }
            if !self.reload_legacy_default(store, &id) { return false; }
            store.mark_published(&id);
        }
        true
    }

    pub(super) fn mutate_legacy_connection(&self, request: &Value, delete: bool) -> Value {
        let provider = if delete {
            request.as_str().unwrap_or_default()
        } else {
            request["providerId"].as_str().unwrap_or_default()
        };
        if !super::secrets_store::is_provider_id(provider) {
            return json!({"ok":false,"error":"unknown_provider"});
        }
        if !delete {
            if let Err(error) = super::secrets_store::validate_set(
                provider,
                request["value"].as_str().unwrap_or_default(),
            ) {
                return json!({"ok":false,"error":error});
            }
        }
        let _serialized = self
            .mutations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Ok(custody) = OsCryptCustody::open_or_mint(&self.config.user_data_path) else {
            return json!({"ok":false,"error":"encryption_unavailable"});
        };
        let mut store = match ConnectionStore::load(&self.config.user_data_path) {
            Ok(store) => store,
            Err(error) => return json!({"ok":false,"error":error.code()}),
        };
        if delete && store.document["legacyDefaults"].get(provider).is_none() && store.document["retiredLegacyDefaults"].get(provider).is_some() {
            let mut answer = json!({"ok":true});
            let report = self.runtime_report("delete", provider);
            answer["runtimeState"] = report["runtimeState"].clone();
            if let Some(warning) = report.get("warning") { answer["warning"] = warning.clone(); }
            return self.with_current_inventory_receipt(answer);
        }
        let connection_id = match store.ensure_legacy_default(provider) {
            Ok(id) => id,
            Err(error) => return json!({"ok":false,"error":error}),
        };
        let row = match store.connection(&connection_id) {
            Ok(row) => row,
            Err(error) => return json!({"ok":false,"error":error}),
        };
        let secret = if delete {
            json!({"operation":"clear"})
        } else {
            json!({"operation":"set","value":request["value"]})
        };
        let retry = match store.legacy_retry_request(
            &connection_id,
            if delete {
                None
            } else {
                request["value"].as_str()
            },
            &custody,
        ) {
            Ok(value) => value,
            Err(error) => return json!({"ok":false,"error":error}),
        };
        let activation_request = if let Some(retry) = retry {
            retry
        } else {
            let prepared=match store.prepare(&json!({"connectionId":connection_id,"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null),"patch":{},"secret":secret}),&custody){Ok(answer)=>answer,Err(error)=>return json!({"ok":false,"error":error})};
            if let Err(error) = store.save(&self.config.user_data_path) {
                return json!({"ok":false,"error":error.code()});
            }
            json!({"connectionId":connection_id,"mutationId":prepared["mutationId"],"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null)})
        };
        let mut activated = self.activate_connection_locked(&mut store, &activation_request, &custody);
        if activated["error"] == "connection_publication_failed" {
            // BASE saves remain available while the sidecar is stopped or its
            // publication transport is unavailable. Keep pending publication
            // durable and report restart_required; never claim it is live.
            if let Err(error) = store.activate(&activation_request) { return json!({"ok":false,"error":error}); }
            if let Err(error) = store.save(&self.config.user_data_path) { return json!({"ok":false,"error":error.code()}); }
            let _ = self.reload_legacy_default(&store, &connection_id);
            activated = json!({"ok":true,"runtimeState":receipt_view::MUTATION_PENDING});
        }
        let activated = self.with_current_inventory_receipt(activated);
        if activated["ok"] != true { return activated; }
        use super::security_state::reload_view::{READY, RESTART_REQUIRED, RELOAD_WARNING};
        let ready = activated["runtimeState"] == READY;
        let mut answer =
            json!({"ok":true,"runtimeState":if ready{READY}else{RESTART_REQUIRED}});
        if !delete {
            answer["ref"] = json!({"uri":format!("codevalanche-secret://{provider}"),"backend":"encrypted_local"});
        }
        if !ready {
            answer["warning"] = json!(RELOAD_WARNING);
        }
        answer
    }
}
