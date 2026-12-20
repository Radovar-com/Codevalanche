//! #81 (owner, 11 Oct 2026): A PARKED RUN.
//!
//! A Claude run that kept its process for the background work it still runs
//! (F3, a preview server) is over: its journal, projection and cleanup were
//! verified exactly as any other run's settlement. Only its idle process lives
//! on, for a later turn of the conversation to write into. That operation used
//! to stay `Executing` until the process closed, so a quiet conversation kept
//! the machine awake, an update's freeze never drained, and a new sidecar found
//! it `Unknown` and refused every new run until reconciliation.
//!
//! Its verified settlement now PARKS it: the evidence is kept (a replay answers
//! the same), and it is neither work nor a claim. When the process closes, the
//! same settlement releases it. When a restart or an update needs the process
//! gone, the shell ends it as a Stop would (`update_backend_parked.rs`) and the
//! operation is released with the settlement it already carries.
use super::*;

/// No longer work: released, or parked with its settlement verified.
pub(super) fn settled(phase: OperationPhase) -> bool { matches!(phase, OperationPhase::Released | OperationPhase::Parked) }

/// A generation change leaves every live operation `Unknown` and cancelled, as
/// before; a parked one stays parked (its run is settled), cancelled for input.
pub(super) fn orphan_live_work(records: &mut BTreeMap<(String, String), OperationRecord>) {
    for record in records.values_mut().filter(|r| r.phase != OperationPhase::Released) {
        if record.phase != OperationPhase::Parked { record.phase = OperationPhase::Unknown; }
        record.native_cancelled.store(true, Ordering::Release);
    }
}

/// A current run's verified settlement that finds its kept process alive (or
/// its output unread) parks the operation instead of refusing; `None` otherwise.
pub(super) fn park(record: &mut OperationRecord, digest: &str, recovery: bool) -> Option<(Value, bool)> {
    if recovery || !matches!(record.phase, OperationPhase::Releasing | OperationPhase::Parked)
        || !record.native_process.as_ref().is_some_and(|child| !child.physical_settled()) {
        return None;
    }
    let changed = record.phase != OperationPhase::Parked;
    record.phase = OperationPhase::Parked;
    record.recovery_digest = Some(digest.to_owned());
    Some((json!({"ok":true,"generation":record.generation,"operationId":record.operation_id,"phase":"parked"}), changed))
}

impl BackendOperations {
    /// The kept processes of parked runs not yet physically settled: all of
    /// them, or only those a replaced sidecar generation left behind.
    pub(crate) fn parked_processes(&self, all: bool) -> Vec<Arc<BackendOwnedProcess>> {
        self.records.values()
            .filter(|r| r.phase == OperationPhase::Parked && (all || self.generation.as_deref() != Some(r.generation.as_str())))
            .filter_map(|r| r.native_process.clone()).filter(|child| !child.physical_settled()).collect()
    }

    /// Releases every parked run whose process is gone and read, with the
    /// settlement it parked with; a later replay of it answers `released`.
    pub(crate) fn release_settled_parked(&mut self) -> bool {
        let keys: Vec<_> = self.records.iter()
            .filter(|(_, r)| r.phase == OperationPhase::Parked && r.native_process.as_ref().is_none_or(|child| child.physical_settled()))
            .map(|(key, _)| key.clone()).collect();
        for key in &keys {
            let record = self.records.get_mut(key).expect("listed parked operation");
            let response = json!({"ok":true,"generation":record.generation,"operationId":record.operation_id,"phase":"released",
                "discardedRetiredOutput":record.native_process.as_ref().is_some_and(|child| child.retired_output_discarded())});
            record.phase = OperationPhase::Released;
            self.retire_released(key, Some(response));
        }
        !keys.is_empty()
    }
}
