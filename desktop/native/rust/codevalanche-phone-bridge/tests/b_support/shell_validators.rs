//! What the shell accepts from the bridge: the shell's own files, compiled here.
#![allow(dead_code, unused_imports)]
use serde_json::{json, Value};

#[path = "../../../../../src-tauri/src/commands/mobile_bridge/audit.rs"]
mod audit;
#[path = "../../../../../src-tauri/src/commands/mobile_bridge/results.rs"]
mod results;
#[path = "../../../../../src-tauri/src/commands/mobile_bridge/status.rs"]
mod status;
pub use audit::validate_audit_result as audit_ok;
pub use results::{
    validate_approve_result as approve_ok, validate_device_list_result as device_list_ok,
    validate_pairing_result as pairing_ok, validate_rename_result as rename_ok,
    validate_revocation_result as revocation_ok, validate_revoke_all_result as revoke_all_ok,
};

/// The bridge's state, with the three facts the shell adds to it.
pub fn state_ok(state: &Value, local_pcs: bool) -> bool {
    let mut state = state.as_object().expect("a state object").clone();
    state.insert("accessEnabled".into(), json!(true));
    state.insert("accessActivation".into(), json!({ "temporary": false, "expiresAt": null }));
    state.insert("delegation".into(), json!("local-owner"));
    status::validate_state_result(&state, local_pcs)
}
