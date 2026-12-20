use super::*;
use crate::commands::authorities::update_backend_operations::{
    ContainedSettlementRequest, OperationCommand as Command, OperationOrigin,
    OperationPhase as Phase, OperationRequest, OperationScope, PrefixCacheQuiescenceReceipt,
    PrefixCacheWriterAdmission, Settlement,
};
use crate::commands::authorities::backend_owned_process::NativeCancelRequest;
use std::sync::{Arc, Barrier};

fn authority() -> UpdateAuthorityImpl {
    let authority = UpdateAuthorityImpl::new(UpdateConfig {
        proxy_origin: String::new(),
        user_data_path: PathBuf::new(),
        current_version: "fixture".into(),
        handoff: None,
    });
    authority.set_activity(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(
        authority.register_backend_generation("generation-a")["ok"],
        true
    );
    authority
}
fn reserve(operation: &str) -> OperationRequest {
    OperationRequest {
        protocol_version: 1,
        generation: "generation-a".into(),
        operation_id: operation.into(),
        sequence: 0,
        command: Command::Reserve {
            scope: OperationScope {
                tenant_id: "tenant-a".into(),
                user_id: "user-a".into(),
                workspace_id: "workspace-a".into(),
                conversation_id: "conversation-a".into(),
                origin: OperationOrigin::Queue,
                admission_request_id: format!("admission-{operation}"),
                request_sha256: "a".repeat(64),
            },
        },
    }
}
fn next(request: &OperationRequest, sequence: u64, command: Command) -> OperationRequest {
    OperationRequest {
        sequence,
        command,
        ..request.clone()
    }
}
fn nonce(response: &Value) -> String {
    response["permitNonce"]
        .as_str()
        .expect("private permit nonce")
        .to_owned()
}

fn prefix_cache_quiescence(cache_root: &std::path::Path) -> PrefixCacheQuiescenceReceipt {
    PrefixCacheQuiescenceReceipt {
        protocol_version: 1, generation: "generation-a".into(),
        cache_root_identity_sha256: "1".repeat(64), package_identity_sha256: "2".repeat(64),
        supported_image_sha256: vec!["2".repeat(64), "3".repeat(64)],
        protocol_sha256: "4".repeat(64), anchor_identity_sha256: "5".repeat(64),
        live_writer_pids: vec![], raw_writers_in_flight: 0,
        cache_root: cache_root.to_path_buf(),
        lease_directory: PathBuf::from(format!("{}.lock", cache_root.to_string_lossy())).join("requests"),
    }
}
fn prefix_cache_admission() -> PrefixCacheWriterAdmission {
    PrefixCacheWriterAdmission {
        protocol_version: 1, generation: "generation-a".into(),
        cache_root_identity_sha256: "1".repeat(64), package_identity_sha256: "2".repeat(64),
        protocol_sha256: "4".repeat(64), anchor_identity_sha256: "5".repeat(64),
        operation_id: "prefix-operation-a".into(),
    }
}

#[test]
fn prefix_cache_cutover_requires_native_quiescence_and_empty_product_activity() {
    let a = authority();
    let root = tempfile::tempdir().unwrap(); let cache_root = root.path().join("cache");
    std::fs::create_dir(&cache_root).unwrap();
    let mut live = prefix_cache_quiescence(&cache_root); live.live_writer_pids = vec![42];
    assert_eq!(a.seal_prefix_cache_cutover(&live)["error"], "prefix_cache_legacy_writers_live");
    let mut in_flight = prefix_cache_quiescence(&cache_root); in_flight.raw_writers_in_flight = 1;
    assert_eq!(a.seal_prefix_cache_cutover(&in_flight)["error"], "prefix_cache_raw_writers_in_flight");
    let claim = json!({"kind":"agent_run","workId":"legacy-a","ownerId":"owner-a"});
    a.record_activity_publication(&json!({"claims":[claim]}));
    assert_eq!(a.seal_prefix_cache_cutover(&prefix_cache_quiescence(&cache_root))["error"], "prefix_cache_product_activity_live");
}

#[cfg(not(windows))]
#[test]
fn prefix_cache_writer_admission_refuses_without_native_directory_sync() {
    let a = authority();
    let root = tempfile::tempdir().expect("cache directory");
    let cache_root = root.path().join("cache");
    std::fs::create_dir(&cache_root).expect("cache root");
    assert_eq!(a.seal_prefix_cache_cutover(&prefix_cache_quiescence(&cache_root))["ok"], true);
    let refused = a.admit_prefix_cache_writer(&prefix_cache_admission());
    assert_eq!(refused, json!({"ok":false,"error":"prefix_cache_lease_unsupported"}));
    assert!(refused.get("requestLeaseId").is_none(), "an unsupported durability authority grants no lease");
}

#[test]
fn migrated_prefix_cache_never_falls_back_to_old_images_or_partial_markers() {
    let a = authority(); let root = tempfile::tempdir().unwrap(); let cache_root = root.path().join("cache");
    std::fs::create_dir(&cache_root).unwrap();
    let sealed = a.seal_prefix_cache_cutover(&prefix_cache_quiescence(&cache_root));
    assert_eq!(sealed["ok"], true); assert_eq!(sealed["generation"], "generation-a");
    assert!(sealed["receiptSha256"].as_str().is_some_and(|value| value.len() == 64));
    #[cfg(windows)]
    {
        assert_eq!(a.admit_prefix_cache_writer(&prefix_cache_admission())["ok"], true);
        let admitted = a.admit_prefix_cache_writer(&prefix_cache_admission());
        assert!(admitted["requestLeaseId"].as_str().is_some());
        assert!(admitted["requestLeaseDigest"].as_str().is_some_and(|value| value.len() == 64));
        let lease = PathBuf::from(format!("{}.lock", cache_root.to_string_lossy())).join("requests")
            .join(format!("{}.json", admitted["requestLeaseId"].as_str().unwrap()));
        assert!(lease.is_file());
    }
    #[cfg(not(windows))]
    assert_eq!(a.admit_prefix_cache_writer(&prefix_cache_admission())["error"], "prefix_cache_lease_unsupported");
    let mut old_image = prefix_cache_admission(); old_image.package_identity_sha256 = "9".repeat(64);
    assert_eq!(a.admit_prefix_cache_writer(&old_image)["error"], "prefix_cache_image_stale");
    let mut missing_protocol = prefix_cache_admission(); missing_protocol.protocol_sha256.clear();
    assert_eq!(a.admit_prefix_cache_writer(&missing_protocol)["error"], "share_lease_migration_incomplete");
    let mut moved_root = prefix_cache_admission(); moved_root.cache_root_identity_sha256 = "8".repeat(64);
    assert_eq!(a.admit_prefix_cache_writer(&moved_root)["error"], "prefix_cache_root_identity_changed");
}

#[test]
fn prefix_cache_cutover_is_generation_bound_and_exactly_replayable() {
    let a = authority(); let root = tempfile::tempdir().unwrap(); let cache_root = root.path().join("cache");
    std::fs::create_dir(&cache_root).unwrap();
    let first = a.seal_prefix_cache_cutover(&prefix_cache_quiescence(&cache_root));
    assert_eq!(a.seal_prefix_cache_cutover(&prefix_cache_quiescence(&cache_root)), first);
    let mut conflict = prefix_cache_quiescence(&cache_root);
    conflict.supported_image_sha256 = vec!["2".repeat(64), "8".repeat(64)];
    assert_eq!(a.seal_prefix_cache_cutover(&conflict)["error"], "prefix_cache_cutover_conflict");
    assert_eq!(a.register_backend_generation("generation-b")["ok"], true);
    assert_eq!(a.admit_prefix_cache_writer(&prefix_cache_admission())["error"], "prefix_cache_generation_stale");
    let mut successor = prefix_cache_quiescence(&cache_root); successor.generation = "generation-b".into();
    let mut admission = prefix_cache_admission(); admission.generation = "generation-b".into();
    assert_eq!(a.admit_prefix_cache_writer(&admission)["error"], "prefix_cache_generation_stale");
    assert_eq!(a.seal_prefix_cache_cutover(&successor)["ok"], true);
    #[cfg(windows)]
    assert_eq!(a.admit_prefix_cache_writer(&admission)["ok"], true);
    #[cfg(not(windows))]
    assert_eq!(a.admit_prefix_cache_writer(&admission)["error"], "prefix_cache_lease_unsupported");
}

#[test]
fn u05_atomic_run_reservation_always_records_run_and_journal_identity() {
    let a = authority();
    let mut wire = serde_json::to_value(reserve("atomic-run")).unwrap();
    wire["command"]["method"] = json!("reserveRun");
    wire["command"]["runId"] = json!("run-atomic");
    wire["command"]["journalLogId"] = json!("journal-atomic");
    let request: OperationRequest = serde_json::from_value(wire.clone()).expect("atomic run reservation protocol");
    let response = a.apply_backend_operation(&request);
    assert_eq!(response["ok"], true);
    assert_eq!(response["phase"], "admitted");
    assert_eq!(a.read_activity().unwrap()["claims"][0]["runId"], "run-atomic");
    assert_eq!(a.apply_backend_operation(&request), response);
    wire["command"]["runId"] = json!("");
    let invalid: OperationRequest = serde_json::from_value(wire).unwrap();
    let other = authority();
    assert_eq!(other.apply_backend_operation(&invalid)["ok"], false);
    assert_eq!(other.read_activity().unwrap()["activeTaskCount"], 0);
}

#[test]
fn u05_freeze_requires_legacy_and_native_work_to_drain() {
    let a = authority();
    let claim = json!({"kind":"agent_run","workId":"legacy-a","ownerId":"owner-a"});
    a.record_activity_publication(&json!({"claims":[claim]}));
    let epoch = a.activity.lock().unwrap().epoch;
    let cut = a.begin_backend_freeze(epoch).unwrap();
    assert!(!a.backend_freeze_drained(&cut), "native emptiness cannot erase incumbent work");
}

#[test]
fn u05_freeze_accepts_only_downward_publications_and_never_new_work() {
    let a = authority();
    let claim = json!({"kind":"agent_run","workId":"legacy-a","ownerId":"owner-a"});
    a.record_activity_publication(&json!({"claims":[claim.clone()]}));
    let epoch = a.activity.lock().unwrap().epoch;
    let cut = a.begin_backend_freeze(epoch).unwrap();
    assert_eq!(a.publish_activity(&json!({"claims":[]}), || json!({"ok":true}))["ok"], true);
    assert!(a.backend_freeze_drained(&cut));
    assert_eq!(a.publish_activity(&json!({"claims":[claim]}), || panic!("new work must not publish under the cut"))["ok"], false);
    assert_eq!(a.apply_backend_operation(&reserve("late"))["ok"], false);
}

#[test]
fn u05_seal_waits_without_holding_admission_then_closes_publication_and_generation() {
    let a = Arc::new(authority());
    a.record_activity_publication(&json!({"claims":[{"kind":"agent_run","workId":"legacy-a"}]}));
    let epoch = a.activity.lock().unwrap().epoch;
    let cut = a.begin_backend_freeze(epoch).unwrap();
    let waiting = Arc::clone(&a);
    let waiting_cut = cut.clone();
    let waiter = std::thread::spawn(move || waiting.seal_backend_freeze(&waiting_cut, Duration::from_secs(2)));
    assert_eq!(a.publish_activity(&json!({"claims":[]}), || json!({"ok":true}))["ok"], true);
    assert!(waiter.join().unwrap().is_ok());
    assert_eq!(a.publish_activity(&json!({"claims":[]}), || panic!("sealed publication"))["ok"], false);
    assert_eq!(a.register_backend_generation("replacement")["error"], "backend_generation_restart_cut");
    assert_eq!(a.apply_backend_operation(&reserve("late"))["ok"], false);
}

#[test]
fn u05_seal_refuses_reserved_and_unknown_work_without_shutdown() {
    let a = authority();
    assert_eq!(a.apply_backend_operation(&reserve("reserved"))["ok"], true);
    let epoch = a.activity.lock().unwrap().epoch;
    let cut = a.begin_backend_freeze(epoch).unwrap();
    assert_eq!(a.seal_backend_freeze(&cut, Duration::ZERO).unwrap_err()["error"], "update_backend_drain_incomplete");
    assert!(a.activity.lock().unwrap().quiescing);
    assert!(!a.activity.lock().unwrap().backend_freeze.as_ref().unwrap().handoff_started);
    assert_eq!(a.thaw_backend_freeze(&cut, super::super::update_handoff::InstallDisposition::RuntimeIntact)["ok"], true);
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 1);
}

