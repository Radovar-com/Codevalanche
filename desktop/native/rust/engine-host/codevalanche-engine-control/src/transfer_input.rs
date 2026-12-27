//! Inputs accepted by the local engine, projected for its Studio client.
use serde::{Deserialize, Serialize};

pub const PAUSE: &str = "pause";
pub const CANCEL: &str = "cancel";
pub const PUBLISHED: &str = "success";
pub const DELETED: &str = "deleted";

#[derive(Default, Deserialize, Serialize)]
pub struct DeleteModel {
    pub model: String,
}

#[derive(Default, Deserialize, Serialize)]
pub struct PullControl {
    pub model: String,
    pub op: String,
}

#[derive(Deserialize, Serialize)]
pub struct ModelStreamInput {
    pub model: String,
    pub stream: bool,
}

impl ModelStreamInput {
    // Older clients may omit stream or send a non-boolean. Keep the two
    // defaults independent, and leave the artifact with the catalog reader.
    pub fn read(body: &serde_json::Value) -> Self {
        Self::deserialize(body).unwrap_or_else(|_| Self {
            model: super::string_field(body, "model"),
            stream: body.get("stream").and_then(serde_json::Value::as_bool).unwrap_or(true),
        })
    }
}
