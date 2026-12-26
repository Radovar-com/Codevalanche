use super::{Context, Entry, Parts, Value};

impl Entry {
    pub(super) fn current_plan(&self, now: i64, epoch: u64) -> Option<Vec<Value>> {
        if !self.live || self.epoch != epoch || now < self.landed || self.full_refresh_due(now) {
            return None;
        }
        self.plan_rows.clone()
    }

    pub(super) fn retry_due(&self, now: i64) -> bool {
        self.retry.as_ref().is_some_and(|retry| now >= retry.due)
    }

    pub(super) fn full_refresh_due(&self, now: i64) -> bool {
        now - self.full_at >= 10 * 60_000
    }

    pub(super) fn matches_parts(&self, current: &Parts) -> bool {
        self.parts.as_ref().is_some_and(|old| {
            old.machine == current.machine && old.credentials == current.credentials
        })
    }

    #[cfg(feature = "qualification")]
    pub(super) fn reusable_claude_qualification(
        &self,
        authority_current: bool,
        epoch: u64,
        generation: &str,
        now: i64,
        current_parts: impl FnOnce() -> Parts,
    ) -> Option<&Value> {
        if !authority_current || !self.live || self.epoch != epoch
            || self.key != generation || now < self.landed
            || self.retry_due(now) || self.full_refresh_due(now)
        {
            return None;
        }
        let row = self.inventory["providers"].as_array()?.iter().find(|row| {
            row["providerId"] == "anthropic-cli" && row["cli"]["cliId"] == "claude"
        })?;
        self.matches_parts(&current_parts()).then(|| &row["cli"])
    }
}

pub(super) fn update_in_progress(ctx: &Context) -> bool {
    #[cfg(feature = "qualification")]
    {
        let gate = crate::qualification::UpdateLeaseGate::shared();
        return ["codex", "claude", "gemini", "kimi", "zcode"]
            .iter()
            .filter(|id| codevalanche_local_ai::qualification::cli(id))
            .any(|id| gate.active(ctx, id).unwrap_or(true));
    }
    #[cfg(not(feature = "qualification"))]
    {
        let _ = ctx;
        false
    }
}