#[test]
fn u05_seal_cannot_accept_a_replacement_generation_under_an_old_cut() {
    let a = authority();
    let epoch = a.activity.lock().unwrap().epoch;
    let cut = a.begin_backend_freeze(epoch).unwrap();
    assert_eq!(a.register_backend_generation("replacement")["ok"], true);
    assert_eq!(a.seal_backend_freeze(&cut, Duration::ZERO).unwrap_err()["error"], "update_backend_freeze_stale");
    assert_eq!(a.thaw_backend_freeze(&cut, super::super::update_handoff::InstallDisposition::RuntimeIntact)["ok"], false);
}

#[test]
fn u05_reserved_gap_blocks_restart_but_is_not_active_power_work() {
    let a = authority();
    let response = a.apply_backend_operation(&reserve("op-a"));
    assert_eq!(response["ok"], true);
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 1);
    assert_eq!(a.activity.lock().unwrap().backend.power_work_count(), 0);
    a.record_activity_publication(&json!({"claims":[]}));
    assert_eq!(
        a.read_activity().unwrap()["activeTaskCount"],
        1,
        "renderer publication cannot erase backend ownership"
    );
}

#[test]
fn u05_native_run_ownership_supersedes_its_renderer_mirror_without_hiding_unknown_work() {
    let a = authority();
    let request = reserve("native-run");
    let receipt = a.apply_backend_operation(&request);
    assert_eq!(a.apply_backend_operation(&next(&request, 1, Command::BindDurableRun {
        permit_nonce: nonce(&receipt), run_id: "run-native".into(), journal_log_id: "journal".into(),
    }))["ok"], true);
    a.record_activity_publication(&json!({"claims":[{"kind":"agent_run","workId":"run-native"}]}));
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 1, "one backend run is not two independent owners");
    assert_eq!(a.retire_backend_generation("generation-a")["ok"], true);
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 1, "unknown native work still blocks restart");
    a.record_activity_publication(&json!({"claims":[{"kind":"automation_run","workId":"run-native"}]}));
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 2, "an unrelated producer cannot be erased by a matching string");
}

