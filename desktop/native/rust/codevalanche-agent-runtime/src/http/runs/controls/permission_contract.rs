//! Public shape and units for the existing permission receipt. Validation of the
//! chosen mode and the decision about the working turn remain at the native edge.
use super::super::{action_routes::RUN_ID_INVALID, query::READ_ID_MAX_SCALARS};
use serde_json::{json, Value};

pub const SCHEMA: &str = "PermissionModeBodySchema";
pub const INVALID: &str = "permission_invalid";
const INPUT_SCALARS: usize = 256;
const VALUE_UNITS: usize = 256;

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method":"POST","path":"/api/codevalanche-desktop/agent/runs/{runId}/permission-mode","action":"agent.run",
        "nativeSchema":SCHEMA,
        "request":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{
            "permission":{"anyOf":[{"anyOf":[{"type":"string","maxLength":INPUT_SCALARS},
                {"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}]},{"type":"null"}]}
        },"additionalProperties":{}},
        "studio":{"required":["permission"]},
        "response":{"type":"object","properties":{"ok":{"type":"boolean"},"runId":{"type":"string"},
            "applied":{"enum":["live","next_turn"]},"reason":{"type":"string"},"error":{"type":"string"}},
            "required":["ok","runId"]},
        "policy":{
            "limits":{"runId":{"value":READ_ID_MAX_SCALARS,"unit":"unicodeScalars"},
                "permission":{"value":INPUT_SCALARS,"unit":"unicodeScalars"},
                "value":{"value":VALUE_UNITS,"unit":"utf16"}},
            "errors":[RUN_ID_INVALID,"run_not_found",INVALID],
            "deadlines":{"engine":{"value":null,"unit":"ms"},"clientAttempt":{"value":35000,"unit":"ms"}}
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::super::edge;

    #[test]
    fn permission_projection_matches_the_existing_schema_and_receipts() {
        let contract: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
        let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
        let mut op = (operation_contract().export)();
        op.as_object_mut().unwrap().remove("policy").unwrap();
        assert_eq!(op, contract["operations"]["runs.permissionMode"]);
        assert_eq!(op["request"], schemas[SCHEMA]);
        let valid = |length| edge::schema(SCHEMA, &json!({"permission":"🎛".repeat(length)}), INVALID, Some("r"), &[]);
        assert_eq!(valid(INPUT_SCALARS)["ok"], true);
        assert_eq!(valid(INPUT_SCALARS + 1)["ok"], false);
        assert_eq!(edge::permission_without_worker(&json!({"permission":null}))["error"], INVALID);
    }
}
