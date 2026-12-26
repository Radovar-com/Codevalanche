use crate::contract::{AuthorityProjectionV1, AuthorityRecordV1, AuthorityResult};
use crate::schedule::latest_due_occurrence;

/// An active edit retains a fresh slot; a new or paused task owes no old slot.
pub(crate) fn pending_schedule_on_edit(
    existing: &AuthorityRecordV1,
    projection: &AuthorityProjectionV1,
    now_ms: i64,
    fresh_window_ms: i64,
) -> AuthorityResult<(Option<i64>, Option<i64>)> {
    // A cooldown derived from settled history can first become visible
    // after a restart. It leaves the schedule intact. Preserve its newest
    // slot for the normal cooldown / misfire decision, even if stale.
    let cooldown_refresh = existing.projection.cooldown_until_ms != projection.cooldown_until_ms
        && *projection == AuthorityProjectionV1 {
            cooldown_until_ms: projection.cooldown_until_ms,
            fingerprint: projection.fingerprint.clone(),
            ..existing.projection.clone()
        };
    // Nobody edits a task by opening the app in another time zone: what came
    // due in the old zone meanwhile is still owed, for the same decision.
    let zone_moved = existing.projection.time_zone != projection.time_zone
        && *projection == AuthorityProjectionV1 {
            time_zone: projection.time_zone.clone(),
            cooldown_until_ms: projection.cooldown_until_ms,
            fingerprint: projection.fingerprint.clone(),
            ..existing.projection.clone()
        };
    let after = existing.scheduled_through_ms
        .unwrap_or(existing.projection.created_at_ms.saturating_sub(1));
    let due = if existing.active && projection.enabled {
        match &projection.schedule {
            Some(schedule) => match latest_due_occurrence(schedule, &projection.time_zone, after, now_ms)?
                .filter(|slot| cooldown_refresh || now_ms.saturating_sub(*slot) <= fresh_window_ms)
            {
                None if zone_moved => latest_due_occurrence(schedule, &existing.projection.time_zone, after, now_ms)?,
                fresh => fresh,
            },
            None => None,
        }
    } else {
        None
    };
    let owed = if projection.schedule.is_some() {
        match (existing.deferred_occurrence_ms, due) {
            (Some(owed), Some(fresh)) => Some(owed.max(fresh)),
            (owed, fresh) => owed.or(fresh),
        }
    } else {
        None
    };
    let through = due.map(|slot| existing.scheduled_through_ms.unwrap_or(slot).max(slot))
        .or(existing.scheduled_through_ms);
    Ok((through, owed))
}
