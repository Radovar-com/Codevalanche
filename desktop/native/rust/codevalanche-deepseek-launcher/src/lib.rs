//! The DeepSeek Harness: an in-process ACP agent hosted through the same ACP
//! host the JavaScript harness used (no Node, owner decision 3 Nov 2026).
//! Model acquisition, durable event storage and human decisions belong to the caller.
mod environment;
mod launch;
pub mod native;
mod projection;
mod protocol;
mod runtime;
pub use environment::safe_child_environment;
pub use launch::{LaunchError, LaunchInput, LaunchPlan};
pub use projection::DeepseekProjection;
pub use protocol::{deepseek_permission_response, DeepseekProtocol};
pub use runtime::HostedHarness;

pub fn model_tag(selected: Option<&str>) -> Option<String> {
    let selected = trim_js(selected?);
    ["creator-local:", "grok-build:"].iter().find_map(|prefix| {
        selected
            .strip_prefix(prefix)
            .map(trim_js)
            .filter(|tag| !tag.is_empty())
            .map(str::to_owned)
    })
}

/// ECMAScript WhiteSpace and LineTerminator trimming, used by the incumbent adapter.
pub fn trim_js(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

pub fn permission_mode(mode: Option<&str>) -> &'static str {
    match mode {
        Some("full") => "danger-full-access",
        Some("edit" | "auto") => "workspace-write",
        _ => "read-only",
    }
}
