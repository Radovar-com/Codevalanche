//! Public progress reply. The service supplies its existing snapshot unmodified.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct ProgressReply {
    pub ok: bool,
    pub state: Value,
}
