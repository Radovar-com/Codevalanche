//! Public acknowledgement returned after a completed disconnect.
use serde::Serialize;

#[derive(Serialize)]
pub struct ConnectorDisconnectReceipt {
    pub ok: bool,
    pub revoked: String,
}

pub(super) fn completed(revoked: String) -> ConnectorDisconnectReceipt {
    ConnectorDisconnectReceipt { ok: true, revoked }
}
