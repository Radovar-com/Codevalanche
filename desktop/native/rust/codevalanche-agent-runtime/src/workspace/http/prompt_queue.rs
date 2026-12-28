//! Prompt queue HTTP contracts. No persisted queue format is defined here.
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
pub(crate) use super::INVALID_INTENT;

pub(super) const TAIL: &str = "prompt-queue";
pub(crate) const PATH: &str = "/api/codevalanche/workspaces/{workspaceId}/prompt-queue";
pub(crate) const OBSERVED: &str = "^pqg_[a-f0-9-]{1,92}$";
pub(crate) const ENQUEUE_KEY: &str = "^pqi_enqueue_[a-f0-9]{9,16}$";
pub(crate) const INVALID_GENERATION: &str = "invalid_queue_generation";
pub(crate) const SHORT_ID: usize = 96;
pub(crate) const RESUME_ID: usize = 160;
pub(crate) const ID: usize = 200;
pub(crate) const SEQUENCE: u64 = 9_007_199_254_740_991;
pub(crate) const EDIT_SCALARS: usize = 80_000;
pub(crate) const LEGACY_ROWS: usize = 20;
pub(crate) const ATTEMPT_MS: u32 = 35_000;
pub(crate) const FIRST_RECEIPT: u64 = 1;

pub(super) fn valid_generation(value: &str) -> bool {
    static RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(OBSERVED).ok());
    RE.as_ref().is_some_and(|pattern| pattern.is_match(value))
}

pub(super) fn valid_receipt(value: &str) -> bool {
    static RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(ENQUEUE_KEY).ok());
    RE.as_ref().is_some_and(|pattern| pattern.is_match(value))
}

pub(super) fn intent_fields(kind: &str) -> Option<Vec<&'static str>> {
    static OPERATIONS: LazyLock<Value> = LazyLock::new(operation_contract);
    let fields = OPERATIONS["promptQueue.intent"]["policy"]["fields"].get(kind)?.as_array()?;
    fields.iter().map(Value::as_str).collect()
}

pub(crate) fn operation_contract() -> Value {
    use crate::http::runs::prompt_queue::{intent_contract, read_contract};
    json!({
        "promptQueue.read": read_contract(),
        "promptQueue.intent": intent_contract()
    })
}

#[cfg(test)]
pub(crate) fn verify_prompt_queue() {
    let wire: Value = serde_json::from_str(include_str!("../../http/message_contract.json")).unwrap();
    let mut ops = operation_contract();
    assert!(PATH.ends_with(TAIL));
    let kinds = ops["promptQueue.intent"]["request"]["properties"]["kind"]["enum"].as_array().unwrap();
    assert_eq!(kinds.len(), ops["promptQueue.intent"]["policy"]["fields"].as_object().unwrap().len());
    for kind in kinds {
        for field in intent_fields(kind.as_str().unwrap()).unwrap() {
            assert!(ops["promptQueue.intent"]["request"]["properties"].get(field).is_some());
        }
    }
    for key in ["promptQueue.read", "promptQueue.intent"] {
        ops[key].as_object_mut().unwrap().remove("policy").unwrap();
        assert_eq!(ops[key], wire["operations"][key]);
    }
    assert!(valid_generation("pqg_0"));
    assert!(!valid_generation("pqg_0\n"));
    assert!(valid_receipt("pqi_enqueue_deadbeef1"));
    assert!(!valid_receipt("pqi_enqueue_deadbeef"));
    let mut body = json!({"kind":"pause","conversationId":"c","expectedGeneration":"pqg_0","expectedSequence":0,"idempotencyKey":"p"});
    assert!(super::validate_intent(&body).is_ok());
    body["conversationId"] = json!("😀".repeat(SHORT_ID + 1));
    assert!(super::validate_intent(&body).is_err());
}
