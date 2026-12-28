use serde_json::{Value, json};
mod events;
mod model;
mod native;
mod projection;
mod risk;
mod runtime;
mod status_display;
pub use codevalanche_computer_use_protocol as protocol;
pub use events::{AuthorityListener, AuthoritySubscription};
pub use model::*;
pub use native::NativeHost;
pub use projection::{COMPUTER_USE_ROUTE, HttpReply, is_terminal, project_observation};
pub use risk::classify_risky_request;
pub use runtime::ComputerUseRuntime;
pub fn disabled_status() -> Value {
    json!(status_display::DisabledStatus {
        ok: true,
        enabled: false,
        active_session: None,
        rules: Vec::new(),
        apps: Vec::new(),
        capabilities: protocol::CapabilitySnapshot {
            platform: protocol::ComputerUsePlatform::Unsupported,
            capture: false,
            accessibility: false,
            input: false,
            global_escape: false,
            screen_recording_permission: protocol::PermissionStatus::Unknown,
            accessibility_permission: protocol::PermissionStatus::Unknown,
        },
    })
}
