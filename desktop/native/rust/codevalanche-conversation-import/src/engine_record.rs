//! JS object spreads preserve existing key positions and append new keys.
//! Preserve that order across the explicit JSON boundary rather than imposing
//! a Rust struct field order on an existing state record.
use super::ImportRecord;
use crate::JsString;
use serde::{ser::SerializeMap, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fields {
    source_id: String,
    external_id: JsString,
    workspace_id: String,
    conversation_id: String,
    project_dir: Option<JsString>,
    imported_external_ids: Vec<JsString>,
    updated_at: String,
    source_path: Option<JsString>,
    generation: Option<u32>,
    released_conversation_ids: Option<Vec<String>>,
    identity_version: Option<u8>,
    branch: Option<JsString>,
    branches: Option<Vec<ImportRecord>>,
}
impl<'de> Deserialize<'de> for ImportRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Box::<RawValue>::deserialize(deserializer)?;
        let fields: Fields = serde_json::from_str(raw.get()).map_err(serde::de::Error::custom)?;
        let parsed = crate::json_value::parse(raw.get()).map_err(serde::de::Error::custom)?;
        let order = parsed
            .object()
            .ok_or_else(|| serde::de::Error::custom("expected import record"))?
            .keys()
            .map(JsString::to_utf8_lossy)
            .collect();
        Ok(Self {
            source_id: fields.source_id,
            external_id: fields.external_id,
            workspace_id: fields.workspace_id,
            conversation_id: fields.conversation_id,
            project_dir: fields.project_dir,
            imported_external_ids: fields.imported_external_ids,
            updated_at: fields.updated_at,
            source_path: fields.source_path,
            generation: fields.generation,
            released_conversation_ids: fields.released_conversation_ids,
            identity_version: fields.identity_version,
            branch: fields.branch,
            branches: fields.branches,
            field_order: order,
        })
    }
}
impl Serialize for ImportRecord {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.field_order.len()))?;
        for key in &self.field_order {
            match key.as_str() {
                "sourceId" => map.serialize_entry(key, &self.source_id)?,
                "externalId" => map.serialize_entry(key, &self.external_id)?,
                "workspaceId" => map.serialize_entry(key, &self.workspace_id)?,
                "conversationId" => map.serialize_entry(key, &self.conversation_id)?,
                "projectDir" => map.serialize_entry(key, &self.project_dir)?,
                "sourcePath" => map.serialize_entry(key, &self.source_path)?,
                "generation" => map.serialize_entry(key, &self.generation)?,
                "identityVersion" => map.serialize_entry(key, &self.identity_version)?,
                "importedExternalIds" => map.serialize_entry(key, &self.imported_external_ids)?,
                "updatedAt" => map.serialize_entry(key, &self.updated_at)?,
                "releasedConversationIds" => {
                    map.serialize_entry(key, &self.released_conversation_ids)?
                }
                "branch" if self.branch.is_some() => map.serialize_entry(key, &self.branch)?,
                "branches" if self.branches.is_some() => {
                    map.serialize_entry(key, &self.branches)?
                }
                _ => {}
            }
        }
        map.end()
    }
}
