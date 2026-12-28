//! The device panes of the workspace preview (FN-6, L7d): the iPhone preview
//! and the Android emulator. See each module's header for what Node did and
//! what is replayed against Node's own answers.
pub mod android;
pub mod ios;
pub mod js;
pub mod ordered;

#[path = "../../codevalanche-workspace-preview/src/preview_wire.rs"]
mod preview_wire;
mod preview_replies;
