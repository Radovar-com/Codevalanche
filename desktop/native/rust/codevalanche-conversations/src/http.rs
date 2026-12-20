//! Framework-neutral request and byte response contracts for the native adapter.
use crate::{Error, Result};
use serde::Serialize;
use std::collections::BTreeMap;

pub struct Request<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub query: &'a BTreeMap<String, String>,
    pub headers: &'a BTreeMap<String, String>,
    pub body: &'a [u8],
}
impl Request<'_> {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}
#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}
impl Response {
    pub fn json<T: Serialize>(status: u16, value: &T) -> Result<Self> {
        Self::raw_json(status, serde_json::to_string(value)?)
    }
    pub fn raw_json(status: u16, value: String) -> Result<Self> {
        let _: Box<serde_json::value::RawValue> = serde_json::from_str(&value)?;
        Ok(Self::bytes(status, value.into_bytes(), "application/json"))
    }
    pub fn bytes(status: u16, body: Vec<u8>, content_type: &str) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("content-type".into(), content_type.into())]),
            body,
        }
    }
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: BTreeMap::new(),
            body: Vec::new(),
        }
    }
    pub fn no_store(mut self) -> Self {
        self.headers
            .insert("cache-control".into(), "no-store".into());
        self
    }
    pub fn from_error(error: Error) -> Self {
        let mut value = serde_json::json!({"ok":false,"error":error.message});
        if !error.code.is_empty() {
            value["errorCode"] = serde_json::Value::String(error.code);
        }
        if let Some(details) = error.details {
            value["details"] = details;
        }
        Self::json(error.status, &value).unwrap_or_else(|_| {
            Self::bytes(
                500,
                br#"{"ok":false,"error":"native_response_failed"}"#.to_vec(),
                "application/json",
            )
        })
    }
}
