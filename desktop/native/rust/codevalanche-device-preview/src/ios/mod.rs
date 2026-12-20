//! The iPhone preview of the workspace pane (Node: `workspaceIosPreviewRuntime.ts`,
//! `workspaceIosPreviewController.ts`, `workspaceIosPreviewIdentity.ts`,
//! `workspaceIosDeviceProfiles.ts`, the `ios-preview` route).
//!
//! It is a phone-shaped page of the workspace preview browser, not Apple's
//! simulator: the pane asks for a screenshot, a tap, some text, a rotation, a
//! model or a theme, and gets one PNG frame back. Apple's simulator is only
//! probed (`status`) so the pane can say whether the Mac route is available.
//!
//! Everything that needs a browser is behind [`Host`] / [`Page`]; the rest is
//! Node's logic, replayed against Node's answers.
pub mod controller;
pub mod identity;
pub mod profiles;
pub mod request;
pub mod route;
pub mod service;
pub mod simulator;

/// An error as Node throws it: `new Error("ios_...")`, whose message is the code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IosError(pub String);

impl IosError {
    pub fn new(code: &str) -> Self {
        Self(code.to_owned())
    }
    pub fn code(&self) -> &str {
        &self.0
    }
}
impl std::fmt::Display for IosError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for IosError {}

pub use controller::{Controller, Frame};
pub use profiles::{Orientation, Selection, Theme};
pub use request::{Action, ActionKind, Request};
pub use identity::LayoutView;
pub use service::{Host, Page, PageRequest, Previews, Source};
