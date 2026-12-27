use std::fs;
use std::path::{Path, PathBuf};

use codevalanche_automation_delivery::{
    AuthorityIdV1, AuthorityProjectionV1, AuthorityStore, AutomationDeliveryAuthority,
    CompletionOutcomeV1, MisfirePolicyV1, RetryPolicyV1, RetryStrategyV1, UpsertModeV1,
};
use serde_json::Value;

fn temp_root() -> PathBuf {
    // Two tests can ask in the same tick of the clock.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let root = std::env::temp_dir().join(format!(
        "codevalanche-automation-delivery-crash-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    fs::create_dir_all(&root).unwrap();
    root
}

fn semantic_projection(id: &AuthorityIdV1, retry: RetryStrategyV1) -> AuthorityProjectionV1 {
    AuthorityProjectionV1 {
        authority_id: id.clone(),
        automation_id: "atm_semantic".into(),
        workspace_root_digest: "e".repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: 0,
        enabled: true,
        time_zone: "UTC".into(),
        schedule: None,
        misfire_policy: MisfirePolicyV1::Skip,
        retry_policy: RetryPolicyV1 {
            max_attempts: if retry == RetryStrategyV1::None { 1 } else { 3 },
            strategy: retry,
            base_delay_ms: 1_000,
            max_delay_ms: 1_000,
            retry_canceled: false,
        },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    }
}

fn seed_semantic_state(root: &Path, leave_active: bool) -> AuthorityIdV1 {
    let store = AuthorityStore::open(root).unwrap();
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_semantic", "e".repeat(64))).unwrap();
    store
        .transact(|state| {
            let mut authority = AutomationDeliveryAuthority::new(state.clone());
            authority.upsert_authority(
                semantic_projection(
                    &id,
                    if leave_active {
                        RetryStrategyV1::None
                    } else {
                        RetryStrategyV1::Fixed
                    },
                ),
                UpsertModeV1::Disabled,
                1,
            )?;
            authority.activate_authority(&id, "f".repeat(64), &[], 2)?;
            let lease = authority.claim_manual(&id, &"f".repeat(64), "owner", None, 3)?;
            if !leave_active {
                authority.complete(
                    &id,
                    &lease.claim_id,
                    "owner",
                    CompletionOutcomeV1::Failed,
                    4,
                )?;
            }
            *state = authority.into_state();
            Ok(())
        })
        .unwrap();
    id
}

fn seed_active_retry_state(root: &Path) -> AuthorityIdV1 {
    let id = seed_semantic_state(root, false);
    let store = AuthorityStore::open(root).unwrap();
    store
        .transact(|state| {
            let mut authority = AutomationDeliveryAuthority::new(state.clone());
            authority.claim_due(&id, &"f".repeat(64), "retry-owner", 1_004)?;
            *state = authority.into_state();
            Ok(())
        })
        .unwrap();
    id
}

