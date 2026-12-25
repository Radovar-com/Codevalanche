//! Whether a lock that was seen may be taken back.
use super::*;
use crate::process_start::{is_another, own_fingerprint};

impl LockRecord {
    /// The record this process writes.
    pub(super) fn of(owner: LockOwner, heartbeat_ms: i64) -> Self {
        let process = own_fingerprint();
        Self { owner, heartbeat_ms, process }
    }

    /// Whether the holder that wrote this record still runs. A running process that got the dead
    /// holder's number is not the holder. An older version's record does not say which one it was:
    /// a running process with its number stays the holder.
    fn holder(&self) -> Liveness {
        match liveness(self.owner.pid) {
            Liveness::Alive if self.process.as_deref().is_some_and(|saved| is_another(self.owner.pid, saved)) => {
                Liveness::Dead
            }
            seen => seen,
        }
    }
}

impl Sighting {
    /// Whether reclamation may be *attempted* against this lock.
    ///
    /// Age is the first gate on platforms where rename cannot prove liveness:
    /// a heartbeat inside `lock_stale_ms` means the holder was running moments
    /// ago. A heartbeat in the future — a skewed clock, or a peer whose
    /// `now_ms` runs ahead of ours — is not age at all and never justifies a
    /// steal.
    ///
    /// Liveness is the second gate, and it is where the three-valued
    /// [`Liveness`] earns its existence:
    ///
    /// * `Alive` refuses, permanently. A process we can *prove* is running
    ///   keeps its lock no matter how long it has been quiet.
    /// * `Dead` permits. We proved the holder is gone.
    /// * `Unknown` on Windows permits the attempt immediately and decides
    ///   nothing. The decision moves to [`reclaim`], where the rename is
    ///   refused by the kernel while the holder lives and succeeds only once
    ///   its handles are closed — evidence, not a guess, and stronger than a
    ///   heartbeat quarantine. On platforms where an open file does not block
    ///   rename, `Unknown` still requires age.
    ///
    /// A record-less file (a crash between create and first write) has no pid
    /// to consult. Windows can again use the live handle's delete-sharing
    /// denial immediately; elsewhere age remains its only gate.
    pub(super) fn reclaimable(&self, now_ms: i64, limits: &FsLimits) -> bool {
        #[cfg(windows)]
        {
            match &self.record {
                Some(record) if record.holder() == Liveness::Unknown => return true,
                None => return true,
                _ => {}
            }
        }

        let Ok(age_ms) = u64::try_from(now_ms.saturating_sub(self.heartbeat_ms)) else {
            // The heartbeat is in the future: a clock skew, or a holder that
            // started after us. Never reclaim on the strength of that.
            return false;
        };
        if age_ms < limits.lock_stale_ms {
            return false;
        }
        match &self.record {
            Some(record) => record.holder() != Liveness::Alive,
            None => true,
        }
    }
}
