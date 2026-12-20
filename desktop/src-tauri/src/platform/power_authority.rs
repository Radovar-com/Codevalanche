//! Native power callback glue, private to the incumbent power authority.
use super::{null_event_sink, PowerAuthorityImpl};
use serde_json::json;
use std::time::Duration;

impl PowerAuthorityImpl {
    /// How many activity claims are outstanding right now.
    ///
    /// Read by the suspend detector so a `sleepInterruption` frame can say what
    /// was in flight when the machine went away (item 13). Expiry happens on
    /// read, so this can never report a lease that has already lapsed.
    pub fn active_task_count(&self) -> usize {
        self.activity_snapshot(Self::now_ms()).active_task_count
    }

    /// Native OS callbacks use the latest reconciled/sample count without
    /// waiting on backend or activity locks while the OS awaits a sleep ack.
    pub fn observed_active_task_count(&self) -> usize {
        self.observed_active_tasks.load(std::sync::atomic::Ordering::Acquire)
    }

    /// Native sleep notifications share the resident host's recovery ledger.
    /// The ordered journal worker waits for ordinary host exchanges, retaining
    /// startup recovery and subsequent notes in order. Its callers keep their
    /// own fixed acknowledgement budget; this never requests a power hold.
    pub fn note_native_power_event(&self, action: crate::platform::power::JournalAction) -> bool {
        use crate::platform::power::JournalAction;
        let Ok(mut host) = self.host.lock() else { return false; };
        let original_timeout = host.timeout;
        host.timeout = original_timeout.min(Duration::from_secs(2));
        let quiet = null_event_sink();
        let outcome = (|| {
            match action {
                JournalAction::Recover => {
                    let frame = host.send(json!({"type":"reconcile-durable"}), &self.config.event_sink)?;
                    if frame.get("type") == Some(&json!("refusal")) { return Err("recovery_record_unconfirmed"); }
                }
                JournalAction::Suspend { at_ms, active_tasks } => {
                    let count = u32::try_from(active_tasks).map_err(|_| "active_task_count_overflow")?;
                    let frame = host.send(json!({"type":"note-suspend-with-activity","atMs":at_ms,"activeTaskCount":count}), &quiet)?;
                    if frame.get("type") != Some(&json!("status")) { return Err("suspend_record_unconfirmed"); }
                }
                JournalAction::Resume { at_ms } => {
                    let frame = host.send(json!({"type":"note-resume-durable","atMs":at_ms}), &quiet)?;
                    if frame.get("type") != Some(&json!("status")) { return Err("resume_record_unconfirmed"); }
                    // The detector emits the deduplicated in-memory event.
                    // Clear the recovered ledger record without emitting it twice.
                    let frame = host.send(json!({"type":"reconcile-durable"}), &quiet)?;
                    if frame.get("type") == Some(&json!("refusal")) { return Err("recovery_record_unconfirmed"); }
                }
                JournalAction::Cancel => {
                    let frame = host.send(json!({"type":"reconcile-durable"}), &quiet)?;
                    if frame.get("type") == Some(&json!("refusal")) { return Err("cancel_record_unconfirmed"); }
                }
            }
            Ok::<(), &'static str>(())
        })();
        host.timeout = original_timeout;
        outcome.is_ok()
    }

}