#[test]
fn u05_exact_replay_is_immutable_and_body_conflicts_refuse() {
    let a = authority();
    let request = reserve("op-a");
    let receipt = a.apply_backend_operation(&request);
    let epoch = a.activity.lock().unwrap().epoch;
    assert_eq!(a.apply_backend_operation(&request), receipt);
    assert_eq!(a.activity.lock().unwrap().epoch, epoch);
    let mut conflict = request.clone();
    if let Command::Reserve { scope } = &mut conflict.command {
        scope.user_id = "user-b".into();
    }
    assert_eq!(
        a.apply_backend_operation(&conflict)["error"],
        "backend_operation_replay_conflict"
    );
    let mut duplicate = request.clone();
    duplicate.operation_id = "another-op".into();
    assert_eq!(
        a.apply_backend_operation(&duplicate)["error"],
        "backend_admission_already_reserved"
    );
}

#[test]
fn u05_admitted_work_can_settle_inside_freeze_and_replay_cannot_revive_it() {
    let a = authority();
    let request = reserve("op-a");
    let reserved = a.apply_backend_operation(&request);
    let n = nonce(&reserved);
    assert_eq!(
        a.apply_backend_operation(&next(
            &request,
            1,
            Command::BindRun {
                permit_nonce: n.clone(),
                run_id: "run-a".into()
            }
        ))["ok"],
        true
    );
    let epoch = a.activity.lock().unwrap().epoch;
    let freeze = a.begin_backend_freeze(epoch).unwrap();
    assert!(!a.backend_freeze_drained(&freeze));
    assert_eq!(
        a.apply_backend_operation(&reserve("op-b"))["error"],
        "update_restart_quiescing"
    );
    let execute = next(
        &request,
        2,
        Command::Phase {
            permit_nonce: n.clone(),
            phase: Phase::Executing,
        },
    );
    let execution_receipt = a.apply_backend_operation(&execute);
    assert_eq!(execution_receipt["ok"], true);
    assert!(a.validate_backend_execution("generation-a", "op-a", &n, "run-a", &"a".repeat(64)));
    assert!(!a.validate_backend_execution("generation-a", "op-a", &n, "run-b", &"a".repeat(64)));
    assert!(!a.validate_backend_execution("generation-a", "op-a", &n, "run-a", &"b".repeat(64)));
    assert_eq!(
        a.apply_backend_operation(&next(
            &request,
            3,
            Command::Phase {
                permit_nonce: n.clone(),
                phase: Phase::Persisting
            }
        ))["ok"],
        true
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &request,
            4,
            Command::Phase {
                permit_nonce: n.clone(),
                phase: Phase::Releasing
            }
        ))["ok"],
        true
    );
    let release = next(
        &request,
        5,
        Command::Release {
            permit_nonce: n.clone(),
            settlement: Settlement::Committed {
                receipt_sha256: "b".repeat(64),
            },
        },
    );
    let settled = a.apply_backend_operation(&release);
    assert_eq!(settled["ok"], true);
    assert_eq!(a.apply_backend_operation(&release), settled);
    assert!(a.backend_freeze_drained(&freeze));
    assert_eq!(
        a.apply_backend_operation(&execute),
        execution_receipt,
        "receipt replay is not a new execution grant"
    );
    assert!(!a.validate_backend_execution("generation-a", "op-a", &n, "run-a", &"a".repeat(64)));
    assert_eq!(
        a.apply_backend_operation(&next(&request, 6, Command::Renew { permit_nonce: n }))["error"],
        "backend_operation_not_live"
    );
}

