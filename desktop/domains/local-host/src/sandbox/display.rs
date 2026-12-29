//! Public replies. The runtime has already projected the observed readiness.
use super::SandboxStatus;
use crate::HttpReply;
use serde::{Serialize, Serializer};
use serde_json::json;

const STATUS: u16 = 200;
const UNAVAILABLE: &str = "status_unavailable";

pub struct Bit<const VALUE: bool>;

impl<const VALUE: bool> Serialize for Bit<VALUE> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(VALUE)
    }
}

#[derive(Serialize)]
pub struct Unsupported {
    pub ok: Bit<true>,
    pub supported: Bit<false>,
}

#[derive(Serialize)]
pub struct SandboxObserved {
    pub ok: Bit<true>,
    pub supported: Bit<true>,
    pub status: SandboxStatus,
}

#[derive(Serialize)]
pub struct Unavailable {
    pub ok: Bit<false>,
    pub supported: Bit<true>,
    pub error: String,
}

pub(super) fn unsupported() -> HttpReply {
    HttpReply::json(STATUS, json!(Unsupported { ok: Bit, supported: Bit }))
}

pub(super) fn observed(status: SandboxStatus) -> HttpReply {
    HttpReply::json(STATUS, json!(SandboxObserved { ok: Bit, supported: Bit, status }))
}

pub(super) fn unavailable() -> HttpReply {
    HttpReply::json(STATUS, json!(Unavailable { ok: Bit, supported: Bit, error: UNAVAILABLE.into() }))
}

#[derive(Serialize)]
pub struct Completed {
    pub ok: Bit<true>,
    pub status: SandboxStatus,
}

#[derive(Serialize)]
pub struct Failed {
    pub ok: Bit<false>,
    pub error: String,
}

pub(super) fn completed(status: SandboxStatus) -> serde_json::Value {
    json!(Completed { ok: Bit, status })
}

pub(super) fn failed(error: &str) -> serde_json::Value {
    json!(Failed { ok: Bit, error: error.to_owned() })
}
