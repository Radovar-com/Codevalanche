//! `materials` are references into the attachment store; the owner refuses the
//! ones an agent cannot take live, and redirect. Never discard an attachment to
//! make a request fit.
use super::steer_reply::response_schema;
use serde_json::{json, Value};

pub const SCHEMA: &str = "SteerBodySchema";
pub const MESSAGE_REQUIRED: &str = "steer_message_required";
pub const ID_REQUIRED: &str = "steer_message_identity_required";
pub const BAD_ACTION: &str = "steer_action_invalid";
pub const UNSUPPORTED: &str = "steer_materials_unsupported";
pub(super) const NATIVE_ID: &str = "^[A-Za-z0-9_-]{1,200}$";
pub(super) const MODE: &str = "now";
/// For a message the running turn took and has not read yet.
pub(super) const SEND_NOW: &str = "send_now";
pub(super) const TAKE_BACK: &str = "take_back";
pub(super) const PREFIX: &str = "desktop-run-steer:";
const MESSAGE_LENGTH: usize = 4_000_000;
const ID_LENGTH: usize = 512;

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method":"POST", "path":"/api/codevalanche-desktop/agent/runs/{runId}/steer", "action":"agent.run",
        "nativeSchema":SCHEMA,
        "request":{
            "$schema":"https://json-schema.org/draft/2020-12/schema","type":"object",
            "properties":{
                "message":{"type":"string","maxLength":MESSAGE_LENGTH},
                "workspaceId":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "conversationId":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "modelId":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "messageId":{"type":"string","maxLength":ID_LENGTH},
                "materials":{"type":"array","items":{}},
                "action":{"type":"string","enum":["deliver","reconcile",SEND_NOW,TAKE_BACK]}
            },"additionalProperties":{}
        },
        "studio":{"fields":{"materials":{"type":"array","items":{}},"mode":{"const":MODE}},
            "required":["message","messageId","action","materials"]},
        "response": (response_schema()),
        "policy":{
            "limits":{"message":{"value":MESSAGE_LENGTH,"unit":"unicodeScalars"},"messageId":{"value":ID_LENGTH,"unit":"unicodeScalars"}},
            "errors":[MESSAGE_REQUIRED,ID_REQUIRED,BAD_ACTION,UNSUPPORTED],
            "values":{"nativeIntent":NATIVE_ID,"messagePrefix":PREFIX},
            "deadlines":{"engine":{"value":null,"unit":"ms"},"clientAttempt":{"value":20000,"unit":"ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_steer() {
    let contract: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, contract["operations"]["runs.steer"]);
    assert_eq!(op["request"], schemas[SCHEMA]);
    super::steer_reply::verify();
    let query = |length| super::super::edge::schema(SCHEMA, &json!({
        "message":"note","messageId":"m".repeat(length),"action":"reconcile","materials":[]
    }), MESSAGE_REQUIRED, Some("r"), &[]);
    assert_eq!(query(ID_LENGTH)["ok"], true);
    assert_eq!(query(ID_LENGTH + 1)["ok"], false);
    let intent = regex::Regex::new(NATIVE_ID).unwrap();
    assert!(intent.is_match(&"m".repeat(200)));
    assert!(!intent.is_match(&"m".repeat(201)));
}