#[test]
fn u05_release_requires_settlement_and_cannot_claim_never_dispatched_after_execution() {
    let a = authority();
    let r = reserve("op-a");
    let n = nonce(&a.apply_backend_operation(&r));
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            1,
            Command::Release {
                permit_nonce: n.clone(),
                settlement: Settlement::NeverDispatched
            }
        ))["error"],
        "backend_operation_settlement_required"
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            1,
            Command::BindRun {
                permit_nonce: n.clone(),
                run_id: "run-a".into()
            }
        ))["ok"],
        true
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            2,
            Command::Phase {
                permit_nonce: n.clone(),
                phase: Phase::Executing
            }
        ))["ok"],
        true
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            3,
            Command::Phase {
                permit_nonce: n.clone(),
                phase: Phase::Persisting
            }
        ))["ok"],
        true
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            4,
            Command::Phase {
                permit_nonce: n.clone(),
                phase: Phase::Releasing
            }
        ))["ok"],
        true
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            5,
            Command::Release {
                permit_nonce: n.clone(),
                settlement: Settlement::NeverDispatched
            }
        ))["error"],
        "backend_operation_settlement_invalid"
    );
    assert_eq!(
        a.apply_backend_operation(&next(
            &r,
            5,
            Command::Release {
                permit_nonce: n,
                settlement: Settlement::RecoveryRecorded {
                    receipt_sha256: "c".repeat(64)
                }
            }
        ))["ok"],
        true
    );
}

