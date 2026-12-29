use super::secrets_store::{self, SecretCustody, StoreError, StoredSecret};
use base64::Engine as _;
use serde_json::{json, Value};
use std::path::Path;

fn id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4())
}
// Before the first real mutation there is no migrated owner document on disk.
// Stable migration identities let a read-only list name the same row that the
// subsequent mutation will load. Later rotations retain the saved UUIDs.
fn migration_id(prefix: &str, namespace: &str, provider: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{namespace}\0{provider}\0{prefix}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!("{prefix}_{}", uuid::Uuid::from_bytes(bytes))
}
fn now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}
pub fn is_v2_store(path: &Path) -> bool {
    std::fs::read_to_string(secrets_store::store_path(path))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .is_some_and(|v| v["version"] == 2 || v["connectionStoreVersion"] == 2)
}
fn string<'a>(value: &'a Value, name: &str) -> Result<&'a str, &'static str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or("connection_request_invalid")
}

/// Syntax boundary only. The outbound remote_api owner separately checks DNS.
pub fn normalized_compatible_cloud_run_config(value: &Value) -> Option<Value> {
    let fields = value.as_object()?;
    if fields.len() != 2 || fields.get("protocol")? != "chat_completions" { return None; }
    let raw = fields.get("baseUrl")?.as_str()?;
    if raw.is_empty() || raw.encode_utf16().count() > 2048 || raw.trim() != raw
        || !raw.get(..8).is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
        || raw.get(8..).is_some_and(|rest| rest.split('/').next().is_some_and(|authority| authority.contains('@')))
        || raw.chars().any(|c| c <= ' ' || c == '\u{7f}' || matches!(c, '\\' | '?' | '#'))
        || raw.as_bytes().windows(3).any(|part| part[0] == b'%' && std::str::from_utf8(&part[1..]).ok()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok()).is_some_and(|byte| byte <= 31 || byte == 127))
    { return None; }
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() { return None; }
    let url::Host::Domain(host) = url.host()? else { return None; };
    if !host.contains('.') || host.ends_with('.') || host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || host.split('.').any(|label| label.is_empty() || label.len() > 63 || label.starts_with('-') || label.ends_with('-')
            || !label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
        || matches!(host.rsplit('.').next()?, "localhost" | "local" | "internal" | "lan" | "home")
    { return None; }
    Some(json!({"baseUrl":url.as_str().trim_end_matches('/'),"protocol":"chat_completions"}))
}

fn prepared_effect(row: &Value, pending: &Value) -> &'static str {
    let mut before = row["config"].clone();
    let mut after = pending["config"].clone();
    let known = before.as_object().is_some_and(|fields| fields.keys().all(|key| {
        matches!(key.as_str(), "enabledForNewRuns" | "policyId" | "policyRevision" | "runConfig")
    }));
    if let Some(fields) = before.as_object_mut() { fields.remove("enabledForNewRuns"); }
    if let Some(fields) = after.as_object_mut() { fields.remove("enabledForNewRuns"); }
    if known && row["activation"].is_object()
        && pending["secretOperation"] == "preserve"
        && pending["credentialRef"] == row["activation"]["credentialRef"]
        && before == after
        && row["activation"]["policyId"] == pending["config"]["policyId"]
        && row["activation"]["policyRevision"] == pending["config"]["policyRevision"]
    { "preserve_active" } else { "revoke_active" }
}

/// Owns the complete encrypted document, including unknown inert extensions.
/// Plaintext only exists while encrypting a preparation or making a private
/// shell-to-child frame; public projections are built field by field.
pub struct ConnectionStore {
    /// The whole v2 envelope; the shell's connection authorities edit it under the store's write lock.
    pub document: Value,
}

