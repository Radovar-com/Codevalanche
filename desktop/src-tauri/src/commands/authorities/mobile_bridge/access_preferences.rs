//! The phone access preference on disk: reading and writing the person's decision.

use super::*;

pub(crate) fn preferences_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join("mobile-bridge").join("settings.json")
}

/// The owner's transport decision.
///
/// Absent, unreadable, malformed, a non-boolean field, or a version this build
/// does not know all resolve to OFF. A version-1 document is the pre-Lot-2
/// format: it expressed no transport decision, and the listener it used to have
/// was started by the shell rather than chosen by anyone, so it does not become
/// consent here.
pub(crate) fn read_access_enabled(settings_path: &Path) -> bool {
    let decision = read_access_decision(settings_path);
    // A TRIAL IS NOT A DURABLE DECISION. `enable` with nothing paired records a
    // deadline beside the flag, and this reader — the one the launch consults —
    // refuses it: the owner said "let me try", and a window that closed or an app
    // that quit inside the trial must not come back as a standing transport.
    decision.enabled && decision.temporary_until_ms.is_none()
}

/// The owner's stored transport decision, trial marker included.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct StoredAccessDecision {
    pub(crate) enabled: bool,
    /// Epoch ms the trial window ends; `None` when the decision is durable.
    pub(crate) temporary_until_ms: Option<u64>,
}

pub(crate) fn read_access_decision(settings_path: &Path) -> StoredAccessDecision {
    let Ok(raw) = std::fs::read_to_string(settings_path) else {
        return StoredAccessDecision::default();
    };
    let Ok(Value::Object(document)) = serde_json::from_str::<Value>(&raw) else {
        return StoredAccessDecision::default();
    };
    if document.get("version").and_then(Value::as_u64) != Some(PREFERENCES_VERSION) {
        return StoredAccessDecision::default();
    }
    let enabled = document.get("mobileAccessEnabled") == Some(&Value::Bool(true));
    StoredAccessDecision {
        enabled,
        // A malformed or non-positive marker is read as ABSENT rather than as a
        // deadline in the past, which would be the same shape as "a trial that
        // already ran out" for a decision that may be perfectly durable.
        temporary_until_ms: document
            .get("mobileAccessTemporaryUntil")
            .and_then(Value::as_u64)
            .filter(|until| *until > 0 && enabled),
    }
}

/// Epoch milliseconds. The trial deadline is stored, compared across a restart
/// and shown in the card, so it is wall-clock time, not an `Instant`.
pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0)
}

/// Merge the transport decision into the stored document, atomically.
///
/// Every other key survives, including any field a newer or older build
/// persisted beside it. Returns false when nothing was
/// written, which leaves the previous stored decision in force.
#[cfg(test)]
pub(crate) fn write_access_enabled(settings_path: &Path, enabled: bool) -> bool {
    write_access_decision(settings_path, enabled, None)
}

/// The same atomic merge, with the trial deadline written beside the decision.
///
/// `temporary_until_ms` is `None` for every DURABLE decision, in both
/// directions: a disable clears the marker, and so does a trial that a pairing
/// made permanent. Leaving a stale marker behind would make the next launch
/// refuse a decision the owner did make.
pub(crate) fn write_access_decision(
    settings_path: &Path,
    enabled: bool,
    temporary_until_ms: Option<u64>,
) -> bool {
    let Ok(mut document) = mobile_bridge_document::read_document_for_update(settings_path) else {
        return false;
    };
    document.insert("version".to_owned(), json!(PREFERENCES_VERSION));
    document.insert("mobileAccessEnabled".to_owned(), json!(enabled));
    document.insert(
        "mobileAccessTemporaryUntil".to_owned(),
        match temporary_until_ms {
            Some(until) if enabled => json!(until),
            // Written as an explicit null rather than removed, so a reader can
            // tell "this build settled the question" from "this build had never
            // heard of it".
            _ => Value::Null,
        },
    );
    mobile_bridge_document::write_document_atomic(settings_path, &document).is_ok()
}
