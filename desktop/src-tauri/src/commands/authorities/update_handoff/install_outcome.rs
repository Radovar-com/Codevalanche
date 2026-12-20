//! Audit records, the rollback baseline and reconciling what an install attempt did.

use super::*;

#[derive(Debug, Clone)]
pub struct AuditRecord {
    pub event: String,
    pub from_version: String,
    pub to_version: String,
    pub rollout_stage: String,
    pub reason: String,
    pub installer_path: String,
    pub updater_verification: Value,
    pub handoff_identity: Value,
    pub process_id: Option<u64>,
    pub occurred_at: String,
}

pub fn update_audit_sink() -> AuditSink {
    std::sync::Arc::new(|root, record| {
        update_receipts::append_audit_entry(
            root,
            update_receipts::AuditAppend {
                event: &record.event,
                from_version: &record.from_version,
                to_version: &record.to_version,
                rollout_stage: &record.rollout_stage,
                reason: &record.reason,
                installer_path: &record.installer_path,
                occurred_at: &record.occurred_at,
                updater_verification: record.updater_verification.clone(),
                handoff_identity: record.handoff_identity.clone(),
                process_id: record.process_id,
            },
        )
        .map(|_| ())
    })
}

pub fn system_handoff_clock() -> HandoffClock {
    std::sync::Arc::new(|| {
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned())
    })
}

pub(super) fn write_rollback_baseline(
    root: &Path,
    current_version: &str,
    target_version: &str,
    trusted: &TrustedSignerPins,
    recorded_at: &str,
) -> &'static str {
    let current = match resolve_staged_installer(root, current_version) {
        Ok(current) => current,
        Err(_) => return "rollback_previous_installer_not_staged",
    };
    if build_verification_job(&current, current_version, trusted).is_err() {
        return "rollback_previous_installer_not_staged";
    }
    let staging = staging_root(root);
    if fs::create_dir_all(&staging).is_err() {
        return "rollback_record_write_failed";
    }
    let target = staging.join(ROLLBACK_NAME);
    let temporary = staging.join(format!(".rollback-{}.tmp", uuid::Uuid::new_v4().simple()));
    let record = json!({
        "schema": ROLLBACK_SCHEMA,
        "previousVersion": current.version,
        "toVersion": target_version,
        "fileName": current.file_name,
        "sha512": current.sha512,
        "sizeBytes": current.size_bytes,
        "recordedAt": recorded_at,
    });
    let bytes = match serde_json::to_vec_pretty(&record) {
        Ok(mut bytes) => {
            bytes.push(b'\n');
            bytes
        }
        Err(_) => return "rollback_record_write_failed",
    };
    let wrote = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .and_then(|mut file| {
            use std::io::Write as _;
            file.write_all(&bytes).and_then(|()| file.sync_all())
        });
    if wrote.is_err() {
        let _ = fs::remove_file(&temporary);
        return "rollback_record_write_failed";
    }
    if target.exists() && (!is_regular_single_link(&target) || fs::remove_file(&target).is_err()) {
        let _ = fs::remove_file(&temporary);
        return "rollback_record_write_failed";
    }
    if fs::rename(&temporary, &target).is_err() {
        let _ = fs::remove_file(&temporary);
        return "rollback_record_write_failed";
    }
    "rollback_baseline_recorded"
}

pub fn reconcile_install_outcome(
    root: &Path,
    current_version: &str,
    audit: &AuditSink,
    clock: &HandoffClock,
) -> Value {
    if !is_version(current_version) {
        return json!({ "recorded": false, "reason": "current_version_unknown" });
    }
    let chain = match update_receipts::verify_chain(root) {
        Ok(chain) => chain,
        Err(_) => return json!({ "recorded": false, "reason": "no_audit_history" }),
    };
    let mut intent = None;
    for entry in chain.iter().rev() {
        if entry.event == "install_outcome" {
            return json!({ "recorded": false, "reason": "outcome_already_recorded" });
        }
        if entry.event == "installer_spawned" {
            intent = Some(entry);
            break;
        }
    }
    let Some(intent) = intent else {
        return json!({ "recorded": false, "reason": "no_install_intent" });
    };
    let succeeded = release_identity::is_running_release(current_version, &intent.to_version);
    let reason = if succeeded {
        format!("install_succeeded:running_{current_version}")
    } else {
        format!("install_version_mismatch:running_{current_version}")
    };
    let record = AuditRecord {
        event: "install_outcome".to_owned(),
        from_version: intent.from_version.clone(),
        to_version: intent.to_version.clone(),
        rollout_stage: intent.rollout_stage.clone(),
        reason,
        installer_path: String::new(),
        updater_verification: Value::Null,
        handoff_identity: Value::Null,
        process_id: None,
        occurred_at: clock(),
    };
    match audit(root, &record) {
        Ok(()) => json!({ "recorded": true, "succeeded": succeeded }),
        Err(_) => json!({ "recorded": false, "reason": "update_audit_write_failed" }),
    }
}
