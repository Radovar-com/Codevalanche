//! Settlement reads the canonical native journal, preserving its wire bytes.
use super::*;
use sha2::{Digest, Sha256};

/// FN4's persisted transcript and FN3's completed cleanup readbacks. These are
/// native verified read results, never booleans accepted from route JSON.
pub trait NativeSettlementReadbacks: Send + Sync {
    fn projection_and_cleanup(&self, binding: &Value) -> AgentResult<(String, String)>;
}
pub struct StoreRunEvidence {
    store: Arc<codevalanche_agent_runtime::RuntimeStore>,
    readbacks: Arc<dyn NativeSettlementReadbacks>,
}
impl StoreRunEvidence {
    pub fn new(
        store: Arc<codevalanche_agent_runtime::RuntimeStore>,
        readbacks: Arc<dyn NativeSettlementReadbacks>,
    ) -> Self {
        Self { store, readbacks }
    }
}
impl NativeRunEvidence for StoreRunEvidence {
    fn verified_log_id(&self) -> AgentResult<String> {
        Ok(self.store.last_committed_head()?.log_id().to_owned())
    }
    fn turn_ended(&self, turn_id: &str) -> bool {
        use codevalanche_agent_runtime::workspace::turns::turn_id as turn_of;
        self.store.run_summary_scopes().is_ok_and(|runs| {
            runs.iter().any(|run| run["terminal"] == true && run["runId"].as_str().is_some_and(|id| turn_of(id) == turn_id))
        })
    }
    fn settlement(&self, binding: &Value) -> AgentResult<NativeSettlementEvidence> {
        let run = binding["runId"]
            .as_str()
            .ok_or_else(|| unavailable("native_settlement_binding_mismatch"))?;
        let events = self.store.read_run_full_for_wire(run)?;
        let start = events
            .first()
            .ok_or_else(|| unavailable("native_settlement_start_missing"))?
            .try_value()?;
        if start["kind"] != "run.started"
            || start["payload"]["nativeRunBinding"] != *binding
            || start["payload"]["admissionRequestId"] != binding["admissionRequestId"]
            || start["payload"]["admissionRequestHash"] != binding["requestSha256"]
        {
            return Err(unavailable("native_settlement_binding_mismatch"));
        }
        let terminal = events
            .last()
            .ok_or_else(|| unavailable("native_settlement_terminal_missing"))?;
        let value = terminal.try_value()?;
        if !matches!(
            value["kind"].as_str(),
            Some("run.finished" | "run.failed" | "run.cancelled")
        ) {
            return Err(unavailable("native_settlement_terminal_missing"));
        }
        let head = self.store.last_committed_head()?;
        if head.log_id() != binding["journalLogId"].as_str().unwrap_or("") {
            return Err(unavailable("native_settlement_log_mismatch"));
        }
        let terminal_sequence = value["seq"]
            .as_u64()
            .ok_or_else(|| unavailable("native_settlement_sequence_invalid"))?;
        let committed_event_count = head.document()["eventCount"]
            .as_u64()
            .ok_or_else(|| unavailable("native_settlement_head_invalid"))?;
        if terminal_sequence < 2 || terminal_sequence > committed_event_count {
            return Err(unavailable("native_settlement_head_invalid"));
        }
        let committed_head_mac = head.document()["mac"]
            .as_str()
            .ok_or_else(|| unavailable("native_settlement_head_invalid"))?
            .to_owned();
        let (projection_message_sha256, cleanup_readback_sha256) =
            self.readbacks.projection_and_cleanup(binding)?;
        Ok(NativeSettlementEvidence {
            terminal_sequence,
            terminal_event_sha256: format!(
                "{:x}",
                Sha256::digest(terminal.json_stringify().as_bytes())
            ),
            committed_head_mac,
            committed_event_count,
            projection_message_sha256,
            cleanup_readback_sha256,
        })
    }
}
