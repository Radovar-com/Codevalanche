//! Activity panel display only. The session itself is supplied by the existing port.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct ActivityDisplay {
    pub ok: bool,
    pub session: Option<Value>,
}
