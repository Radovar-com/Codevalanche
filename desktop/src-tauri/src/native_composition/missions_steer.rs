//! Shared binding used by the shell and the real-runtime receipt regression.
use codevalanche_agent_runtime::AgentResult;
use codevalanche_missions::steering::SteerOutcome;
use serde_json::Value;

pub fn classify(result: AgentResult<Value>) -> SteerOutcome {
    match result {
        Ok(answer) if answer["status"] == "accepted" => SteerOutcome::Accepted,
        Ok(answer) if answer["status"] == "refused" => SteerOutcome::Refused,
        // The runtime saves a receipt before it writes to the turn: with its
        // receipts readable and none for this delivery, nothing was written.
        Ok(answer) if answer["status"] == "unknown" && answer["reason"] == "steer_receipt_missing" => SteerOutcome::NotSent,
        _ => SteerOutcome::Unknown,
    }
}