fn mutate_state(root: &Path, mutation: impl FnOnce(&mut Value)) {
    let path = root.join("authority-v1.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    mutation(&mut state);
    fs::write(path, serde_json::to_vec(&state).unwrap()).unwrap();
}

#[test]
fn committed_claim_reopens_as_unexpired_then_expires_once_after_process_loss() {
    let root = temp_root();
    let store = AuthorityStore::open(&root).expect("store");
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_crash", "c".repeat(64))).unwrap();
    let projection = AuthorityProjectionV1 {
        authority_id: id.clone(),
        automation_id: "atm_crash".into(),
        workspace_root_digest: "c".repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: 0,
        enabled: true,
        time_zone: "UTC".into(),
        schedule: None,
        misfire_policy: MisfirePolicyV1::Skip,
        retry_policy: RetryPolicyV1 {
            strategy: RetryStrategyV1::None,
            max_attempts: 1,
            base_delay_ms: 1_000,
            max_delay_ms: 1_000,
            retry_canceled: false,
        },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    };
    store
        .transact(|state| {
            let mut authority = AutomationDeliveryAuthority::new(state.clone());
            authority.upsert_authority(projection, UpsertModeV1::Disabled, 1)?;
            authority.activate_authority(&id, "f".repeat(64), &[], 2)?;
            authority.claim_manual(&id, &"f".repeat(64), "owner-dead", None, 3)?;
            *state = authority.into_state();
            Ok(())
        })
        .unwrap();

    let reopened = store.read().unwrap();
    assert_eq!(
        reopened.active.as_ref().unwrap().lease_owner_id,
        "owner-dead"
    );
    store
        .transact(|state| {
            let mut authority = AutomationDeliveryAuthority::new(state.clone());
            assert_eq!(authority.reconcile_expired(60_004)?.expired, 1);
            *state = authority.into_state();
            Ok(())
        })
        .unwrap();
    let settled = store.read().unwrap();
    assert!(settled.active.is_none());
    assert_eq!(
        settled
            .projections
            .iter()
            .filter(|projection| projection.completion_source.as_deref() == Some("lease_expiry"))
            .count(),
        1
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn corrupt_state_refuses_instead_of_resetting_to_empty() {
    let root = temp_root();
    fs::write(root.join("authority-v1.json"), b"{not-json").unwrap();
    let store = AuthorityStore::open(&root).unwrap();
    let error = store.read().expect_err("corrupt state must fail closed");
    assert_eq!(error.code(), "state_corrupt");
    assert_eq!(
        fs::read(root.join("authority-v1.json")).unwrap(),
        b"{not-json"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn valid_json_with_semantically_impossible_retry_lease_or_projection_fails_closed() {
    let retry_root = temp_root();
    let retry_id = seed_semantic_state(&retry_root, false);
    mutate_state(&retry_root, |state| {
        state["authorities"][retry_id.as_str()]["retrySources"][0]["nextAttempt"] = 0.into();
    });

    let lease_root = temp_root();
    seed_semantic_state(&lease_root, true);
    mutate_state(&lease_root, |state| {
        state["active"]["identity"]["authorityId"] =
            format!("adv1:{}:other", "a".repeat(64)).into();
    });

    let projection_root = temp_root();
    seed_semantic_state(&projection_root, true);
    mutate_state(&projection_root, |state| {
        state["projections"][0]["kind"] = "delivery_terminal".into();
    });

    let observed: Vec<Option<String>> = [&retry_root, &lease_root, &projection_root]
        .into_iter()
        .map(|root| {
            AuthorityStore::open(root)
                .unwrap()
                .read()
                .err()
                .map(|error| error.code().to_owned())
        })
        .collect();
    assert_eq!(
        observed,
        vec![
            Some("state_corrupt".into()),
            Some("state_corrupt".into()),
            Some("state_corrupt".into()),
        ]
    );
    for root in [retry_root, lease_root, projection_root] {
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn leading_zero_retry_source_aliases_fail_closed() {
    let root = temp_root();
    let authority_id = seed_semantic_state(&root, false);
    mutate_state(&root, |state| {
        let source = &mut state["authorities"][authority_id.as_str()]["retrySources"][0];
        for field in ["sourceDeliveryId", "sourceRunId"] {
            let value = source[field].as_str().unwrap();
            let (prefix, suffix) = value.rsplit_once('_').unwrap();
            source[field] = format!("{prefix}_0{suffix}").into();
        }
        let root_occurrence_id = source["rootOccurrenceId"].as_str().unwrap();
        let (prefix, suffix) = root_occurrence_id.rsplit_once(':').unwrap();
        source["rootOccurrenceId"] = format!("{prefix}:0{suffix}").into();
    });

    let error = AuthorityStore::open(&root)
        .unwrap()
        .read()
        .expect_err("numeric aliases must fail closed");
    assert_eq!(error.code(), "state_corrupt");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn claimed_projection_lease_coherence_and_closed_lease_presence_fail_closed() {
    let mismatch_root = temp_root();
    seed_active_retry_state(&mismatch_root);
    mutate_state(&mismatch_root, |state| {
        let epoch = state["stateEpoch"].as_str().unwrap().to_owned();
        let lease = &mut state["projections"][0]["lease"];
        lease["claimId"] = format!("{epoch}:2").into();
        lease["deliveryId"] = format!("adelv1_{epoch}_2").into();
        lease["runId"] = format!("arun_native_{epoch}_2").into();
    });

    let terminal_root = temp_root();
    seed_semantic_state(&terminal_root, false);
    mutate_state(&terminal_root, |state| {
        state["projections"][1]["lease"] = state["projections"][0]["lease"].clone();
    });

    for root in [&mismatch_root, &terminal_root] {
        let error = AuthorityStore::open(root)
            .unwrap()
            .read()
            .expect_err("projection lease corruption must fail closed");
        assert_eq!(error.code(), "state_corrupt");
    }
    for root in [mismatch_root, terminal_root] {
        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn captured_definition_and_retry_source_run_corruption_fail_closed() {
    let fingerprint_root = temp_root();
    let fingerprint_id = seed_semantic_state(&fingerprint_root, false);
    mutate_state(&fingerprint_root, |state| {
        state["authorities"][fingerprint_id.as_str()]["retrySources"][0]["definitionFingerprint"] =
            "not-a-fingerprint".into();
    });

    let source_run_root = temp_root();
    seed_active_retry_state(&source_run_root);
    mutate_state(&source_run_root, |state| {
        let active_run = state["active"]["runId"].clone();
        state["active"]["identity"]["sourceRunId"] = active_run;
    });

    for root in [&fingerprint_root, &source_run_root] {
        let error = AuthorityStore::open(root)
            .unwrap()
            .read()
            .expect_err("captured retry identity corruption must fail closed");
        assert_eq!(error.code(), "state_corrupt");
    }
    for root in [fingerprint_root, source_run_root] {
        let _ = fs::remove_dir_all(root);
    }
}
