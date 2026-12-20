//! In-process desktop host domains, called after native session admission.

pub mod accounts;
pub mod auth;
pub mod adoption;
pub mod cleanup;
pub mod feature_flags;
pub mod terminal;
pub mod terminal_command;
pub mod terminal_installation;

pub use codevalanche_native_secret_store::private_acl;

use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct HttpReply {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: serde_json::Value,
    serialized: Option<String>,
}

impl HttpReply {
    pub fn json(status: u16, body: serde_json::Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("Content-Type".into(), "application/json".into())]),
            body,
            serialized: None,
        }
    }
    pub fn no_store(mut self, value: &str) -> Self {
        self.headers.insert("Cache-Control".into(), value.into());
        self
    }
    /// Preserve serialized JSON, including escaped UTF-16 code units, until
    /// the HTTP writer. The Value is only a projection for scalar inspection.
    pub fn raw_json(status: u16, serialized: String) -> Self {
        let mut reply = Self::json(
            status,
            serde_json::from_str(&serialized).unwrap_or(serde_json::Value::Null),
        );
        reply.serialized = Some(serialized);
        reply
    }
    pub fn encoded_body(&self) -> Vec<u8> {
        if self.status == 204 {
            return Vec::new();
        }
        match &self.serialized {
            Some(serialized) => serialized.as_bytes().to_vec(),
            None => serde_json::to_vec(&self.body).expect("JSON reply serialization"),
        }
    }
}
