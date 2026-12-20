//! Standalone IPC-schema fixture compiled against the actual product modules.
//! Only authority I/O is substituted with the real Node producer's JSON result;
//! request/response validation and projection use the unchanged native dispatch.
#[path = "../../desktop/src-tauri/src/commands/mobile_bridge.rs"]
mod mobile_bridge;
#[path = "../../desktop/src-tauri/src/commands/validation.rs"]
mod validation;

use std::io::{self, BufRead};

struct AuditFixture(serde_json::Value);

impl mobile_bridge::MobileBridgeAuthority for AuditFixture {
    fn invoke(&self, _path: &str, _request: &serde_json::Value) -> serde_json::Value {
        self.0.clone()
    }
}

fn main() {
    for line in io::stdin().lock().lines() {
        let value: serde_json::Value =
            serde_json::from_str(&line.expect("fixture input")).expect("fixture JSON");
        let result = mobile_bridge::validate_response("mobileBridge.readAudit", &value);
        let response = mobile_bridge::dispatch(
            &AuditFixture(value),
            "mobileBridge.readAudit",
            &serde_json::json!({ "limit": 200 }),
        );
        let projected = match result {
            Ok(()) => serde_json::json!({ "valid": true, "response": response }),
            Err(error) => {
                serde_json::json!({ "valid": false, "error": error.code(), "response": response })
            }
        };
        println!("{projected}");
    }
}
