//! Portable harness using production account, cookie and HTTP sources.
//! Logging is silent and no running webview proxy is registered here.
#![allow(dead_code)]

mod logging {
    pub fn info(_: &str, _: Option<serde_json::Value>) {}
}

pub mod commands;
#[path = "../../../desktop/src-tauri/src/proxy/cookies.rs"]
pub mod cookies;
#[path = "../../../desktop/src-tauri/src/proxy/policy.rs"]
pub mod policy;

pub mod proxy {
    pub use crate::{cookies, policy};
    pub const HOST_CAPABILITY_HEADER: &str = "x-codevalanche-host-capability";
    pub fn host_capability_for_origin(_: &str) -> Option<String> { None }
}