#[test]
fn u05_sidecar_replacement_is_unknown_until_native_containment_reconciliation() {
    let a = authority();
    let r = reserve("op-a");
    let n = nonce(&a.apply_backend_operation(&r));
    assert_eq!(a.register_backend_generation("generation-b")["ok"], true);
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 1);
    assert_eq!(a.activity.lock().unwrap().backend.power_work_count(), 1);
    assert_eq!(
        a.apply_backend_operation(&next(&r, 1, Command::Renew { permit_nonce: n }))["error"],
        "backend_generation_stale"
    );
    let mut fresh = reserve("op-b");
    fresh.generation = "generation-b".into();
    assert_eq!(
        a.apply_backend_operation(&fresh)["error"],
        "backend_operation_reconciliation_required"
    );
    assert_eq!(
        a.register_backend_generation("generation-a")["error"],
        "backend_generation_reused"
    );
}

#[test]
fn u05_renew_does_not_expire_reserved_work_or_invalidate_observation_epoch() {
    let a = authority();
    let r = reserve("op-a");
    let n = nonce(&a.apply_backend_operation(&r));
    let epoch = a.activity.lock().unwrap().epoch;
    for sequence in 1..100 {
        assert_eq!(
            a.apply_backend_operation(&next(
                &r,
                sequence,
                Command::Renew {
                    permit_nonce: n.clone()
                }
            ))["ok"],
            true
        );
    }
    assert_eq!(a.activity.lock().unwrap().epoch, epoch);
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"], 1);
    assert_eq!(
        a.apply_backend_operation(&next(&r, 1, Command::Renew { permit_nonce: n }))["error"],
        "backend_operation_sequence_retired"
    );
    assert_eq!(a.apply_backend_operation(&r)["phase"], "reserved");
}

