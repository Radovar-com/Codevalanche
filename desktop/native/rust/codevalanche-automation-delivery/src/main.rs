#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]

use std::ffi::OsString;
use std::io::{Read, Write};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use codevalanche_automation_delivery::{
    AuthorityDecisionV1, AuthorityError, AuthorityResult, AuthorityStore,
    AutomationDeliveryAuthority, AutomationDeliveryOperationV1, AutomationDeliveryRequestV1,
    AutomationDeliveryResponseV1, AutomationDeliveryResultV1, CompletionOutcomeV1, MAX_FRAME_BYTES,
    PROTOCOL_VERSION,
    DeliveryIdentityV1, DeliveryLeaseV1,
};

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => ExitCode::from(code),
    }
}

fn run() -> Result<(), u8> {
    let state_root = match parse_state_root(std::env::args_os().skip(1).collect()) {
        Ok(path) => path,
        Err(error) => {
            write_response(&AutomationDeliveryResponseV1::refusal(
                "unknown",
                error.code(),
            ));
            return Err(2);
        }
    };
    let request = match read_request() {
        Ok(request) => request,
        Err(error) => {
            write_response(&AutomationDeliveryResponseV1::refusal(
                "unknown",
                error.code(),
            ));
            return Err(2);
        }
    };
    let request_id = request.request_id.clone();
    if request.request_id.trim().is_empty() || request.request_id.len() > 128 {
        write_response(&AutomationDeliveryResponseV1::refusal(
            "unknown",
            "request_id_invalid",
        ));
        return Err(2);
    }
    if request.protocol_version != PROTOCOL_VERSION {
        write_response(&AutomationDeliveryResponseV1::refusal(
            request_id,
            "protocol_version_unsupported",
        ));
        return Err(2);
    }
    let store = match AuthorityStore::open(&state_root) {
        Ok(store) => store,
        Err(error) => {
            write_response(&AutomationDeliveryResponseV1::refusal(
                request_id,
                error.code(),
            ));
            return Err(2);
        }
    };
    let response = match apply_operation(&store, request.operation, current_time_ms) {
        Ok(result) => AutomationDeliveryResponseV1::result(request_id, result),
        Err(error) => AutomationDeliveryResponseV1::refusal_for(request_id, &error),
    };
    write_response(&response);
    Ok(())
}

fn parse_state_root(arguments: Vec<OsString>) -> AuthorityResult<PathBuf> {
    let [flag, root] = arguments.as_slice() else {
        return Err(AuthorityError::new(
            "state_root_invalid",
            "expected exactly --state-root <absolute path>",
        ));
    };
    if flag != "--state-root" {
        return Err(AuthorityError::new(
            "state_root_invalid",
            "expected exactly --state-root <absolute path>",
        ));
    }
    let root = PathBuf::from(root);
    if !root.is_absolute() {
        return Err(AuthorityError::new(
            "state_root_invalid",
            "state root must be an absolute launch argument",
        ));
    }
    Ok(root)
}

fn read_request() -> AuthorityResult<AutomationDeliveryRequestV1> {
    let mut bytes = Vec::with_capacity(MAX_FRAME_BYTES.min(4_096));
    std::io::stdin()
        .take((MAX_FRAME_BYTES + 2) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| AuthorityError::new("frame_read_failed", error.to_string()))?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(AuthorityError::new(
            "frame_oversize",
            "request exceeds 64 KiB",
        ));
    }
    if !bytes.ends_with(b"\n") {
        return Err(AuthorityError::new(
            "frame_malformed",
            "request must be one newline-terminated NDJSON frame",
        ));
    }
    bytes.pop();
    if bytes.ends_with(b"\r") {
        bytes.pop();
    }
    if bytes.is_empty() || bytes.contains(&b'\n') || bytes.contains(&b'\r') {
        return Err(AuthorityError::new(
            "frame_malformed",
            "exactly one NDJSON request is permitted",
        ));
    }
    serde_json::from_slice(&bytes)
        .map_err(|error| AuthorityError::new("frame_malformed", error.to_string()))
}

