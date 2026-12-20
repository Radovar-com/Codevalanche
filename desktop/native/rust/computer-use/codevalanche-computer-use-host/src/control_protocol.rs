// Private pipe envelope around the sole NativeControl port, not an authority.
use crate::native_host::{ControlRequest as NativeRequest, ControlSnapshot, StopAck};
use codevalanche_computer_use_protocol::StopReason;
use serde::{Deserialize, Deserializer, Serialize};
pub const CONTROL_VERSION: &str = "codevalanche.computer-use.control@1";
pub const MAX_CONTROL_FRAME: usize = 8_192;
// `flatten` buffers the command like a tagged enum does, so it is read
// through `tagged::deserialize_tagged` (numbers survive `arbitrary_precision`).
#[derive(Debug, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct ControlRequest {
    pub protocol_version: String,
    pub nonce: String,
    pub host_boot_id: Option<String>,
    pub control_seq: u64,
    #[serde(flatten)]
    pub command: ControlCommand,
}
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlCommand {
    Hello,
    Poll {
        #[serde(default, rename = "receiptSeqs")]
        receipt_seqs: Vec<u64>,
    },
    Stop {
        request: NativeRequest,
    },
}
impl<'de> Deserialize<'de> for ControlRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        codevalanche_computer_use_protocol::tagged::deserialize_tagged(
            deserializer,
            ControlRequest::deserialize,
        )
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlView {
    pub snapshot: ControlSnapshot,
    pub worker_drained: bool,
    pub withdrawal_reason: Option<StopReason>,
    pub receipts: Vec<StopAck>,
}
pub fn valid_identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
}
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors."
)]
mod tests {
    use super::*;

    // This crate's tests run with serde_json's `arbitrary_precision` (see the
    // dev-dependency), as the desktop app does.
    #[test]
    fn a_poll_with_receipts_reads_back_its_numbers() {
        let request: ControlRequest = serde_json::from_str(
            r#"{"protocolVersion":"codevalanche.computer-use.control@1","nonce":"n","hostBootId":null,"controlSeq":7,"type":"poll","receiptSeqs":[1,2,18446744073709551615]}"#,
        )
        .unwrap();
        assert_eq!(request.control_seq, 7);
        let ControlCommand::Poll { receipt_seqs } = request.command else {
            panic!("poll expected");
        };
        assert_eq!(receipt_seqs, [1, 2, u64::MAX]);
        let hello: ControlRequest = serde_json::from_str(
            r#"{"protocolVersion":"v","nonce":"n","hostBootId":"b","controlSeq":1,"type":"hello"}"#,
        )
        .unwrap();
        assert!(matches!(hello.command, ControlCommand::Hello));
        assert!(serde_json::from_str::<ControlRequest>(
            r#"{"protocolVersion":"v","nonce":"n","hostBootId":"b","controlSeq":1,"type":"nope"}"#
        )
        .is_err());
    }
}