#[test]
fn u05_freeze_thaw_requires_same_cut_generation_and_intact_runtime() {
    let a = authority();
    let epoch = a.activity.lock().unwrap().epoch;
    let cut = a.begin_backend_freeze(epoch).unwrap();
    assert!(!a.backend_freeze_drained("foreign"));
    assert!(a.backend_freeze_drained(&cut));
    assert_eq!(
        a.thaw_backend_freeze(
            &cut,
            super::super::update_handoff::InstallDisposition::ExitRequested
        )["error"],
        "update_runtime_not_intact"
    );
    assert_eq!(
        a.apply_backend_operation(&reserve("op-a"))["error"],
        "update_restart_quiescing"
    );
    assert_eq!(
        a.thaw_backend_freeze(
            &cut,
            super::super::update_handoff::InstallDisposition::RuntimeIntact
        )["ok"],
        true
    );
    assert_eq!(a.apply_backend_operation(&reserve("op-a"))["ok"], true);
}

#[test]
fn u05_reserve_and_freeze_linearize_on_the_actual_authority_mutex() {
    for _ in 0..64 {
        let a = Arc::new(authority());
        let epoch = a.activity.lock().unwrap().epoch;
        let barrier = Arc::new(Barrier::new(3));
        let ar = a.clone();
        let br = barrier.clone();
        let reserve = std::thread::spawn(move || {
            br.wait();
            ar.apply_backend_operation(&reserve("op-a"))["ok"] == true
        });
        let af = a.clone();
        let bf = barrier.clone();
        let freeze = std::thread::spawn(move || {
            bf.wait();
            af.begin_backend_freeze(epoch).is_ok()
        });
        barrier.wait();
        let reserved = reserve.join().unwrap();
        let frozen = freeze.join().unwrap();
        assert_ne!(reserved, frozen);
        assert_eq!(
            a.activity.lock().unwrap().backend.outstanding(),
            usize::from(reserved)
        );
    }
}

#[test]
fn u05_protocol_is_closed_and_renderer_cannot_call_backend_methods() {
    let a = authority();
    let mut raw = serde_json::to_value(reserve("op-a")).unwrap();
    raw["path"] = json!("anything");
    assert!(serde_json::from_value::<OperationRequest>(raw).is_err());
    assert_eq!(
        a.invoke("backend.reserve", &json!({}))["error"],
        "unsupported_update_action"
    );
}

