use super::*;

/// A saved key was given to one address. Moving it to another address would send
/// it to a different service, so the new address needs its own key.
pub(super) fn saved_key_would_change_address(row: &Value, config: &Value, reference: &Value) -> bool {
    row["providerId"] == "openai-compatible-cloud"
        && !reference.is_null()
        && *reference == row["activation"]["credentialRef"]
        && normalized_compatible_cloud_run_config(&row["config"]["runConfig"])
            != normalized_compatible_cloud_run_config(&config["runConfig"])
}

impl ConnectionStore {
    pub fn validate_unused_deletion_preparation(&self, row: &Value) -> Result<(), &'static str> {
        let pending = &row["pending"];
        if pending.is_null() { return Ok(()); }
        let fields = pending.as_object().ok_or("connection_delete_pending")?;
        if fields.len() != 9 || fields.keys().any(|key| !matches!(key.as_str(), "mutationId"|"baseRevision"|"expectedActivationId"|"preparedRevision"|"label"|"config"|"credentialRef"|"secretOperation"|"mutationEffect"))
            || pending["baseRevision"] != row["configRevision"] || pending["preparedRevision"].as_u64() != row["configRevision"].as_u64().and_then(|revision| revision.checked_add(1))
            || pending["expectedActivationId"] != row["activation"].get("activationId").cloned().unwrap_or(Value::Null)
            || !pending["mutationId"].as_str().is_some_and(|value| value.starts_with("cvmut_") && value.len() <= 128)
            || pending["mutationEffect"] != prepared_effect(row, pending)
            || pending["config"]["policyId"] != "codevalanche-api-key" || pending["config"]["policyRevision"] != 1
            || !pending["config"]["enabledForNewRuns"].is_boolean()
            // A compatible cloud connection prepares its endpoint with the key; every other family keeps an empty run config.
            || !(if row["providerId"] == "openai-compatible-cloud" { normalized_compatible_cloud_run_config(&pending["config"]["runConfig"]).is_some() } else { pending["config"]["runConfig"] == json!({}) })
        { return Err("connection_delete_pending"); }
        self.validate_reference(row["connectionId"].as_str().ok_or("connection_store_invalid")?, &pending["credentialRef"])?;
        match pending["secretOperation"].as_str() {
            Some("set") if pending["credentialRef"].is_object() => Ok(()),
            Some("clear") if pending["credentialRef"].is_null() => Ok(()),
            Some("preserve") if pending["credentialRef"] == row["activation"].get("credentialRef").cloned().unwrap_or(Value::Null) => Ok(()),
            _ => Err("connection_delete_pending"),
        }
    }
    pub(super) fn validate_deletion_records(&self) -> Result<(), StoreError> {
        let valid_opaque = |value: &Value| value.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
        for (request_id, record) in self.document["deletionRequests"].as_object().ok_or(StoreError::InvalidShape)? {
            let valid = || -> Option<()> {
                if uuid::Uuid::parse_str(request_id).ok()?.to_string() != *request_id { return None; }
                let fields = record.as_object()?;
                if fields.keys().any(|key| !matches!(key.as_str(), "request"|"mutationId"|"providerId"|"legacyDefault"|"committed"|"published"|"committedRevision")) || fields.len() != if record["committed"] == true {7}else{6} { return None; }
                let request = &record["request"];
                let req = request.as_object()?;
                if req.len() != 4 || req.keys().any(|key| !matches!(key.as_str(), "requestId"|"connectionId"|"expectedRevision"|"expectedActivationId")) || request["requestId"] != *request_id { return None; }
                let connection_id = request["connectionId"].as_str()?;
                let uuid = uuid::Uuid::parse_str(connection_id.strip_prefix("cvconn_")?).ok()?;
                if uuid.get_version_num() != 4 || format!("cvconn_{uuid}") != connection_id || request["expectedRevision"].as_u64()? > 9_007_199_254_740_991
                    || !(request["expectedActivationId"].is_null() || valid_opaque(&request["expectedActivationId"]))
                    || !valid_opaque(&record["mutationId"]) || !secrets_store::is_connection_provider_id(record["providerId"].as_str()?)
                    || !record["legacyDefault"].is_boolean() || !record["committed"].is_boolean() || !record["published"].is_boolean() { return None; }
                if record["committed"] == true {
                    if self.document["connections"].get(connection_id).is_some() || record["committedRevision"].as_u64()? > self.revision()
                        || self.document["connectionTombstones"][connection_id]["requestId"] != *request_id
                        || self.document["connectionTombstones"][connection_id]["providerId"] != record["providerId"]
                        || self.document["connectionTombstones"][connection_id]["legacyDefault"] != record["legacyDefault"] { return None; }
                } else {
                    let row = self.document["connections"].get(connection_id)?;
                    if row["configRevision"] != request["expectedRevision"] || row["activation"].get("activationId").cloned().unwrap_or(Value::Null) != request["expectedActivationId"]
                        || record["providerId"] != row["providerId"] || record["legacyDefault"] != self.is_legacy_default(connection_id)
                        || record["published"] == true || self.validate_unused_deletion_preparation(row).is_err() || row["publicationPending"] == true || !self.implemented_row(row) { return None; }
                }
                Some(())
            };
            if valid().is_none() { return Err(StoreError::InvalidShape); }
        }
        for (id, tombstone) in self.document["connectionTombstones"].as_object().ok_or(StoreError::InvalidShape)? {
            let record = &self.document["deletionRequests"][tombstone["requestId"].as_str().unwrap_or_default()];
            if tombstone.as_object().is_none_or(|fields| fields.len() != 5 || fields.keys().any(|key| !matches!(key.as_str(), "requestId"|"mutationId"|"deletedAt"|"providerId"|"legacyDefault"))) || record["committed"] != true
                || record["request"]["connectionId"] != *id || tombstone["mutationId"] != record["mutationId"] || !tombstone["deletedAt"].is_string() { return Err(StoreError::InvalidShape); }
        }
        for (provider, id) in self.document["retiredLegacyDefaults"].as_object().ok_or(StoreError::InvalidShape)? {
            let tombstone = &self.document["connectionTombstones"][id.as_str().unwrap_or_default()];
            let record = &self.document["deletionRequests"][tombstone["requestId"].as_str().unwrap_or_default()];
            if record["providerId"] != *provider || record["legacyDefault"] != true { return Err(StoreError::InvalidShape); }
        }
        for (request_id, record) in self.document["abortedDeletionRequests"].as_object().ok_or(StoreError::InvalidShape)? {
            let request = &record["request"];
            if uuid::Uuid::parse_str(request_id).is_err() || request["requestId"] != *request_id
                || record.as_object().is_none_or(|fields| fields.len() != 6 || fields.keys().any(|key| !matches!(key.as_str(), "request"|"mutationId"|"providerId"|"legacyDefault"|"committed"|"published")))
                || request.as_object().is_none_or(|fields| fields.len() != 4 || fields.keys().any(|key| !matches!(key.as_str(), "requestId"|"connectionId"|"expectedRevision"|"expectedActivationId")))
                || request["connectionId"].as_str().is_none_or(|value| !value.starts_with("cvconn_")) || request["expectedRevision"].as_u64().is_none()
                || !(request["expectedActivationId"].is_null() || valid_opaque(&request["expectedActivationId"]))
                || !valid_opaque(&record["mutationId"]) || !secrets_store::is_connection_provider_id(record["providerId"].as_str().unwrap_or_default())
                || !record["legacyDefault"].is_boolean() || record["committed"] != false || record["published"] != false { return Err(StoreError::InvalidShape); }
        }
        Ok(())
    }
    pub fn is_deleted(&self, connection_id: &str) -> bool {
        self.document["connectionTombstones"].get(connection_id).is_some()
    }
    pub fn deletion_pending(&self, connection_id: &str) -> bool {
        self.document["deletionRequests"].as_object().is_some_and(|rows| rows.values().any(|row|
            row["request"]["connectionId"] == connection_id && row["committed"] != true))
    }
    pub fn deletion_requests(&self) -> Vec<Value> {
        self.document["deletionRequests"].as_object().map(|rows| rows.values().map(|row| row["request"].clone()).collect()).unwrap_or_default()
    }
    pub fn stage_deletion(&mut self, request: &Value) -> Result<Value, &'static str> {
        let request_id = string(request, "requestId")?;
        let connection_id = string(request, "connectionId")?;
        if let Some(previous) = self.document["deletionRequests"].get(request_id) {
            if previous["request"] != *request { return Err("connection_request_conflict"); }
            return Ok(previous.clone());
        }
        if self.is_deleted(connection_id) { return Err("connection_deleted"); }
        let row = self.row(connection_id)?.clone();
        if !self.implemented_row(&row) { return Err("connection_provider_unsupported"); }
        self.check_base(&row, request)?;
        if row["publicationPending"] == true || self.deletion_pending(connection_id) {
            return Err("connection_delete_pending");
        }
        self.validate_unused_deletion_preparation(&row)?;
        let abandoned = self.document["abortedDeletionRequests"].get(request_id).cloned();
        if abandoned.as_ref().is_some_and(|record| record["request"] != *request) { return Err("connection_request_conflict"); }
        let mutation_id = abandoned.map(|record| record["mutationId"].clone()).unwrap_or_else(|| json!(id("cvmut")));
        let record = json!({"request":request,"mutationId":mutation_id,"providerId":row["providerId"],
            "legacyDefault":self.is_legacy_default(connection_id),"committed":false,"published":false});
        if let Some(rows) = self.document["abortedDeletionRequests"].as_object_mut() { rows.remove(request_id); }
        self.document["deletionRequests"][request_id] = record.clone();
        self.advance();
        Ok(record)
    }
    pub fn commit_deletion(&mut self, request: &Value) -> Result<Value, &'static str> {
        let request_id = string(request, "requestId")?;
        let record = self.document["deletionRequests"].get(request_id).ok_or("connection_request_invalid")?.clone();
        if record["request"] != *request { return Err("connection_request_conflict"); }
        if record["committed"] == true { return Ok(record); }
        let connection_id = string(request, "connectionId")?;
        let row = self.row(connection_id)?.clone();
        self.check_base(&row, request)?;
        self.validate_unused_deletion_preparation(&row)?;
        self.document["connections"][connection_id]["activation"] = Value::Null;
        self.document["connections"][connection_id]["pending"] = Value::Null;
        self.remove_unreferenced_owned_version(&row["activation"]["credentialRef"]);
        self.remove_unreferenced_owned_version(&row["pending"]["credentialRef"]);
        if record["legacyDefault"] == true {
            let provider = string(&record, "providerId")?;
            if self.document["legacyDefaults"][provider] != connection_id { return Err("connection_revision_conflict"); }
            if let Some(rows) = self.document["legacyDefaults"].as_object_mut() { rows.remove(provider); }
            self.document["retiredLegacyDefaults"][provider] = json!(connection_id);
        }
        if let Some(rows) = self.document["connections"].as_object_mut() { rows.remove(connection_id); }
        self.document["connectionTombstones"][connection_id] = json!({"requestId":request_id,"mutationId":record["mutationId"],"providerId":record["providerId"],"legacyDefault":record["legacyDefault"],"deletedAt":now()});
        self.advance();
        let revision = self.revision();
        self.document["deletionRequests"][request_id]["committed"] = json!(true);
        self.document["deletionRequests"][request_id]["committedRevision"] = json!(revision);
        Ok(self.document["deletionRequests"][request_id].clone())
    }
    pub fn mark_deletion_published(&mut self, request: &Value) {
        if let Some(request_id) = request["requestId"].as_str() {
            if self.document["deletionRequests"][request_id]["published"] != true {
                self.document["deletionRequests"][request_id]["published"] = json!(true);
                self.advance_metadata();
            }
        }
    }
    pub fn abort_unfenced_deletion(&mut self, request: &Value) -> Result<(), &'static str> {
        let request_id = string(request, "requestId")?;
        let record = self.document["deletionRequests"].get(request_id).cloned().ok_or("connection_request_invalid")?;
        if record["request"] != *request || record["committed"] != false { return Err("connection_request_conflict"); }
        if let Some(rows) = self.document["deletionRequests"].as_object_mut() { rows.remove(request_id); }
        self.document["abortedDeletionRequests"][request_id] = record;
        self.advance();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture;
    impl SecretCustody for Fixture {
        fn encrypt(&self, value: &str) -> Option<Vec<u8>> { Some(value.as_bytes().to_vec()) }
        fn decrypt(&self, value: &[u8]) -> Option<String> { String::from_utf8(value.to_vec()).ok() }
    }
    #[test]
    fn compatible_cloud_deletion_keeps_the_store_readable() {
        // AU-400: deleting a compatible cloud connection wrote a record the reader refused, so every later load failed.
        let temp = tempfile::tempdir().unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        let peer = store.create(&json!({"requestId":"peer","providerId":"openai","label":"Peer"})).unwrap()["connection"]["connectionId"].as_str().unwrap().to_owned();
        let mut cloud = Vec::new();
        for suffix in ["active", "unused"] {
            let id = store.create(&json!({"requestId":suffix,"providerId":"openai-compatible-cloud","label":suffix})).unwrap()["connection"]["connectionId"].as_str().unwrap().to_owned();
            let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{"runConfig":{"baseUrl":format!("https://{suffix}.example/v1"),"protocol":"chat_completions"}},"secret":{"operation":"set","value":format!("synthetic-{suffix}")}}), &Fixture).unwrap();
            if suffix == "active" { store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap(); store.mark_published(&id); }
            cloud.push(id);
        }
        store.save(temp.path()).unwrap();
        let active = store.connection(&cloud[0]).unwrap();
        let requests = [
            json!({"requestId":"5b0f4a3e-8d2c-4f61-9a7e-1c3d5e7f9a0b","connectionId":cloud[0],"expectedRevision":active["configRevision"],"expectedActivationId":active["activation"]["activationId"]}),
            json!({"requestId":"6c1a5b4f-9e3d-4a72-8b8f-2d4e6f8a0b1c","connectionId":cloud[1],"expectedRevision":0,"expectedActivationId":null}),
        ];
        for request in &requests { store.stage_deletion(request).unwrap(); }
        store.save(temp.path()).unwrap();
        let mut store = ConnectionStore::load(temp.path()).expect("a staged cloud deletion must not poison the store");
        store.commit_deletion(&requests[0]).unwrap();
        store.abort_unfenced_deletion(&requests[1]).unwrap();
        store.save(temp.path()).unwrap();
        let store = ConnectionStore::load(temp.path()).expect("committed and aborted cloud deletions stay readable");
        assert_eq!(store.connection(&cloud[0]).unwrap_err(), "connection_deleted");
        assert!(store.connection(&cloud[1]).is_ok());
        assert!(store.connection(&peer).is_ok());
    }
    #[test]
    fn deletion_is_durable_idempotent_and_gc_is_only_owned_a() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        let mut ids = Vec::new();
        for label in ["A", "B"] {
            let row = store.create(&json!({"requestId":label,"providerId":"openai","label":label})).unwrap()["connection"].clone();
            let id = row["connectionId"].as_str().unwrap().to_owned();
            let prepared = store.prepare(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":format!("synthetic-{label}")}}), &Fixture).unwrap();
            store.activate(&json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"mutationId":prepared["mutationId"]})).unwrap();
            store.mark_published(&id); ids.push(id);
        }
        let a = store.connection(&ids[0]).unwrap();
        let b = store.connection(&ids[1]).unwrap();
        store.document["legacyDefaults"]["openai"] = json!(ids[0]);
        store.document["credentialVersions"]["future"] = json!({"futureCiphertext":"retain"});
        let request = json!({"requestId":"d183975b-606e-4582-9419-af54a96b1c55","connectionId":ids[0],"expectedRevision":1,"expectedActivationId":a["activation"]["activationId"]});
        let staged = store.stage_deletion(&request).unwrap();
        assert!(store.prepare(&json!({"connectionId":ids[0],"expectedRevision":1,"expectedActivationId":a["activation"]["activationId"],"patch":{},"secret":{"operation":"preserve"}}),&Fixture).is_err());
        store.save(temp.path()).unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        assert_eq!(store.stage_deletion(&request).unwrap()["mutationId"], staged["mutationId"]);
        let old_activation = store.document["activationReceipts"].as_object().unwrap().values().find(|receipt| receipt["request"]["connectionId"] == ids[0]).unwrap()["request"].clone();
        store.commit_deletion(&request).unwrap(); store.save(temp.path()).unwrap();
        let mut store = ConnectionStore::load(temp.path()).unwrap();
        assert_eq!(store.connection(&ids[0]).unwrap_err(), "connection_deleted");
        assert_eq!(store.connection(&ids[1]).unwrap(), b);
        assert!(store.document["credentialVersions"].get(a["credentialRef"]["version"].as_str().unwrap()).is_none());
        assert!(store.document["credentialVersions"].get(b["credentialRef"]["version"].as_str().unwrap()).is_some());
        assert!(store.document["credentialVersions"].get("future").is_some());
        assert!(store.legacy_entries().unwrap().is_empty());
        assert!(store.stage_deletion(&request).unwrap()["committed"] == true);
        assert_eq!(store.create(&json!({"requestId":"A","providerId":"openai","label":"A"})).unwrap_err(), "connection_deleted");
        assert_eq!(store.activate(&old_activation).unwrap_err(), "connection_deleted");
        let mut corrupt = store.document.clone();
        corrupt["deletionRequests"][request["requestId"].as_str().unwrap()]["request"]["providerId"] = json!("openai");
        assert!(ConnectionStore::from_document(corrupt).is_err());
        assert!(store.replace_legacy_entries(&[StoredSecret::new("openai".into(), b"old".to_vec(), None)]).is_err());
    }
}
