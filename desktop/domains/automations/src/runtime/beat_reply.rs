//! What one beat of the scheduler answers, when it worked, was busy or failed.
use super::*;

impl AutomationDomain {
    /// Include pending and parked leases without opening the delivery store.
    pub fn has_session_work(&self) -> bool {
        self.delivery.session_busy()
    }

    pub fn tick(&self, c: &AdmittedContext, now: i64) -> Result<Value> {
        self.tick_report(c, now).map(reply::EncodedTick::into_value)
    }
    /// Another beat holds the gate: nothing was scanned.
    pub(super) fn busy_tick(&self, now: i64) -> Result<reply::EncodedTick> {
        Ok(reply::Tick {
            ok: reply::Flag, tick_at: iso(now)?, scanned: 0, considered: 0,
            fired: vec![], skipped: vec![], retried: vec![], interrupted: 0,
            running: self.delivery.read()?.leases().count(),
            busy: Some(reply::Flag), errors: None,
        }.encode())
    }
    /// What a failed beat leaves in the scheduler health: its code and, for a
    /// clock step back, when the authority accepts work again (D-R11-1).
    pub fn record_tick_error(&self, error: &DomainError, now: i64) {
        let mut row = json!({"code": error.code, "at": iso(now).unwrap_or_default()});
        if error.code == "clock_regressed" {
            if let Some(at) = self
                .delivery
                .read()
                .ok()
                .and_then(|state| iso(state.clock_high_water_ms).ok())
            {
                row["resumeAt"] = json!(at);
            }
        }
        if let Ok(mut health) = self.health.lock() {
            health["lastTickError"] = row;
        }
    }
    pub fn run_beat(&self, c: &AdmittedContext, now: i64) -> Result<Value> {
        self.beat_reply(c, now).map(|report| json!(report))
    }
    pub(crate) fn beat_reply(&self, c: &AdmittedContext, now: i64) -> Result<reply::Beat> {
        let tick = self.tick_report(c, now).inspect_err(|error| self.record_tick_error(error, now))?;
        let _ = self.beat.housekeeping(c);
        let archive = reply::Object(self.beat.reconcile_archive(c, now)?);
        Ok(reply::Beat { tick, archive })
    }
}