fn apply_operation(
    store: &AuthorityStore,
    operation: AutomationDeliveryOperationV1,
    clock: impl Fn() -> AuthorityResult<i64>,
) -> AuthorityResult<AutomationDeliveryResultV1> {
    match operation {
        AutomationDeliveryOperationV1::UpsertAuthority {
            mode,
            projection,
            legacy_running_run_ids,
        } => {
            let authority_id = projection.authority_id.clone();
            mutate(store, |authority| {
                let now_ms = clock()?;
                let activation_required = authority.upsert_authority(projection, mode, now_ms)?;
                authority.set_legacy_running_run_ids(&authority_id, legacy_running_run_ids)?;
                Ok(AutomationDeliveryResultV1::AuthorityUpserted {
                    authority_id,
                    activation_required,
                })
            })
        }
        AutomationDeliveryOperationV1::ActivateAuthority {
            authority_id,
            fingerprint,
            reconciled_legacy_run_ids,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            authority.activate_authority(
                &authority_id,
                fingerprint,
                &reconciled_legacy_run_ids,
                now_ms,
            )?;
            Ok(AutomationDeliveryResultV1::AuthorityActivated { authority_id })
        }),
        AutomationDeliveryOperationV1::DisableAuthority {
            authority_id,
            fingerprint,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            authority.disable_authority(&authority_id, &fingerprint, now_ms)?;
            Ok(AutomationDeliveryResultV1::AuthorityDisabled { authority_id })
        }),
        AutomationDeliveryOperationV1::RetireAuthority {
            authority_id,
            fingerprint,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            let dropped_projections =
                authority.retire_authority(&authority_id, &fingerprint, now_ms)?;
            Ok(AutomationDeliveryResultV1::AuthorityRetired {
                authority_id,
                dropped_projections,
            })
        }),
        AutomationDeliveryOperationV1::ClaimDue {
            authority_id,
            fingerprint,
            lease_owner_id,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            match authority.claim_due(&authority_id, &fingerprint, &lease_owner_id, now_ms)? {
                AuthorityDecisionV1::Leased(lease) => {
                    Ok(AutomationDeliveryResultV1::DeliveryClaimed { lease })
                }
                AuthorityDecisionV1::Skipped(skipped) => {
                    Ok(AutomationDeliveryResultV1::OccurrenceSkipped {
                        authority_id: skipped.authority_id,
                        scheduled_for_ms: skipped.scheduled_for_ms,
                        skip_reason: skipped.skip_reason,
                    })
                }
                AuthorityDecisionV1::NoDue => {
                    Ok(AutomationDeliveryResultV1::NoDue { authority_id })
                }
            }
        }),
        AutomationDeliveryOperationV1::ClaimManual {
            authority_id,
            fingerprint,
            lease_owner_id,
            manual_of_run_id,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            let lease = authority.claim_manual(
                &authority_id,
                &fingerprint,
                &lease_owner_id,
                manual_of_run_id,
                now_ms,
            )?;
            Ok(AutomationDeliveryResultV1::DeliveryClaimed { lease })
        }),
        AutomationDeliveryOperationV1::Heartbeat {
            authority_id,
            claim_id,
            lease_owner_id,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            let lease = authority.heartbeat(&authority_id, &claim_id, &lease_owner_id, now_ms)?;
            Ok(AutomationDeliveryResultV1::HeartbeatAccepted { lease })
        }),
        AutomationDeliveryOperationV1::Complete {
            authority_id,
            claim_id,
            lease_owner_id,
            outcome,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            let receipt = authority.complete(
                &authority_id,
                &claim_id,
                &lease_owner_id,
                outcome.clone(),
                now_ms,
            )?;
            Ok(AutomationDeliveryResultV1::DeliveryCompleted {
                authority_id,
                delivery_id: receipt.lease.delivery_id,
                outcome,
                retry_scheduled_for_ms: receipt.retry_scheduled_for_ms,
            })
        }),
        AutomationDeliveryOperationV1::Cancel {
            authority_id,
            claim_id,
            lease_owner_id,
        } => mutate(store, |authority| {
            let now_ms = clock()?;
            let receipt = authority.cancel(&authority_id, &claim_id, &lease_owner_id, now_ms)?;
            Ok(AutomationDeliveryResultV1::DeliveryCompleted {
                authority_id,
                delivery_id: receipt.lease.delivery_id,
                outcome: CompletionOutcomeV1::Canceled,
                retry_scheduled_for_ms: receipt.retry_scheduled_for_ms,
            })
        }),
        AutomationDeliveryOperationV1::ReconcileExpired => mutate(store, |authority| {
            let now_ms = clock()?;
            let receipt = authority.reconcile_expired(now_ms)?;
            Ok(AutomationDeliveryResultV1::Reconciled {
                expired: receipt.expired,
                retry_expired: receipt.retry_expired,
            })
        }),
        AutomationDeliveryOperationV1::PeekProjection { workspace_root_digests } => {
            if let Some(digests) = &workspace_root_digests {
                if digests.len() > 1024 || digests.iter().any(|digest| digest.len() != 64
                    || !digest.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))) {
                    return Err(AuthorityError::new("workspace_digest_invalid", "peek scope must contain bounded workspace digests"));
                }
            }
            clock()?;
            let state = store.read()?;
            Ok(AutomationDeliveryResultV1::ProjectionPeeked {
                projection: state.projections.iter().find(|event| workspace_root_digests.as_ref().is_none_or(|digests|
                    digests.iter().any(|digest| event.authority_id.as_str().starts_with(&format!("adv1:{digest}:"))))).cloned(),
            })
        }
        AutomationDeliveryOperationV1::AckProjection { projection_id } => {
            mutate(store, |authority| {
                let now_ms = clock()?;
                authority.acknowledge_projection(&projection_id, now_ms)?;
                Ok(AutomationDeliveryResultV1::ProjectionAcknowledged { projection_id })
            })
        }
        AutomationDeliveryOperationV1::ClockDeadlines { authority_id } => {
            let state = store.read()?;
            Ok(codevalanche_automation_delivery::read_clock_deadlines(&state, &authority_id))
        }
        AutomationDeliveryOperationV1::Snapshot => {
            clock()?;
            let state = store.read()?;
            let retry_source_count = state
                .authorities
                .values()
                .map(|record| record.retry_sources.len())
                .sum();
            Ok(AutomationDeliveryResultV1::AuthoritySnapshot {
                authority_count: state.authorities.len(),
                active_delivery_id: state.active.map(|lease| lease.delivery_id),
                retry_source_count,
                unacked_projection_count: state.projections.len(),
                clock_high_water_ms: state.clock_high_water_ms,
            })
        }
        AutomationDeliveryOperationV1::RunReferences { authority_id, run_ids } => {
            if run_ids.len() > 256 || run_ids.iter().any(|id|
                id.is_empty() || id.len() > 160 || id.trim() != id || id.chars().any(char::is_control)) {
                return Err(AuthorityError::new("run_reference_candidates_invalid", "reference query requires at most 256 bounded run identifiers"));
            }
            clock()?;
            let state = store.read()?;
            let mut referenced = BTreeSet::new();
            if let Some(active) = state.active.as_ref().filter(|lease| lease.authority_id == authority_id) {
                collect_lease_run_references(active, &mut referenced);
            }
            if let Some(record) = state.authorities.get(authority_id.as_str()) {
                referenced.extend(record.retry_sources.iter().map(|source| source.source_run_id.clone()));
            }
            for event in state.projections.iter().filter(|event| event.authority_id == authority_id) {
                referenced.extend(event.run_id.iter().cloned());
                if let Some(lease) = event.lease.as_ref() { collect_lease_run_references(lease, &mut referenced); }
            }
            let candidates: BTreeSet<_> = run_ids.into_iter().collect();
            Ok(AutomationDeliveryResultV1::RunReferences { authority_id: authority_id.clone(),
                state_epoch: state.state_epoch.clone(),
                authority_present: state.authorities.contains_key(authority_id.as_str()),
                referenced_run_ids: candidates.intersection(&referenced).cloned().collect() })
        }
        AutomationDeliveryOperationV1::DefinitionReferences { authority_id, definition_fingerprints } => {
            if definition_fingerprints.len() > 256 || definition_fingerprints.iter().any(|value|
                value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))) {
                return Err(AuthorityError::new("definition_fingerprint_invalid", "reference query must contain at most 256 SHA-256 candidates"));
            }
            clock()?;
            let state = store.read()?;
            let record = state.authorities.get(authority_id.as_str());
            let mut referenced = BTreeSet::new();
            if let Some(active) = state.active.as_ref().filter(|lease| lease.authority_id == authority_id) {
                referenced.insert(active.definition_fingerprint.clone());
            }
            if let Some(record) = record {
                referenced.extend(record.retry_sources.iter().map(|source| source.definition_fingerprint.clone()));
            }
            referenced.extend(state.projections.iter().filter(|event| event.authority_id == authority_id)
                .filter_map(|event| event.lease.as_ref().map(|lease| lease.definition_fingerprint.clone())));
            let candidates: BTreeSet<_> = definition_fingerprints.into_iter().collect();
            Ok(AutomationDeliveryResultV1::DefinitionReferences {
                authority_id,
                store_id: store.identity(),
                current_revision: record.map(|record| record.projection.revision),
                current_definition_fingerprint: record.map(|record| record.projection.definition_fingerprint.clone()),
                referenced_fingerprints: candidates.intersection(&referenced).cloned().collect(),
            })
        }
    }
}

