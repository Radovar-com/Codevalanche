//! Read-only clock projection; no claim, retry policy or execution moves here.
use crate::{AuthorityIdV1, AuthorityStateV1, AutomationDeliveryResultV1};
use serde::Serialize;
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryClockDeadlineV1 {
    pub root_occurrence_id: String,
    pub due_at_ms: i64,
}
pub fn read_clock_deadlines(
    state: &AuthorityStateV1,
    id: &AuthorityIdV1,
) -> AutomationDeliveryResultV1 {
    let record = state.authorities.get(id.as_str());
    let eligible = record.filter(|row| row.active && row.projection.enabled);
    let mut retry_deadlines: Vec<_> = eligible
        .into_iter()
        .flat_map(|row| row.retry_sources.iter())
        .map(|source| RetryClockDeadlineV1 {
            root_occurrence_id: source.root_occurrence_id.clone(),
            due_at_ms: source.due_at_ms,
        })
        .collect();
    retry_deadlines.sort_by(|a, b| {
        (a.due_at_ms, &a.root_occurrence_id).cmp(&(b.due_at_ms, &b.root_occurrence_id))
    });
    AutomationDeliveryResultV1::ClockDeadlines {
        authority_id: id.clone(),
        authority_present: record.is_some(),
        active_lease: state.claim_blocked(id),
        retry_deadlines,
        deferred_at_ms: eligible.and_then(|row| row.deferred_occurrence_ms),
        cooldown_until_ms: eligible.and_then(|row| row.projection.cooldown_until_ms),
    }
}
