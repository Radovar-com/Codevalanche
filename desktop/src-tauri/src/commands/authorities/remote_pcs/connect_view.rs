//! Public acknowledgement only. The same row is used for list and check.
use super::receipts::PairedPcDisplay;
use serde::Serialize;

#[derive(Serialize)]
pub struct PcConnected {
    pub ok: bool,
    pub pc: PairedPcDisplay,
}
