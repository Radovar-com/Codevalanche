//! The summary row on disk: known fields in their place, unknown ones written back unchanged.
use super::*;
use serde::{ser::SerializeMap, Deserializer, Serializer};

impl Serialize for Summary {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(3 + self.rest_order.len()))?;
        map.serialize_entry("id", &self.id)?;
        map.serialize_entry("workspaceId", &self.workspace_id)?;
        map.serialize_entry("title", &self.title)?;
        for key in &self.rest_order {
            if let Some(value) = self.raw_metadata.get(key) {
                map.serialize_entry(key, value)?
            } else if let Some(value) = self.rest.get(key) {
                map.serialize_entry(key, value)?
            }
        }
        for (key, value) in &self.unknown {
            map.serialize_entry(key, value)?
        }
        map.end()
    }
}
impl<'de> Deserialize<'de> for Summary {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        // RawValue must be read from the real JSON deserializer, not flatten's
        // ContentDeserializer, which cannot preserve isolated UTF16 escapes.
        let mut fields: indexmap::IndexMap<String, Box<serde_json::value::RawValue>> =
            Deserialize::deserialize(deserializer)?;
        let required =
            |fields: &mut indexmap::IndexMap<String, Box<serde_json::value::RawValue>>,
             key: &str|
             -> std::result::Result<Box<serde_json::value::RawValue>, D::Error> {
                fields
                    .shift_remove(key)
                    .ok_or_else(|| serde::de::Error::custom(format!("Missing summary {key}")))
            };
        let id = serde_json::from_str(required(&mut fields, "id")?.get())
            .map_err(serde::de::Error::custom)?;
        let workspace_id = serde_json::from_str(required(&mut fields, "workspaceId")?.get())
            .map_err(serde::de::Error::custom)?;
        let title = serde_json::from_str(required(&mut fields, "title")?.get())
            .map_err(serde::de::Error::custom)?;
        let mut rest = Map::new();
        let mut raw_metadata = RawMetadata::new();
        let mut unknown = Vec::new();
        for (key, value) in fields {
            if STRING_METADATA.iter().any(|(k, _)| *k == key) && value.get() != "null" {
                let text: JsString =
                    serde_json::from_str(value.get()).map_err(serde::de::Error::custom)?;
                match String::from_utf16(text.units()) {
                    Ok(text) => {
                        rest.insert(key, Value::String(text));
                    }
                    Err(_) => {
                        raw_metadata.insert(key, text);
                    }
                }
            } else if STRING_METADATA.iter().any(|(k, _)| *k == key)
                || [
                    "titleSource",
                    "pinned",
                    "archived",
                    "createdAt",
                    "updatedAt",
                    "lastRunFailed",
                    "readAt",
                    "automationProvenance",
                    "sideChat",
                    "lastReplyRecap",
                    "modelPreference",
                    "coordinatorIntent",
                    "archiveRecord",
                    "archivedWithProject",
                    "projectlessTaskBinding",
                    "deletedAt",
                    "forkedAt",
                ]
                .contains(&key.as_str())
            {
                rest.insert(
                    key,
                    serde_json::from_str(value.get()).map_err(serde::de::Error::custom)?,
                );
            } else {
                unknown.push((key, value));
            }
        }
        Ok(Self {
            id,
            workspace_id,
            title,
            rest,
            raw_metadata,
            rest_order: Vec::new(),
            unknown,
        })
    }
}