#[test]
fn u05_completed_operation_lifetime_is_bounded_and_old_stop_and_settlement_replay() {
    let authority = authority();
    let mut anchor: Option<(ContainedSettlementRequest, Value, NativeCancelRequest, Value)> = None;
    let mut evicted_cancel: Option<NativeCancelRequest> = None;
    let mut evicted_reserve: Option<OperationRequest> = None;
    for index in 0..2050 {
        let operation_id = format!("lifetime-{index}");
        let base = reserve(&operation_id);
        let scope = match &base.command {
            Command::Reserve { scope } => scope.clone(),
            _ => unreachable!(),
        };
        let run_id = format!("run-lifetime-{index}");
        let journal_log_id = format!("journal-lifetime-{index}");
        let request = next(&base, 0, Command::ReserveRun {
            scope: scope.clone(), run_id: run_id.clone(), journal_log_id: journal_log_id.clone(),
        });
        let reserved = authority.apply_backend_operation(&request);
        assert_eq!(reserved["ok"], true, "reserve {index}: {reserved}");
        let permit_nonce = nonce(&reserved);
        let cancel = NativeCancelRequest {
            generation: "generation-a".into(), target_generation: "generation-a".into(),
            operation_id: operation_id.clone(), permit_nonce: permit_nonce.clone(),
            process_identity: None, cancel_operation: true,
        };
        let stop_before_settlement = (index == 1026).then(|| authority.cancel_backend_process(&cancel));
        for (sequence, phase) in [(1, Phase::Executing), (2, Phase::Persisting), (3, Phase::Releasing)] {
            let response = authority.apply_backend_operation(&next(&request, sequence, Command::Phase {
                permit_nonce: permit_nonce.clone(), phase,
            }));
            assert_eq!(response["ok"], true, "phase {phase:?} for {index}: {response}");
        }
        let settlement = ContainedSettlementRequest {
            generation: "generation-a".into(), target_generation: "generation-a".into(),
            operation_id: operation_id.clone(), run_id, journal_log_id, scope,
            terminal_sequence: 2, terminal_event_sha256: "b".repeat(64),
            committed_head_mac: "c".repeat(64), committed_event_count: 2,
            projection_message_sha256: "d".repeat(64), cleanup_readback_sha256: "e".repeat(64),
        };
        let settled = authority.settle_current_backend_operation(&settlement);
        assert_eq!(settled["ok"], true, "settle {index}: {settled}");
        if index == 0 { evicted_cancel = Some(cancel.clone()); evicted_reserve = Some(request.clone()); }
        if index == 1026 { anchor = Some((settlement, settled, cancel, stop_before_settlement.unwrap())); }
    }
    assert_eq!(authority.activity.lock().unwrap().backend.records.len(), 0,
        "released records must leave the active ledger");
    let (settlement, settled, cancel, stopped) = anchor.expect("old retained replay anchor");
    assert_eq!(authority.settle_current_backend_operation(&settlement), settled,
        "old verified settlement inside the bounded replay window remains idempotent");
    let mut foreign_binding = settlement.clone();
    foreign_binding.scope.workspace_id = "foreign-workspace".into();
    assert_eq!(authority.settle_current_backend_operation(&foreign_binding)["error"],
        "backend_recovery_binding_mismatch");
    let mut changed_proof = settlement.clone();
    changed_proof.terminal_event_sha256 = "f".repeat(64);
    assert_eq!(authority.settle_current_backend_operation(&changed_proof)["error"],
        "backend_recovery_replay_conflict");
    assert_eq!(stopped["ok"], true);
    assert_eq!(authority.cancel_backend_process(&cancel), stopped,
        "old Stop inside the bounded replay window remains idempotent");
    let mut forged_stop = cancel.clone();
    forged_stop.permit_nonce = "foreign".into();
    assert_eq!(authority.cancel_backend_process(&forged_stop)["error"],
        "backend_operation_permit_mismatch");
    assert_eq!(authority.cancel_backend_process(&evicted_cancel.unwrap())["error"], "backend_operation_missing",
        "eviction refuses instead of recreating or authorizing old work");
    let evicted_reserve = evicted_reserve.unwrap();
    let retired = authority.apply_backend_operation(&evicted_reserve);
    assert_eq!(retired["error"], "backend_operation_retired_or_history_collision",
        "an evicted exact ReserveRun replay must not create fresh work or pretend Bloom membership is exact");
    for field in ["historySeenOperations", "historySetBits", "historyCapacityBits", "historySaturationThresholdPermille", "historySaturationPermille"] {
        assert!(retired[field].as_u64().is_some(), "missing bounded history telemetry {field}: {retired}");
    }
    let mut changed_operation = evicted_reserve.clone();
    changed_operation.operation_id = "different-operation-same-admission".into();
    assert_eq!(authority.apply_backend_operation(&changed_operation)["error"], "backend_admission_retired_or_history_collision",
        "changing the operation id cannot bypass a retired admission identity or hide collision ambiguity");
    let exact_records = authority.activity.lock().unwrap().backend.retired_exact_record_count_for_test();
    assert_eq!(authority.register_backend_generation("generation-b")["ok"], true);
    assert_eq!(authority.activity.lock().unwrap().backend.retired_exact_record_count_for_test(), exact_records,
        "generation rollover preserves exact tombstones needed by late settlement paths");
    assert_eq!(authority.apply_backend_operation(&evicted_reserve)["error"], "backend_generation_stale",
        "old operation replay remains refused after retired-history capacity rolls forward");
    let mut next_generation = evicted_reserve;
    next_generation.generation = "generation-b".into();
    assert_eq!(authority.apply_backend_operation(&next_generation)["ok"], true,
        "bounded history is generation-domain separated and cannot poison a replacement runtime");
}