fn mutate<T>(
    store: &AuthorityStore,
    action: impl FnOnce(&mut AutomationDeliveryAuthority) -> AuthorityResult<T>,
) -> AuthorityResult<T> {
    store.transact(|state| {
        let mut authority = AutomationDeliveryAuthority::new(state.clone());
        let result = action(&mut authority)?;
        *state = authority.into_state();
        Ok(result)
    })
}

fn collect_lease_run_references(lease: &DeliveryLeaseV1, referenced: &mut BTreeSet<String>) {
    referenced.insert(lease.run_id.clone());
    match &lease.identity {
        DeliveryIdentityV1::Retry { source_run_id, .. } => { referenced.insert(source_run_id.clone()); }
        DeliveryIdentityV1::Manual { manual_of_run_id, .. } => { referenced.extend(manual_of_run_id.iter().cloned()); }
        _ => {}
    }
}

fn current_time_ms() -> AuthorityResult<i64> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| AuthorityError::new("clock_invalid", error.to_string()))?
        .as_millis();
    i64::try_from(millis)
        .map_err(|_| AuthorityError::new("clock_invalid", "system clock exceeds i64"))
}

fn write_response(response: &AutomationDeliveryResponseV1) {
    let mut stdout = std::io::stdout().lock();
    if serde_json::to_writer(&mut stdout, response).is_ok() {
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutation_samples_the_clock_after_acquiring_the_store_lock() {
        let root = std::env::temp_dir().join(format!(
            "automation-transaction-clock-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let store = AuthorityStore::open(&root).unwrap();
        let request: AutomationDeliveryRequestV1 = serde_json::from_value(serde_json::json!({
            "protocolVersion": 1,
            "requestId": "clock-custody",
            "operation": {
                "type": "upsert_authority", "mode": "disabled",
                "projection": {
                    "authorityId": format!("adv1:{}:atm_clock", "b".repeat(64)),
                    "automationId": "atm_clock", "workspaceRootDigest": "b".repeat(64),
                    "revision": 1, "fingerprint": "f".repeat(64), "createdAtMs": 0,
                    "enabled": true, "timeZone": "UTC", "schedule": null,
                    "misfirePolicy": "skip",
                    "retryPolicy": {"strategy":"none","maxAttempts":1,"baseDelayMs":1000,"maxDelayMs":1000,"retryCanceled":false},
                    "cooldownUntilMs": null, "definitionFingerprint": "d".repeat(64)
                }, "legacyRunningRunIds": []
            }
        })).unwrap();
        let result = apply_operation(&store, request.operation, || {
            let marker = if cfg!(windows) { "authority-v1.lock" } else { "authority-v1.exclusive" };
            if !root.join(marker).exists() {
                // A competing transaction commits while this request still owns no lock.
                store.transact(|state| { state.clock_high_water_ms = 124; Ok(()) })?;
                return Ok(123);
            }
            Ok(125)
        });
        assert!(matches!(result, Ok(AutomationDeliveryResultV1::AuthorityUpserted { .. })), "{result:?}");
        assert_eq!(store.read().unwrap().clock_high_water_ms, 125);
        std::fs::remove_dir_all(&root).unwrap();
    }

}
