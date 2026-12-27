//! Public presentation only. The inventory owner has already selected and masked the fields.
//! The private second member of Reading never reaches this module.
use crate::Response;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

const INVENTORY_OK: u16 = 200;
type PublicFields = Map<String, Value>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryRow {
    pub provider_id: String,
    pub label: String,
    #[serde(flatten)]
    pub other: PublicFields,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInventoryAge {
    pub source: String,
    pub age_ms: u64,
    pub ttl_ms: u64,
    #[serde(flatten)]
    pub other: PublicFields,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryDisplay {
    pub schema: String,
    pub observed_at: String,
    pub freshness: RuntimeInventoryAge,
    pub settings: PublicFields,
    pub providers: Vec<InventoryRow>,
    #[serde(flatten)]
    pub other: PublicFields,
}

#[derive(Serialize)]
pub struct InventoryReply {
    pub ok: bool,
    pub inventory: InventoryDisplay,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InventoryFailure {
    RuntimeInventoryUnavailable,
}

#[derive(Serialize)]
pub struct RuntimeInventoryRefused {
    pub ok: bool,
    pub error: InventoryFailure,
}

pub(super) fn reply(view: Value) -> Response {
    // The owner's answer stays an answer: the reader on the screen decides about a view with a missing member.
    match InventoryDisplay::deserialize(&view) {
        Ok(inventory) => Response::json(INVENTORY_OK, json!(InventoryReply { ok: true, inventory })),
        Err(_) if view.is_object() => Response::json(INVENTORY_OK, json!({"ok":true,"inventory":view})),
        Err(_) => Response::json(500, json!(RuntimeInventoryRefused {
            ok: false,
            error: InventoryFailure::RuntimeInventoryUnavailable,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_with_a_missing_member_reaches_the_screen_unchanged() {
        let view = json!({"schema":"future","providers":[{"providerId":"codex"}]});
        let answer = reply(view.clone());
        assert_eq!(answer.status, INVENTORY_OK);
        assert_eq!(serde_json::from_slice::<Value>(&answer.body).unwrap(), json!({"ok":true,"inventory":view}));
        assert_eq!(reply(Value::Null).status, 500);
    }
}
