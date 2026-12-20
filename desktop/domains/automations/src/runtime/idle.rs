use super::*;

/// A pass holds the workspace lock. It may prove a definition unchanged
/// and idle from a single read, but must never grant a claim from a copy.
/// All edits, due work and retries still go through the live transaction.
pub(super) struct IdleSnapshot {
    state: AuthorityStateV1,
    definitions: Vec<Value>,
}

impl IdleSnapshot {
    pub(super) fn load(
        store: &AuthorityStore,
        guard: &WorkspaceGuard,
        definitions: &[Automation],
        now: i64,
    ) -> Option<Self> {
        if definitions.len() < 2 {
            return None;
        }
        let mut ids = HashSet::new();
        if definitions.iter().any(|a| !ids.insert(&a.id)) {
            return None;
        }
        // Poll must already have advanced the clock and reconciled expiry.
        // On any read failure use the normal per-automation error path.
        let state = store.read().ok()?;
        if state.clock_high_water_ms != now {
            return None;
        }
        let name = format!("native-definitions-{}.json", store.identity());
        let definitions = guard.read(&name).ok()?;
        Some(Self { state, definitions })
    }

    pub(super) fn idle(&self, p: &AuthorityProjectionV1, definition: &Value, now: i64) -> bool {
        let Some(record) = self.state.authorities.get(p.authority_id.as_str()) else {
            return false;
        };
        if record.projection != *p
            || record.active != p.enabled
            || !record.legacy_running_run_ids.is_empty()
            || !record.retry_sources.is_empty()
            || record.deferred_occurrence_ms.is_some()
            || !self
                .definitions
                .iter()
                .find(|r| {
                    r["authorityId"] == p.authority_id.as_str()
                        && r["definitionFingerprint"] == p.definition_fingerprint
                })
                .is_some_and(|r| r["definition"] == *definition)
        {
            return false;
        }
        if !p.enabled {
            return true;
        }
        let Some(schedule) = &p.schedule else {
            return true;
        };
        let Some(after) = record.scheduled_through_ms else {
            return false;
        };
        matches!(
            latest_due_occurrence(schedule, &p.time_zone, after, now),
            Ok(None)
        )
    }
}
