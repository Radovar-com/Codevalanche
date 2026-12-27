//! Public confirmation after the existing reset-credit operation returns.
use serde::Serialize;

#[derive(Serialize)]
pub struct ResetCreditReceipt {
    pub ok: bool,
    pub outcome: &'static str,
}
