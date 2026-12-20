//! Browser history, downloads and loopback reachability authority.
//!
//! Every entry point takes an explicit profile directory. No environment lookup,
//! runtime bridge, Node process or callback participates in these operations.
mod data;
mod dates;
mod port_process;
mod reachability;
mod routes;
mod utf16;
pub use data::*;
pub use port_process::{port_process, PortProcess};
pub use reachability::*;
pub use routes::*;
pub use utf16::Utf16String;

/// An HTTP answer ready for the authenticated native ingress.
#[derive(Debug, Clone)]
pub struct BrowserAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl BrowserAnswer {
    pub fn json(status: u16, body: &serde_json::Value) -> Self {
        Self::serialized(status, body)
    }
    pub fn serialized<T: serde::Serialize>(status: u16, body: &T) -> Self {
        Self {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(body).expect("JSON value serializes"),
        }
    }
    pub fn options(allow: &str) -> Self {
        Self {
            status: 204,
            headers: vec![("allow".into(), allow.into())],
            body: vec![],
        }
    }
    pub fn method_not_allowed() -> Self {
        Self {
            status: 405,
            headers: vec![],
            body: vec![],
        }
    }
}
