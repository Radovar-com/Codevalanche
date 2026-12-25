//! Scheduled renewal uses the current lease and publishes only a definitive refusal.

use super::{
    definitive_renewal_refusal, unix_now_ms, CancellationToken, ProductionAccountAuthBackend,
};
use serde_json::Value;

impl ProductionAccountAuthBackend {
    pub(super) fn renew_stored_session(&self, due: Option<u64>) -> Result<Option<Value>, String> {
        let token = CancellationToken::new();
        let Some(lease) = self.begin_renewal(due, &token, false, &mut |_| {})? else { return Ok(None); };
        let observer = self.renewal_observer.lock().ok().and_then(|slot| slot.clone());
        let watched = observer.and_then(|observer| {
            let generation = observer.watch(&lease.stored.identity_snapshot)?;
            Some((observer, generation))
        });
        let result = self.run_renewal(&lease, &token, true, false);
        if let Err(reason) = &result {
            let mutation = self.mutation.lock().map_err(|_| "credential_store_unavailable".to_owned())?;
            if Self::lease_current(&mutation, &lease, &token) {
                let ended = reason == "invalid_grant" || definitive_renewal_refusal(reason);
                *self.refresh_at.lock().map_err(|_| "credential_store_unavailable".to_owned())? =
                    (!ended).then(|| unix_now_ms() + 60_000);
                drop(mutation);
                if ended {
                    if let Some((observer, generation)) = watched {
                        observer.refused(generation, reason);
                    }
                }
            }
        }
        result.map(Some)
    }

    /// Claim one renewal under the mutation lock; remote calls run under its
    /// lease so every other renewal skips this expiry while Guest can withdraw.
    pub(super) fn renew_if_due(&self, now_ms: u64) -> bool {
        // Advance only a scheduled renewal. Guest and logout own an empty slot.
        if let Ok(mut deadline) = self.refresh_at.lock() {
            if deadline.is_some_and(|at| at > now_ms) && self.broker.take_session_loss() {
                *deadline = Some(now_ms);
            }
        }
        !matches!(self.renew_stored_session(Some(now_ms)), Ok(None))
    }
}
