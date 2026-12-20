//! Encoded response bodies pass through the native ingress without JSON reparsing.
use crate::{kernel::WireProjection, AgentResult};
use codevalanche_projects::http::NativeResponse;
use serde_json::Value;
use std::collections::BTreeMap;

pub struct AgentResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}
impl AgentResponse {
    pub fn json(status: u16, body: &Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            body: codevalanche_projects::fs::json_stringify(body, false).into_bytes(),
        }
    }
    pub fn state(status: u16, envelope: Value, state: &WireProjection) -> AgentResult<Self> {
        Ok(Self {
            status,
            headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            body: state.in_envelope(envelope, "state")?.into_bytes(),
        })
    }
    pub fn suppress_body(mut self) -> Self {
        self.body.clear();
        self
    }
}
impl From<NativeResponse> for AgentResponse {
    fn from(response: NativeResponse) -> Self {
        let body = response.encoded_body();
        Self {
            status: response.status,
            headers: response.headers,
            body,
        }
    }
}
impl From<super::metadata::service::MetadataResponse> for AgentResponse {
    fn from(response: super::metadata::service::MetadataResponse) -> Self {
        Self {
            status: response.status,
            headers: response.headers,
            body: response.body,
        }
    }
}
