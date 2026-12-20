use crate::authority::AutomationDeliveryAuthority;
use crate::contract::{AuthorityError, AuthorityIdV1, AuthorityResult};

impl AutomationDeliveryAuthority {
    /// Removes an authority whose definition no longer exists (#101). A disabled
    /// record would stay in the file forever, so the entry goes, together with
    /// its unacknowledged events (they reference it) and its retry sources (they
    /// live in it). A delivery in flight must finish first: its lease names the
    /// authority and its completion needs the record. Returns how many
    /// unacknowledged events went with it.
    pub fn retire_authority(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
        now_ms: i64,
    ) -> AuthorityResult<usize> {
        let state = self.state();
        if now_ms < state.clock_high_water_ms {
            return Err(AuthorityError::clock_regressed(state.clock_high_water_ms));
        }
        let record = state.authorities.get(authority_id.as_str()).ok_or_else(|| {
            AuthorityError::new(
                "authority_not_found",
                "authority source is unavailable and cannot be reconstructed",
            )
        })?;
        if record.projection.fingerprint != fingerprint {
            return Err(AuthorityError::new(
                "projection_fingerprint_mismatch",
                "stored authority projection and caller fingerprint differ",
            ));
        }
        if state
            .active
            .as_ref()
            .is_some_and(|lease| &lease.authority_id == authority_id)
        {
            return Err(AuthorityError::new(
                "active_lease_exists",
                "a leased delivery must finish before its authority is retired",
            ));
        }
        let mut next = state.clone();
        next.projections
            .retain(|event| &event.authority_id != authority_id);
        let dropped = state.projections.len() - next.projections.len();
        next.authorities.remove(authority_id.as_str());
        next.clock_high_water_ms = next.clock_high_water_ms.max(now_ms);
        *self = AutomationDeliveryAuthority::new(next);
        Ok(dropped)
    }
}