#[test]
fn u05_retired_history_saturation_is_typed_and_preserves_exact_replay() {
    let authority = authority();
    let request = reserve("saturation-anchor");
    let reserved = authority.apply_backend_operation(&request);
    let permit_nonce = nonce(&reserved);
    for (sequence, command) in [
        (1, Command::BindRun { permit_nonce: permit_nonce.clone(), run_id: "run-anchor".into() }),
        (2, Command::Phase { permit_nonce: permit_nonce.clone(), phase: Phase::Executing }),
        (3, Command::Phase { permit_nonce: permit_nonce.clone(), phase: Phase::Persisting }),
        (4, Command::Phase { permit_nonce: permit_nonce.clone(), phase: Phase::Releasing }),
    ] {
        assert_eq!(authority.apply_backend_operation(&next(&request, sequence, command))["ok"], true);
    }
    let release = next(&request, 5, Command::Release {
        permit_nonce,
        settlement: Settlement::Committed { receipt_sha256: "b".repeat(64) },
    });
    let released = authority.apply_backend_operation(&release);
    assert_eq!(released["ok"], true);
    authority.activity.lock().unwrap().backend.force_retired_history_saturation_for_test();
    assert_eq!(authority.apply_backend_operation(&request), reserved,
        "exact retired receipts remain authoritative under history pressure");
    assert_eq!(authority.apply_backend_operation(&release), released,
        "exact retired settlement replay remains authoritative under history pressure");
    let refusal = authority.apply_backend_operation(&reserve("new-under-history-pressure"));
    assert_eq!(refusal["error"], "backend_operation_history_saturated");
    assert_eq!(refusal["historySaturationThresholdPermille"], 600);
    assert_eq!(refusal["historySaturationPermille"], 1000);
    assert_eq!(refusal["historySetBits"], refusal["historyCapacityBits"]);
    assert!(refusal["historySeenOperations"].as_u64().unwrap() >= 1);
    assert_eq!(authority.register_backend_generation("generation-b")["ok"], true);
    let mut successor = reserve("fresh-successor-operation");
    successor.generation = "generation-b".into();
    let successor_reservation = authority.apply_backend_operation(&successor);
    assert_eq!(successor_reservation["ok"], true,
        "retired-history pressure from generation-a cannot refuse fresh generation-b work: {successor_reservation}");
    assert_eq!(authority.apply_backend_operation(&request)["error"], "backend_generation_stale",
        "rolling history capacity forward cannot make an old generation current again");
}

/// #82/#89 (BUGURI-LIVE, 11 Oct 2026): after the app restarts, the native host
/// has never held the generation a recovered run was bound to. It said
/// `backend_recovery_containment_required` for that too, which the sidecar logs
/// as a recovery still pending - at every start, for every such run. The
/// operation ended with the process that held it: nothing is pending here.
#[test]
fn u89_recovery_of_a_generation_this_host_never_held_is_not_reported_as_pending() {
    let authority = authority();
    let request = reserve("recovery-across-restart");
    let scope = match &request.command { Command::Reserve { scope } => scope.clone(), _ => unreachable!() };
    assert_eq!(authority.apply_backend_operation(&request)["ok"], true);
    assert_eq!(authority.register_backend_generation("generation-b")["ok"], true);
    let settlement = |target: &str| ContainedSettlementRequest {
        generation: "generation-b".into(), target_generation: target.into(),
        operation_id: "recovery-across-restart".into(), run_id: "run-recovery".into(),
        journal_log_id: "journal-recovery".into(), scope: scope.clone(),
        terminal_sequence: 2, terminal_event_sha256: "b".repeat(64),
        committed_head_mac: "c".repeat(64), committed_event_count: 2,
        projection_message_sha256: "d".repeat(64), cleanup_readback_sha256: "e".repeat(64),
    };
    assert_eq!(authority.settle_contained_backend_operation(&settlement("generation-a"))["error"],
        "backend_recovery_containment_required",
        "this host's own generation, not contained yet, is a real pending recovery");
    assert_eq!(authority.settle_contained_backend_operation(&settlement("generation-before-restart"))["error"],
        "backend_recovery_generation_unknown",
        "a generation this host never held belonged to an app process that has closed");
}