impl ConnectionStore {
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        let value = match std::fs::read_to_string(secrets_store::store_path(path)) {
            Ok(raw) => serde_json::from_str(&raw).map_err(|_| StoreError::InvalidJson)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({"version":1,"secrets":{}}),
            Err(_) => return Err(StoreError::ReadFailed),
        };
        let profile = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let namespace = secrets_store::store_path(&profile).to_string_lossy().into_owned();
        Self::from_document_with_namespace(value, &namespace)
    }

    pub fn from_document(document: Value) -> Result<Self, StoreError> {
        Self::from_document_with_namespace(document, "")
    }

    fn from_document_with_namespace(mut document: Value, namespace: &str) -> Result<Self, StoreError> {
        if document.get("version") == Some(&json!(1)) && document.get("connectionStoreVersion").is_none() {
            // Validate the recognized ciphertext records with the old parser;
            // unrelated rows and top-level extensions remain byte-value intact.
            let entries = secrets_store::parse_store(&document.to_string())?;
            let obj = document.as_object_mut().ok_or(StoreError::InvalidShape)?;
            obj.insert("connectionStoreVersion".into(), json!(2));
            obj.insert("storeEpoch".into(), json!(migration_id("cvepoch", namespace, "")));
            obj.insert("storeRevision".into(), json!(0));
            obj.insert("metadataRevision".into(), json!(0));
            for field in [
                "connections",
                "credentialVersions",
                "legacyDefaults",
                "createRequests",
                "activationReceipts",
                "deletionRequests", "connectionTombstones", "retiredLegacyDefaults", "abortedDeletionRequests",
            ] {
                obj.insert(field.into(), json!({}));
            }
            let mut store = Self { document };
            store
                .replace_legacy_entries(&entries)
                .map_err(|_| StoreError::InvalidShape)?;
            for entry in &entries {
                let provider = &entry.provider_id;
                let old_id = store.document["legacyDefaults"][provider].as_str().ok_or(StoreError::InvalidShape)?.to_owned();
                let mut row = store.document["connections"].as_object_mut().and_then(|rows| rows.remove(&old_id)).ok_or(StoreError::InvalidShape)?;
                let old_version = row["activation"]["credentialRef"]["version"].as_str().ok_or(StoreError::InvalidShape)?.to_owned();
                let mut credential = store.document["credentialVersions"].as_object_mut().and_then(|rows| rows.remove(&old_version)).ok_or(StoreError::InvalidShape)?;
                let connection = migration_id("cvconn", namespace, provider);
                let credential_namespace = format!("{namespace}\0{}", base64::engine::general_purpose::STANDARD.encode(entry.ciphertext()));
                let version = migration_id("cvver", &credential_namespace, provider);
                let credential_id = migration_id("cvcred", namespace, provider);
                row["connectionId"] = json!(connection);
                row["activation"]["connectionId"] = json!(connection);
                row["activation"]["activationId"] = json!(migration_id("cvact", &credential_namespace, provider));
                row["activation"]["credentialRef"] = json!({"credentialId":credential_id,"version":version});
                let stamp = entry.created_at.as_deref().unwrap_or("1970-01-01T00:00:00Z");
                row["createdAt"] = json!(stamp); row["updatedAt"] = json!(stamp);
                credential["connectionId"] = json!(connection); credential["credentialId"] = json!(credential_id);
                store.document["connections"][&connection] = row;
                store.document["credentialVersions"][&version] = credential;
                store.document["legacyDefaults"][provider] = json!(connection);
                store.document["createRequests"][format!("legacy-default:{provider}")]["connectionId"] = json!(connection);
            }
            // Defaults are mirrored on every save so BASE 1.0.1 can still read
            // this encrypted envelope after a downgrade.
            return Ok(store);
        }
        if document.get("version") != Some(&json!(2))
            && !(document.get("version") == Some(&json!(1)) && document.get("connectionStoreVersion") == Some(&json!(2))) {
            return Err(StoreError::InvalidVersion);
        }
        document["version"] = json!(1);
        document["connectionStoreVersion"] = json!(2);
        if document.get("secrets").is_none() { document["secrets"] = json!({}); }
        if !document["secrets"].is_object() { return Err(StoreError::InvalidShape); }
        if document.get("activationReceipts").is_none() {
            document["activationReceipts"] = json!({});
        }
        for field in ["deletionRequests", "connectionTombstones", "retiredLegacyDefaults", "abortedDeletionRequests"] {
            if document.get(field).is_none() { document[field] = json!({}); }
            if !document[field].is_object() { return Err(StoreError::InvalidShape); }
        }
        // Existing v2 stores predate descriptive publication. Start from the
        // execution sequence; subsequent metadata-only ACKs advance separately.
        if document.get("metadataRevision").is_none() {
            document["metadataRevision"] = document["storeRevision"].clone();
        }
        if document
            .get("storeEpoch")
            .and_then(Value::as_str)
            .filter(|s| s.starts_with("cvepoch_"))
            .is_none()
            || document
                .get("storeRevision")
                .and_then(Value::as_u64)
                .is_none()
            || document.get("metadataRevision").and_then(Value::as_u64)
                .is_none_or(|revision| revision < document["storeRevision"].as_u64().unwrap_or(u64::MAX))
            || [
                "connections",
                "credentialVersions",
                "legacyDefaults",
                "createRequests",
                "activationReceipts",
            ]
            .iter()
            .any(|k| !document[*k].is_object())
        {
            return Err(StoreError::InvalidShape);
        }
        let store = Self { document };
        for (key, row) in store.document["connections"]
            .as_object()
            .ok_or(StoreError::InvalidShape)?
        {
            if row["connectionId"].as_str() != Some(key)
                || !key.starts_with("cvconn_")
                || row["configRevision"].as_u64().is_none()
                || row["providerId"].as_str().is_none()
                || !row["config"].is_object()
                || !row["label"].is_string()
            {
                return Err(StoreError::InvalidShape);
            }
            if !row["activation"].is_null()
                && !(row["providerId"] == "openai-compatible-cloud" && !store.implemented_row(row)) {
                store
                    .validate_reference(key, &row["activation"]["credentialRef"])
                    .map_err(|_| StoreError::InvalidShape)?;
            }
        }
        store.validate_deletion_records()?;
        Ok(store)
    }

    pub fn save(&mut self, path: &Path) -> Result<(), secrets_store::WriteError> {
        self.normalize_for_save()?;
        secrets_store::write_document(path, &self.document).map(|_| ())
    }

    /// The launch/restart republication path: writes ONLY when the document
    /// it would save differs from the one already on disk. An unchanged store
    /// is not rewritten (no ACL pass, no atomic replace) on every launch, and
    /// a profile that never had a store does not get one created for it.
    /// Answers whether a write happened.
    pub fn save_if_changed(&mut self, path: &Path) -> Result<bool, secrets_store::WriteError> {
        self.normalize_for_save()?;
        let on_disk = match std::fs::read_to_string(secrets_store::store_path(path)) {
            Ok(raw) => serde_json::from_str::<Value>(&raw).ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if self.is_pristine()? { return Ok(false); }
                None
            }
            Err(_) => None,
        };
        if on_disk.as_ref() == Some(&self.document) {
            return Ok(false);
        }
        secrets_store::write_document(path, &self.document).map(|_| true)
    }

    /// Whether this document is exactly what a missing store loads as.
    fn is_pristine(&self) -> Result<bool, secrets_store::WriteError> {
        let mut empty = Self::from_document(json!({"version":1,"secrets":{}}))
            .map_err(|_| secrets_store::WriteError::WriteFailed)?;
        empty.normalize_for_save()?;
        empty.document["storeEpoch"] = self.document["storeEpoch"].clone();
        Ok(empty.document == self.document)
    }

    /// Whether any encrypted material (a credential version, a mirrored
    /// legacy secret, a pending preparation) exists anywhere in the document.
    pub fn has_encrypted_material(&self) -> bool {
        fn walk(value: &Value) -> bool {
            match value {
                Value::Object(map) => map.iter().any(|(key, child)| key == "encryptedBase64" || walk(child)),
                Value::Array(items) => items.iter().any(walk),
                _ => false,
            }
        }
        walk(&self.document)
    }

    fn normalize_for_save(&mut self) -> Result<(), secrets_store::WriteError> {
        self.prune_activation_receipts();
        let entries = self.legacy_entries().map_err(|_| secrets_store::WriteError::WriteFailed)?;
        let secrets = self.document["secrets"].as_object_mut().ok_or(secrets_store::WriteError::WriteFailed)?;
        for (provider, _) in secrets_store::PROVIDER_ENV_VARS { secrets.remove(*provider); }
        for entry in entries {
            let mut record = json!({"encryptedBase64":base64::engine::general_purpose::STANDARD.encode(entry.ciphertext())});
            if let Some(created_at) = entry.created_at { record["createdAt"] = json!(created_at); }
            secrets.insert(entry.provider_id, record);
        }
        Ok(())
    }
    fn prune_activation_receipts(&mut self) {
        let mut keep = std::collections::BTreeSet::new();
        if let (Some(connections), Some(receipts)) = (self.document["connections"].as_object(), self.document["activationReceipts"].as_object()) {
            for (connection_id, row) in connections {
                let current = row["lastMutation"]["request"]["mutationId"].as_str();
                if let Some(current) = current { keep.insert(current.to_owned()); }
                // Keep the immediately preceding ACK for a delayed exact retry,
                // without retaining every historical activation forever.
                if let Some((mutation, _)) = receipts.iter().filter(|(mutation, receipt)| {
                    Some(mutation.as_str()) != current && receipt["request"]["connectionId"] == *connection_id
                }).max_by_key(|(_, receipt)| receipt["request"]["expectedRevision"].as_u64()) {
                    keep.insert(mutation.clone());
                }
            }
        }
        if let Some(receipts) = self.document["activationReceipts"].as_object_mut() {
            receipts.retain(|mutation, receipt| {
                // Unknown inert extension records still belong to their owner.
                let owned = mutation.starts_with("cvmut_") && receipt["request"]["mutationId"] == *mutation
                    && receipt["request"]["connectionId"].as_str().is_some_and(|id| id.starts_with("cvconn_"))
                    && receipt["request"]["expectedRevision"].is_u64();
                !owned || keep.contains(mutation)
            });
        }
    }
    pub fn epoch(&self) -> &str {
        self.document["storeEpoch"].as_str().unwrap_or_default()
    }
    pub fn revision(&self) -> u64 {
        self.document["storeRevision"].as_u64().unwrap_or(0)
    }
    fn advance(&mut self) {
        self.document["storeRevision"] = json!(self.revision() + 1);
        self.advance_metadata();
    }
    pub fn metadata_revision(&self) -> u64 {
        self.document["metadataRevision"].as_u64().unwrap_or(0)
    }
    fn advance_metadata(&mut self) {
        self.document["metadataRevision"] = json!(self.metadata_revision() + 1);
    }
    fn row(&self, id: &str) -> Result<&Value, &'static str> {
        if self.is_deleted(id) { return Err("connection_deleted"); }
        self.document["connections"]
            .get(id)
            .ok_or("connection_not_found")
    }
    fn implemented_row(&self, row: &Value) -> bool {
        let cloud = row["providerId"] == "openai-compatible-cloud";
        let reference = &row["activation"]["credentialRef"];
        let cloud_reference_valid = !cloud || row["activation"].is_null() || reference.is_null()
            || (self.validate_reference(row["connectionId"].as_str().unwrap_or_default(), reference).is_ok()
                && reference["version"].as_str().and_then(|version| self.document["credentialVersions"][version]["encryptedBase64"].as_str())
                    .is_some_and(|encoded| base64::engine::general_purpose::STANDARD.decode(encoded).is_ok()));
        secrets_store::is_connection_provider_id(row["providerId"].as_str().unwrap_or_default())
            && row["config"]["policyId"] == "codevalanche-api-key"
            && row["config"]["policyRevision"] == 1
            && row["config"]["enabledForNewRuns"].is_boolean()
            && (if cloud {
                normalized_compatible_cloud_run_config(&row["config"]["runConfig"]).is_some()
                    || (row["activation"].is_null() && row["config"]["runConfig"] == json!({}))
            } else { row["config"]["runConfig"] == json!({}) })
            && (!cloud || cloud_reference_valid)
            && (row["activation"].is_null()
                || (row["activation"]["policyId"] == "codevalanche-api-key"
                    && row["activation"]["policyRevision"] == 1
                    && row["activation"]["enabledForNewRuns"]
                        == row["config"]["enabledForNewRuns"]
                    && row["activation"]["configRevision"] == row["configRevision"]
                    && row["activation"]["connectionId"] == row["connectionId"]
                    && row["activation"]["storeEpoch"] == self.epoch()))
    }
    pub fn supports_configuration(&self, id: &str) -> bool {
        self.row(id).is_ok_and(|row| self.implemented_row(row))
    }
    fn check_base(&self, row: &Value, request: &Value) -> Result<(), &'static str> {
        if request["expectedRevision"].as_u64() != row["configRevision"].as_u64()
            || request["expectedActivationId"]
                != row["activation"]
                    .get("activationId")
                    .cloned()
                    .unwrap_or(Value::Null)
        {
            return Err("connection_revision_conflict");
        }
        Ok(())
    }
    pub fn connection(&self, id: &str) -> Result<Value, &'static str> {
        let row = self.row(id)?;
        if !secrets_store::is_connection_provider_id(row["providerId"].as_str().unwrap_or_default()) {
            return Err("connection_provider_unsupported");
        }
        if !self.implemented_row(row) {
            return Ok(
                json!({"connectionId":row["connectionId"],"providerId":row["providerId"],"label":row["label"],"configRevision":row["configRevision"],
                "credentialRef":null,"activation":null,"configurationState":"unsupported_version",
                "mutationState":if self.deletion_pending(id) || !row["pending"].is_null(){"prepared"}else if row["publicationPending"]==true{"mutation_pending"}else{"idle"},"createdAt":row["createdAt"],"updatedAt":row["updatedAt"]}),
            );
        }
        let mut dto = json!({"connectionId":row["connectionId"],"providerId":row["providerId"],"label":row["label"],
            "configRevision":row["configRevision"],"credentialRef":row["activation"].get("credentialRef").cloned().unwrap_or(Value::Null),
            "activation":row["activation"],"mutationState":if self.deletion_pending(id) || !row["pending"].is_null(){"prepared"} else if row["publicationPending"]==true {"mutation_pending"} else {"idle"},
            "pendingMutationId":row["pending"].get("mutationId").cloned().unwrap_or(Value::Null),
            "createdAt":row["createdAt"],"updatedAt":row["updatedAt"]});
        if let Some(hint) = self.key_hint(&row["activation"]["credentialRef"]) { dto["keyHint"] = hint; }
        if row["providerId"] == "openai-compatible-cloud" {
            if let Some(config) = normalized_compatible_cloud_run_config(&row["config"]["runConfig"]) { dto["runConfig"] = config; }
        }
        Ok(dto)
    }
    /// The active key's last four characters and when it was saved; none for a key saved before they were kept.
    fn key_hint(&self, reference: &Value) -> Option<Value> {
        let record = self.document["credentialVersions"].get(reference["version"].as_str()?)?;
        let last_four = record["lastFour"].as_str().filter(|value| is_key_last_four(value))?;
        Some(json!({"lastFour":last_four,"savedAt":record["createdAt"].as_str()?}))
    }
    pub fn list(&self) -> Value {
        let rows = self.document["connections"]
            .as_object()
            .map(|rows| {
                rows.keys()
                    .filter_map(|id| self.connection(id).ok())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        json!({"ok":true,"connections":rows})
    }
    /// Complete configured metadata, including drafts and inert known-provider
    /// configurations. Never derives rows from active credential bindings.
    pub fn inventory(&self) -> Value {
        json!({"storeEpoch":self.epoch(),"storeRevision":self.revision(),
            "metadataRevision":self.metadata_revision(),"connections":self.list()["connections"]})
    }
    pub fn create(&mut self, request: &Value) -> Result<Value, &'static str> {
        let request_id = string(request, "requestId")?;
        let provider = string(request, "providerId")?;
        let label = request
            .get("label")
            .and_then(Value::as_str)
            .ok_or("connection_request_invalid")?;
        if !secrets_store::is_connection_provider_id(provider)
            || label.trim() != label
            || label.encode_utf16().count() > 256
            || request_id.len() > 256
        {
            return Err("connection_request_invalid");
        }
        if let Some(previous) = self.document["createRequests"].get(request_id) {
            if previous["intent"] != *request {
                return Err("connection_request_conflict");
            }
            return Ok(
                crate::inventory_display::connection_write(self.connection(previous["connectionId"].as_str().ok_or("connection_store_invalid")?)?),
            );
        }
        let connection_id = id("cvconn");
        let stamp = now();
        self.document["connections"][&connection_id] = json!({"connectionId":connection_id,"providerId":provider,"label":label,"configRevision":0,
            "config":{"enabledForNewRuns":true,"policyId":"codevalanche-api-key","policyRevision":1,"runConfig":{}},
            "activation":null,"pending":null,"publicationPending":false,"createdAt":stamp,"updatedAt":stamp});
        self.document["createRequests"][request_id] =
            json!({"intent":request,"connectionId":connection_id});
        self.advance();
        Ok(crate::inventory_display::connection_write(self.connection(&connection_id)?))
    }
    fn validate_reference(
        &self,
        connection_id: &str,
        reference: &Value,
    ) -> Result<(), &'static str> {
        if reference.is_null() {
            return Ok(());
        }
        let version = string(reference, "version").map_err(|_| "connection_credential_mismatch")?;
        let credential =
            string(reference, "credentialId").map_err(|_| "connection_credential_mismatch")?;
        let record = self.document["credentialVersions"]
            .get(version)
            .ok_or("connection_credential_mismatch")?;
        if record["connectionId"] != connection_id || record["credentialId"] != credential {
            return Err("connection_credential_mismatch");
        }
        Ok(())
    }
    pub fn prepare(
        &mut self,
        request: &Value,
        custody: &dyn SecretCustody,
    ) -> Result<Value, &'static str> {
        let connection_id = string(request, "connectionId")?;
        if self.deletion_pending(connection_id) { return Err("connection_delete_pending"); }
        let row = self.row(connection_id)?.clone();
        if !self.implemented_row(&row) {
            return Err("connection_provider_unsupported");
        }
        self.check_base(&row, request)?;
        if !row["pending"].is_null() {
            return Err("connection_mutation_prepared");
        }
        let patch = request
            .get("patch")
            .and_then(Value::as_object)
            .ok_or("connection_request_invalid")?;
        if patch
            .keys()
            .any(|key| key != "label" && key != "enabledForNewRuns" && key != "runConfig")
        {
            return Err("connection_request_invalid");
        }
        let label = match patch.get("label") {
            None => row["label"].clone(),
            Some(Value::String(v)) if v.trim() == v && v.encode_utf16().count() <= 256 => json!(v),
            _ => return Err("connection_request_invalid"),
        };
        let mut config = row["config"].clone();
        if let Some(run_config) = patch.get("runConfig") {
            if row["providerId"] != "openai-compatible-cloud" { return Err("connection_request_invalid"); }
            config["runConfig"] = normalized_compatible_cloud_run_config(run_config).ok_or("connection_request_invalid")?;
        }
        if row["providerId"] == "openai-compatible-cloud" && normalized_compatible_cloud_run_config(&config["runConfig"]).is_none() {
            return Err("connection_request_invalid");
        }
        if let Some(enabled) = patch.get("enabledForNewRuns") {
            if !enabled.is_boolean() {
                return Err("connection_request_invalid");
            }
            config["enabledForNewRuns"] = enabled.clone();
        }
        let secret = request
            .get("secret")
            .and_then(Value::as_object)
            .ok_or("connection_request_invalid")?;
        let reference = match secret.get("operation").and_then(Value::as_str) {
            Some("preserve") if secret.len() == 1 => row["activation"]
                .get("credentialRef")
                .cloned()
                .unwrap_or(Value::Null),
            Some("clear") if secret.len() == 1 => Value::Null,
            Some("set") if secret.len() == 2 => {
                let value = secret
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or("connection_request_invalid")?;
                secrets_store::validate_connection_set(row["providerId"].as_str().unwrap_or_default(), value)?;
                if value.trim() != value
                    || value
                        .chars()
                        .all(|c| matches!(c, '*' | '•' | '●' | '…' | '.'))
                {
                    return Err("connection_request_invalid");
                }
                let encrypted = custody.encrypt(value).ok_or("encryption_failed")?;
                let credential_id = id("cvcred");
                let version = id("cvver");
                let mut record = json!({"connectionId":connection_id,"credentialId":credential_id,"encryptedBase64":base64::engine::general_purpose::STANDARD.encode(encrypted),"createdAt":now()});
                // Your AIs round 2 (owner, 9 Nov 2026): the key's last four characters, taken ONCE here from the
                // value just typed, so the page can say "…4f2a" without ever reading the secret back.
                if let Some(last_four) = key_last_four(value) { record["lastFour"] = json!(last_four); }
                self.document["credentialVersions"][&version] = record;
                json!({"credentialId":credential_id,"version":version})
            }
            _ => return Err("connection_request_invalid"),
        };
        self.validate_reference(connection_id, &reference)?;
        if saved_key_would_change_address(&row, &config, &reference) {
            return Err("connection_request_invalid");
        }
        let base = row["configRevision"]
            .as_u64()
            .ok_or("connection_store_invalid")?;
        let mutation_id = id("cvmut");
        let mut pending = json!({"mutationId":mutation_id,"baseRevision":base,"expectedActivationId":request["expectedActivationId"],"preparedRevision":base+1,"label":label,"config":config,"credentialRef":reference,"secretOperation":secret.get("operation")});
        pending["mutationEffect"] = json!(prepared_effect(&row, &pending));
        self.document["connections"][connection_id]["pending"] = pending;
        self.advance();
        Ok(
            crate::inventory_display::ConnectionPrepareDisplay {
                ok: true,
                connection_id: connection_id.to_owned(),
                mutation_id,
                base_revision: base,
                prepared_revision: base + 1,
            }.into_json(),
        )
    }
    pub fn activate(&mut self, request: &Value) -> Result<Value, &'static str> {
        let connection_id = string(request, "connectionId")?;
        if self.is_deleted(connection_id) { return Err("connection_deleted"); }
        if self.deletion_pending(connection_id) { return Err("connection_delete_pending"); }
        let mutation_id = string(request, "mutationId")?;
        if let Some(receipt) = self.document["activationReceipts"].get(mutation_id) {
            if receipt["request"] != *request {
                return Err("connection_mutation_mismatch");
            }
            return Ok(receipt["answer"].clone());
        }
        let row = self.row(connection_id)?.clone();
        if !self.implemented_row(&row) {
            return Err("connection_provider_unsupported");
        }
        if row["lastMutation"]["request"] == *request {
            return Ok(json!({"ok":true,"connection":self.connection(connection_id)?}));
        }
        self.check_base(&row, request)?;
        let pending = row["pending"].clone();
        if pending.is_null()
            || pending["mutationId"] != request["mutationId"]
            || pending["expectedActivationId"] != request["expectedActivationId"]
            || pending["baseRevision"] != request["expectedRevision"]
        {
            return Err("connection_mutation_mismatch");
        }
        if row["providerId"] == "openai-compatible-cloud" && normalized_compatible_cloud_run_config(&pending["config"]["runConfig"]).is_none() {
            return Err("connection_request_invalid");
        }
        self.validate_reference(connection_id, &pending["credentialRef"])?;
        // A preparation saved by an earlier version can still carry the old key to a new address.
        if saved_key_would_change_address(&row, &pending["config"], &pending["credentialRef"]) {
            return Err("connection_request_invalid");
        }
        let mutation_effect = self.mutation_effect(request);
        let activation = json!({"activationId":id("cvact"),"connectionId":connection_id,"configRevision":pending["preparedRevision"],"credentialRef":pending["credentialRef"],"storeEpoch":self.epoch(),"policyId":"codevalanche-api-key","policyRevision":1,"enabledForNewRuns":pending["config"]["enabledForNewRuns"]});
        let target = &mut self.document["connections"][connection_id];
        target["label"] = pending["label"].clone();
        target["config"] = pending["config"].clone();
        target["configRevision"] = pending["preparedRevision"].clone();
        target["activation"] = activation;
        target["lastMutation"] = json!({"request":request,"mutationEffect":mutation_effect});
        target["pending"] = Value::Null;
        target["publicationPending"] = json!(true);
        target["updatedAt"] = json!(now());
        self.adopt_as_legacy_default(connection_id);
        self.advance();
        let answer = json!({"ok":true,"connection":self.connection(connection_id)?});
        self.document["activationReceipts"][mutation_id] =
            json!({"request":request,"answer":answer,"mutationEffect":mutation_effect});
        self.remove_unreferenced_owned_version(&row["activation"]["credentialRef"]);
        Ok(answer)
    }
    pub fn discard(&mut self, request: &Value) -> Result<Value, &'static str> {
        let connection_id = string(request, "connectionId")?;
        if self.deletion_pending(connection_id) { return Err("connection_delete_pending"); }
        let row = self.row(connection_id)?.clone();
        if !self.implemented_row(&row) {
            return Err("connection_provider_unsupported");
        }
        if row["pending"].is_null() {
            if row["discardedMutationId"] == request["mutationId"] {
                return Ok(crate::inventory_display::connection_write(self.connection(connection_id)?));
            }
            return Err("connection_mutation_mismatch");
        }
        if row["pending"]["mutationId"] != request["mutationId"] {
            return Err("connection_mutation_mismatch");
        }
        self.document["connections"][connection_id]["pending"] = Value::Null;
        self.document["connections"][connection_id]["discardedMutationEffect"] =
            json!(if row["pending"]["mutationEffect"] == prepared_effect(&row, &row["pending"]) {
                prepared_effect(&row, &row["pending"])
            } else { "revoke_active" });
        self.document["connections"][connection_id]["discardedMutationId"] =
            request["mutationId"].clone();
        self.document["connections"][connection_id]["publicationPending"] = json!(true);
        self.remove_unreferenced_owned_version(&row["pending"]["credentialRef"]);
        self.advance();
        Ok(crate::inventory_display::connection_write(self.connection(connection_id)?))
    }
    pub fn mark_published(&mut self, connection_id: &str) {
        if self.document["connections"].get(connection_id).is_some_and(|row| row["publicationPending"] == true) {
            self.document["connections"][connection_id]["publicationPending"] = json!(false);
            self.advance_metadata();
        }
    }
    pub fn mutation_effect(&self, request: &Value) -> &'static str {
        let Some(row) = request["connectionId"].as_str().and_then(|id| self.document["connections"].get(id)) else {
            return "revoke_active";
        };
        if row["lastMutation"]["request"] == *request {
            let receipt = &self.document["activationReceipts"][request["mutationId"].as_str().unwrap_or_default()];
            return if row["lastMutation"]["mutationEffect"] == "preserve_active"
                && receipt["mutationEffect"] == "preserve_active"
                && receipt["answer"]["connection"]["activation"] == row["activation"]
            { "preserve_active" } else { "revoke_active" };
        }
        let pending = &row["pending"];
        if pending["mutationId"] == request["mutationId"]
            && pending["baseRevision"] == request["expectedRevision"]
            && pending["expectedActivationId"] == request["expectedActivationId"]
            && pending["mutationEffect"] == "preserve_active"
            && prepared_effect(row, pending) == "preserve_active"
        { "preserve_active" } else { "revoke_active" }
    }
    fn remove_unreferenced_owned_version(&mut self, reference: &Value) {
        let Some(version) = reference["version"].as_str() else {
            return;
        };
        let Some(record) = self.document["credentialVersions"].get(version) else {
            return;
        };
        let Some(fields) = record.as_object() else {
            return;
        };
        if fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "connectionId" | "credentialId" | "encryptedBase64" | "createdAt" | "lastFour"
            )
        }) || record["credentialId"] != reference["credentialId"]
            || !record["encryptedBase64"].is_string()
            || !record["connectionId"]
                .as_str()
                .is_some_and(|id| self.document["connections"].get(id).is_some())
        {
            return;
        }
        let referenced = self.document["connections"]
            .as_object()
            .is_some_and(|rows| {
                rows.values().any(|row| {
                    row["activation"]["credentialRef"]["version"].as_str() == Some(version)
                        || row["pending"]["credentialRef"]["version"].as_str() == Some(version)
                })
            });
        if !referenced {
            if let Some(records) = self.document["credentialVersions"].as_object_mut() {
                records.remove(version);
            }
        }
    }
    pub fn is_retry(&self, request: &Value) -> bool {
        request["mutationId"]
            .as_str()
            .and_then(|id| self.document["activationReceipts"].get(id))
            .is_some_and(|row| row["request"] == *request)
    }
    pub fn is_current_mutation(&self, request: &Value) -> bool {
        request["connectionId"]
            .as_str()
            .and_then(|id| self.document["connections"].get(id))
            .is_some_and(|row| row["lastMutation"]["request"] == *request)
    }
    pub fn old_receipt(&self, request: &Value) -> Option<Value> {
        if !self.is_retry(request) || self.is_current_mutation(request) {
            return None;
        }
        self.document["activationReceipts"]
            .get(request["mutationId"].as_str()?)
            .map(|r| r["answer"].clone())
    }
    pub fn is_legacy_default(&self, id: &str) -> bool {
        self.document["legacyDefaults"]
            .as_object()
            .is_some_and(|rows| rows.iter().any(|(provider, value)| secrets_store::is_provider_id(provider) && value.as_str() == Some(id)))
    }
    pub fn legacy_retry_request(
        &mut self,
        connection_id: &str,
        value: Option<&str>,
        custody: &dyn SecretCustody,
    ) -> Result<Option<Value>, &'static str> {
        let row = self.row(connection_id)?.clone();
        if !self.implemented_row(&row) { return Err("connection_provider_unsupported"); }
        let pending = &row["pending"];
        let reference = if !pending.is_null() { &pending["credentialRef"] }
            else if row["publicationPending"] == true { &row["activation"]["credentialRef"] }
            else { return Ok(None); };
        let stored = if reference.is_null() { Some(None) } else {
            self.validate_reference(connection_id, reference)?;
            let version = reference["version"].as_str().ok_or("connection_credential_mismatch")?;
            let bytes = base64::engine::general_purpose::STANDARD.decode(
                self.document["credentialVersions"][version]["encryptedBase64"].as_str().ok_or("connection_store_invalid")?
            ).map_err(|_| "connection_store_invalid")?;
            custody.decrypt(&bytes).map(Some)
        };
        let same = stored.as_ref().is_some_and(|stored| stored.as_deref() == value)
            && (pending.is_null() || (pending["label"] == row["label"] && pending["config"] == row["config"]));
        if !same {
            if !pending.is_null() {
                self.discard(&json!({"connectionId":connection_id,"mutationId":pending["mutationId"]}))?;
            }
            return Ok(None);
        }
        if !pending.is_null() {
            return Ok(Some(json!({"connectionId":connection_id,"mutationId":pending["mutationId"],"expectedRevision":pending["baseRevision"],"expectedActivationId":pending["expectedActivationId"]})));
        }
        Ok(row["lastMutation"].get("request").cloned())
    }
    /// Owner, 2 Nov 2026 (cloud test 1.1.10): a key added in Your AIs was saved
    /// and verified, yet no run could use it. Runs, the model list and the
    /// harness environment read a provider's key through its legacy default,
    /// and only the old provider-keyed `secrets.set` ever created one. The
    /// first keyed instance of a provider that has no default now becomes it;
    /// a second account never replaces the first.
    fn adopt_as_legacy_default(&mut self, connection_id: &str) {
        let row = &self.document["connections"][connection_id];
        let Some(provider) = row["providerId"].as_str().map(str::to_owned) else { return };
        if !secrets_store::is_provider_id(&provider)
            || row["activation"]["credentialRef"].is_null()
            || self.document["legacyDefaults"].get(&provider).is_some()
        {
            return;
        }
        self.document["legacyDefaults"][provider] = json!(connection_id);
    }
    pub fn ensure_legacy_default(&mut self, provider: &str) -> Result<String, &'static str> {
        if !secrets_store::is_provider_id(provider) {
            return Err("unknown_provider");
        }
        if let Some(id) = self.document["legacyDefaults"][provider].as_str() {
            if self.deletion_pending(id) { return Err("connection_delete_pending"); }
            return Ok(id.to_owned());
        }
        let created=self.create(&json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":provider,"label":provider}))?;
        let id = created["connection"]["connectionId"]
            .as_str()
            .ok_or("connection_store_invalid")?
            .to_owned();
        self.document["legacyDefaults"][provider] = json!(id);
        self.advance();
        Ok(id)
    }
    pub fn publication(
        &self,
        connection_id: &str,
        custody: &dyn SecretCustody,
    ) -> Result<Value, &'static str> {
        let row = self.row(connection_id)?;
        if !self.implemented_row(row) {
            return Err("connection_provider_unsupported");
        }
        if row["activation"].is_null() {
            return Err("connection_not_active");
        }
        if !secrets_store::is_connection_provider_id(row["providerId"].as_str().unwrap_or_default()) {
            return Err("connection_provider_unsupported");
        }
        self.validate_reference(connection_id, &row["activation"]["credentialRef"])?;
        let reference = &row["activation"]["credentialRef"];
        let plaintext = if reference.is_null() {
            Value::Null
        } else {
            let version = reference["version"]
                .as_str()
                .ok_or("connection_credential_mismatch")?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(
                    self.document["credentialVersions"][version]["encryptedBase64"]
                        .as_str()
                        .ok_or("connection_store_invalid")?,
                )
                .map_err(|_| "connection_store_invalid")?;
            json!(custody.decrypt(&bytes).ok_or("connection_decrypt_failed")?)
        };
        // Unknown private config subtrees are retained on disk, never executed.
        Ok(
            json!({"connectionId":connection_id,"providerId":row["providerId"],"activation":row["activation"],"credentialValue":plaintext,"runConfig":row["config"]["runConfig"]}),
        )
    }
    pub fn snapshot(&self, custody: &dyn SecretCustody) -> Result<Value, &'static str> {
        let mut connections = Vec::new();
        let mut defaults = serde_json::Map::new();
        for (id, row) in self.document["connections"]
            .as_object()
            .ok_or("connection_store_invalid")?
        {
            if row["activation"].is_null() || !self.implemented_row(row) {
                continue;
            }
            let publication = match self.publication(id, custody) {
                Ok(publication) => publication,
                // A single unreadable key must not prevent publishing healthy
                // peers, clearing a key, or replacing this credential.
                Err("connection_decrypt_failed") => continue,
                Err(error) => return Err(error),
            };
            connections.push(publication);
            if secrets_store::is_provider_id(row["providerId"].as_str().unwrap_or_default())
                && self.document["legacyDefaults"][row["providerId"].as_str().unwrap_or_default()]
                == *id
            {
                defaults.insert(
                    row["providerId"].as_str().unwrap_or_default().to_owned(),
                    json!(id),
                );
            }
        }
        Ok(
            json!({"operation":"snapshot","storeEpoch":self.epoch(),"storeRevision":self.revision(),"legacyDefaults":defaults,"connections":connections}),
        )
    }
    pub fn legacy_entries(&self) -> Result<Vec<StoredSecret>, StoreError> {
        let mut entries = Vec::new();
        for (provider, id) in self.document["legacyDefaults"]
            .as_object()
            .ok_or(StoreError::InvalidShape)?
        {
            if !secrets_store::is_provider_id(provider) {
                continue;
            }
            let id = id.as_str().ok_or(StoreError::InvalidShape)?;
            let row = self.row(id).map_err(|_| StoreError::InvalidShape)?;
            if !self.implemented_row(row) {
                continue;
            }
            if row["providerId"] != *provider {
                return Err(StoreError::InvalidShape);
            }
            let reference = &row["activation"]["credentialRef"];
            if reference.is_null() {
                continue;
            }
            self.validate_reference(id, reference)
                .map_err(|_| StoreError::InvalidShape)?;
            let record = &self.document["credentialVersions"][reference["version"]
                .as_str()
                .ok_or(StoreError::InvalidShape)?];
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(
                    record["encryptedBase64"]
                        .as_str()
                        .ok_or(StoreError::InvalidShape)?,
                )
                .map_err(|_| StoreError::InvalidShape)?;
            entries.push(StoredSecret::new(
                provider.clone(),
                bytes,
                record["createdAt"].as_str().map(str::to_owned),
            ));
        }
        Ok(entries)
    }
    pub(crate) fn replace_legacy_entries(
        &mut self,
        entries: &[StoredSecret],
    ) -> Result<(), &'static str> {
        for (provider, _) in secrets_store::PROVIDER_ENV_VARS {
            let desired = entries.iter().find(|e| e.provider_id == *provider);
            if self.document["retiredLegacyDefaults"].get(*provider).is_some() && self.document["legacyDefaults"].get(*provider).is_none() && desired.is_some() { return Err("connection_deleted"); }
            let current_id = self.document["legacyDefaults"]
                .get(*provider)
                .and_then(Value::as_str)
                .map(str::to_owned);
            if desired.is_none() && current_id.is_none() {
                continue;
            }
            let connection_id = if let Some(id) = current_id {
                id
            } else {
                let created=self.create(&json!({"requestId":format!("legacy-default:{provider}"),"providerId":provider,"label":provider}))?;
                let id = created["connection"]["connectionId"]
                    .as_str()
                    .ok_or("connection_store_invalid")?
                    .to_owned();
                self.document["legacyDefaults"][*provider] = json!(id);
                id
            };
            let row = self.row(&connection_id)?.clone();
            if !self.implemented_row(&row) {
                continue;
            }
            let existing = self.legacy_entries_one(&connection_id)?;
            if existing.as_ref().map(|b| b.as_slice()) == desired.map(StoredSecret::ciphertext)
                && !row["activation"].is_null()
            {
                continue;
            }
            let reference = if let Some(entry) = desired {
                let credential_id = id("cvcred");
                let version = id("cvver");
                self.document["credentialVersions"][&version] = json!({"connectionId":connection_id,"credentialId":credential_id,"encryptedBase64":base64::engine::general_purpose::STANDARD.encode(entry.ciphertext()),"createdAt":entry.created_at});
                json!({"credentialId":credential_id,"version":version})
            } else {
                Value::Null
            };
            let revision = row["configRevision"].as_u64().unwrap_or(0) + 1;
            self.document["connections"][&connection_id]["configRevision"] = json!(revision);
            self.document["connections"][&connection_id]["activation"] = json!({"activationId":id("cvact"),"connectionId":connection_id,"configRevision":revision,"credentialRef":reference,"storeEpoch":self.epoch(),"policyId":"codevalanche-api-key","policyRevision":1,"enabledForNewRuns":row["config"]["enabledForNewRuns"]});
            self.document["connections"][&connection_id]["publicationPending"] = json!(true);
            self.remove_unreferenced_owned_version(&row["activation"]["credentialRef"]);
            self.advance();
        }
        Ok(())
    }
    fn legacy_entries_one(&self, id: &str) -> Result<Option<Vec<u8>>, &'static str> {
        let row = self.row(id)?;
        let reference = &row["activation"]["credentialRef"];
        if reference.is_null() {
            return Ok(None);
        }
        self.validate_reference(id, reference)?;
        let version = string(reference, "version")?;
        base64::engine::general_purpose::STANDARD
            .decode(string(
                &self.document["credentialVersions"][version],
                "encryptedBase64",
            )?)
            .map(Some)
            .map_err(|_| "connection_store_invalid")
    }
}
#[cfg(test)]
#[path = "connections_store_tests.rs"]
mod tests;
#[path = "connections_deletion_store.rs"]
mod deletion;
use deletion::saved_key_would_change_address;

/// At most four characters of a key are ever kept in the clear, and only of a key long enough
/// (twelve characters or more) that four of them say nothing useful about the rest.
pub(crate) fn key_last_four(value: &str) -> Option<String> {
    let characters: Vec<char> = value.chars().collect();
    if characters.len() < 12 { return None; }
    let last_four: String = characters[characters.len() - 4..].iter().collect();
    is_key_last_four(&last_four).then_some(last_four)
}
pub fn is_key_last_four(value: &str) -> bool {
    value.chars().count() == 4 && value.chars().all(|c| c.is_ascii_graphic())
}
