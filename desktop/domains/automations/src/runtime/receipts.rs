use crate::{millis, DomainError, Result};
use codevalanche_automation_delivery::{CompletionOutcomeV1, DeliveryLeaseV1};
use serde_json::Value;

pub(crate) struct Receipt<'a> {
    pub(super) row: &'a Value,
    pub(super) proof: &'a str,
    pub(super) outcome: CompletionOutcomeV1,
    pub(super) finished: i64,
}

/// Never pick a winner by file order. Even a mismatched delivery for this
/// run prevents falling through to the pre-dispatch recovery path.
pub(crate) fn receipt<'a>(
    evidence: &'a [Value],
    lease: &DeliveryLeaseV1,
    now: i64,
) -> Result<Option<Receipt<'a>>> {
    let invalid = || DomainError::new(503, "native_agent_effect_proof_invalid");
    let mut matching = evidence.iter().filter(|row| row["runId"] == lease.run_id);
    let Some(row) = matching.next() else { return Ok(None) };
    let proof = row["effectProofId"].as_str().ok_or_else(invalid)?;
    if matching.next().is_some() || !valid_effect_proof(row, lease, proof) {
        return Err(invalid());
    }
    let finished = row["finishedAt"].as_str()
        .and_then(|at| millis(at).ok())
        .filter(|at| (lease.claimed_at_ms..=now).contains(at))
        .ok_or_else(invalid)?;
    let outcome = serde_json::from_value(row["outcome"].clone()).map_err(|_| invalid())?;
    Ok(Some(Receipt { row, proof, outcome, finished }))
}

// Check the authority's proof bounds before any terminal history or stop
// decision is persisted. Replayed receipts have to identify the same slot.
pub(super) fn valid_effect_proof(row: &Value, lease: &DeliveryLeaseV1, proof: &str) -> bool {
    !proof.trim().is_empty()
        && proof.len() <= 256
        && row["nativeAuthority"]["authorityId"] == lease.authority_id.as_str()
        && row["nativeDelivery"]["deliveryId"] == lease.delivery_id
        && row["nativeRoot"]["rootOccurrenceId"] == lease.root_occurrence_id
        && row["automationId"].as_str() == lease.authority_id.as_str().split(':').nth(2)
}
