use serde_json::{Value, json};
mod events;
mod model;
mod native;
mod projection;
mod risk;
mod runtime;
pub use codevalanche_computer_use_protocol as protocol;
pub use events::{AuthorityListener, AuthoritySubscription};
pub use model::*;
pub use native::NativeHost;
pub use projection::{COMPUTER_USE_ROUTE, HttpReply, is_terminal, project_observation};
pub use risk::classify_risky_request;
pub use runtime::ComputerUseRuntime;
pub fn disabled_status() -> Value {
    json!({"ok": true, "enabled": false, "activeSession":null, "rules":[], "apps":[], "capabilities":{"platform":"unsupported","capture":false,"accessibility":false,"input":false,"globalEscape":false,"screenRecordingPermission":"unknown","accessibilityPermission":"unknown"}})
}
