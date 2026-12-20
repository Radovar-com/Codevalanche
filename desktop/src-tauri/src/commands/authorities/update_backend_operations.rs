//! Backend operation records owned exclusively by UpdateAuthorityImpl.activity.
//! No mutex, timer, process runner, authorization grant or independent persistence.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc,atomic::{AtomicBool,Ordering}};
use super::backend_owned_process::{BackendOwnedProcess,NativeSpawnRequest,NativeIoRequest,NativeCancelRequest};
#[path = "update_backend_operations_parked.rs"] mod parked;

const MAX_ACTIVE_OPERATIONS: usize = 1024;
const MAX_KNOWN_GENERATIONS: usize = 1024;
const REPLAY_WINDOW: usize = 64;
// Count-bounded, never time-bounded. Expiry cannot authorize a new operation;
// an evicted key simply refuses as missing instead of replaying or reserving.
const RETIRED_OPERATION_REPLAY_WINDOW: usize = 1024;
// One MiB, allocated lazily. This monotonic filter has no false negatives:
// collisions can only refuse fresh work, never re-admit retired work.
const RETIRED_SEEN_WORDS: usize = 131_072;
const RETIRED_SEEN_SATURATION_PERMILLE: usize = 600;

#[derive(Clone, Debug, Default)]
pub(crate) struct BackendPowerActivity {
    pub active_task_count: usize,
    pub owned_run_ids: BTreeSet<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationPhase {
    Reserved,
    Admitted,
    Executing,
    Persisting,
    Releasing,
    Parked, // #81: settled run whose kept Claude process idles on (F3); not work (update_backend_operations_parked.rs)
    Released,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct OperationScope {
    pub tenant_id: String,
    pub user_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub origin: OperationOrigin,
    pub admission_request_id: String,
    pub request_sha256: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationOrigin {
    Studio,
    Mobile,
    Automation,
    Queue,
    QuotaResume,
    Approval,
    Question,
    Peer,
    Terminal,
    ProjectionRepair,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Settlement {
    NeverDispatched,
    Committed { receipt_sha256: String },
    RecoveryRecorded { receipt_sha256: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "method",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum OperationCommand {
    Reserve {
        scope: OperationScope,
    },
    ReserveRun {
        scope: OperationScope,
        run_id: String,
        journal_log_id: String,
    },
    BindRun {
        permit_nonce: String,
        run_id: String,
    },
    BindDurableRun {
        permit_nonce: String,
        run_id: String,
        journal_log_id: String,
    },
    Phase {
        permit_nonce: String,
        phase: OperationPhase,
    },
    Renew {
        permit_nonce: String,
    },
    Release {
        permit_nonce: String,
        settlement: Settlement,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct OperationRequest {
    pub protocol_version: u32,
    pub generation: String,
    pub operation_id: String,
    pub sequence: u64,
    pub command: OperationCommand,
}

/// A current authenticated backend attests these fields only after the existing
/// durable journal, projection and cleanup readers corroborate them. This is a
/// settlement-only lane: it never returns an execution permit.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct ContainedSettlementRequest {
    pub generation: String,
    pub target_generation: String,
    pub operation_id: String,
    pub run_id: String,
    pub journal_log_id: String,
    pub scope: OperationScope,
    pub terminal_sequence: u64,
    pub terminal_event_sha256: String,
    pub committed_head_mac: String,
    pub committed_event_count: u64,
    pub projection_message_sha256: String,
    pub cleanup_readback_sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct UnpublishedSettlementRequest {
    pub generation: String,
    pub target_generation: String,
    pub operation_id: String,
    pub run_id: String,
    pub journal_log_id: String,
    pub scope: OperationScope,
    pub committed_head_mac: String,
    pub committed_event_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct PrefixCacheQuiescenceReceipt {
    pub protocol_version: u32,
    pub generation: String,
    pub cache_root_identity_sha256: String,
    pub package_identity_sha256: String,
    pub supported_image_sha256: Vec<String>,
    pub protocol_sha256: String,
    pub anchor_identity_sha256: String,
    pub live_writer_pids: Vec<u32>,
    pub raw_writers_in_flight: u32,
    pub cache_root: PathBuf,
    pub lease_directory: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct PrefixCacheWriterAdmission {
    pub protocol_version: u32,
    pub generation: String,
    pub cache_root_identity_sha256: String,
    pub package_identity_sha256: String,
    pub protocol_sha256: String,
    pub anchor_identity_sha256: String,
    pub operation_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct PrefixCacheLeaseSettlement {
    pub generation: String,
    pub operation_id: String,
    pub request_lease_id: String,
    pub request_lease_digest: String,
    pub transaction_receipt_sha256: String,
}

#[derive(Clone)]
pub(crate) struct PrefixCacheAdmissionContext {
    pub generation: String,
    pub migration_receipt_sha256: String,
    pub operation_id: String,
    pub cache_root_identity_sha256: String,
    pub package_identity_sha256: String,
    pub protocol_sha256: String,
    pub anchor_identity_sha256: String,
    pub lease_directory: PathBuf,
}

struct ReplayReceipt {
    digest: String,
    response: Value,
}

struct RetiredOperationRecord {
    scope: OperationScope,
    run_id: Option<String>,
    journal_log_id: Option<String>,
    nonce: String,
    recovery_digest: Option<String>,
    settlement_response: Option<Value>,
    receipts: BTreeMap<u64, ReplayReceipt>,
}

#[derive(Clone)]
struct PrefixCacheMigrationState {
    generation: String,
    cache_root_identity_sha256: String,
    supported_image_sha256: BTreeSet<String>,
    protocol_sha256: String,
    anchor_identity_sha256: String,
    request_sha256: String,
    receipt_sha256: String,
    lease_directory: PathBuf,
}

pub(crate) struct OperationRecord {
    pub generation: String,
    pub operation_id: String,
    pub scope: OperationScope,
    pub phase: OperationPhase,
    pub run_id: Option<String>,
    pub journal_log_id: Option<String>,
    nonce: String,
    last_sequence: u64,
    ever_executed: bool,
    recovery_digest: Option<String>,
    native_cancelled:Arc<AtomicBool>,
    native_creation:Option<(uuid::Uuid,String)>,
    native_process:Option<Arc<BackendOwnedProcess>>,
    native_spawn_receipts:BTreeMap<uuid::Uuid,(String,Value)>,
    receipts: BTreeMap<u64, ReplayReceipt>,
}

#[derive(Default)]
pub(crate) struct BackendOperations {
    pub generation: Option<String>,
    pub records: BTreeMap<(String, String), OperationRecord>,
    known_generations: BTreeSet<String>,
    generation_owners: BTreeMap<String, Option<uuid::Uuid>>,
    contained_generations: BTreeSet<String>,
    retired: BTreeMap<(String, String), RetiredOperationRecord>,
    retired_order: VecDeque<(String, String)>,
    retired_seen: Vec<u64>,
    retired_seen_operations: u64,
    retired_seen_bits: usize,
    prefix_cache_migration: Option<PrefixCacheMigrationState>,
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.trim() == value
        && !value.chars().any(char::is_control)
}
fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn refusal(error: &str) -> Value {
    json!({"ok":false,"error":error})
}
fn same_nonce(expected: &str, candidate: &str) -> bool {
    expected.len() == candidate.len()
        && expected
            .bytes()
            .zip(candidate.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

pub(crate) enum NativeSpawnBegin { Existing(Value), Create(Arc<AtomicBool>) }

fn retired_seen_positions(domain: &str, generation: &str, identity: &str) -> [usize; 4] {
    let mut digest = Sha256::new();
    digest.update(domain.as_bytes());
    digest.update([0]);
    digest.update(generation.as_bytes());
    digest.update([0]);
    digest.update(identity.as_bytes());
    let digest = digest.finalize();
    std::array::from_fn(|index| {
        let offset = index * 8;
        let word = u64::from_le_bytes(digest[offset..offset + 8].try_into().expect("sha256 word"));
        (word as usize) % (RETIRED_SEEN_WORDS * u64::BITS as usize)
    })
}

fn verified_settlement_digest(request: &ContainedSettlementRequest) -> Result<String, Value> {
    if request.terminal_sequence < 2 || request.committed_event_count < request.terminal_sequence
        || [&request.terminal_event_sha256, &request.committed_head_mac,
            &request.projection_message_sha256, &request.cleanup_readback_sha256].iter().any(|v| !valid_digest(v)) {
        return Err(refusal("backend_recovery_evidence_invalid"));
    }
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&(
        &request.target_generation, &request.operation_id, &request.run_id,
        &request.journal_log_id, &request.scope, request.terminal_sequence,
        &request.terminal_event_sha256, &request.projection_message_sha256,
        &request.cleanup_readback_sha256,
    )).expect("closed settlement serializes"))))
}

fn unpublished_settlement_digest(request: &UnpublishedSettlementRequest) -> Result<String, Value> {
    if !valid_digest(&request.committed_head_mac) {
        return Err(refusal("backend_recovery_evidence_invalid"));
    }
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&(
        "unpublished-run/v1", &request.target_generation, &request.operation_id,
        &request.run_id, &request.journal_log_id, &request.scope,
    )).expect("closed absence proof serializes"))))
}

impl BackendOperations {
    pub fn seal_prefix_cache_cutover(&mut self, receipt: &PrefixCacheQuiescenceReceipt) -> (Value, bool) {
        if receipt.protocol_version != 1
            || self.generation.as_deref() != Some(receipt.generation.as_str())
            || !valid_id(&receipt.generation)
            || !valid_digest(&receipt.cache_root_identity_sha256)
            || !valid_digest(&receipt.package_identity_sha256)
            || !valid_digest(&receipt.protocol_sha256)
            || !valid_digest(&receipt.anchor_identity_sha256)
            || receipt.supported_image_sha256.is_empty()
            || receipt.supported_image_sha256.len() > 32
            || receipt.supported_image_sha256.iter().any(|digest| !valid_digest(digest))
            || !receipt.supported_image_sha256.windows(2).all(|pair| pair[0] < pair[1])
            || !receipt.supported_image_sha256.contains(&receipt.package_identity_sha256)
            || !receipt.cache_root.is_absolute()
            || !receipt.lease_directory.is_absolute()
            || receipt.lease_directory != PathBuf::from(format!("{}.lock", receipt.cache_root.to_string_lossy())).join("requests")
        { return (refusal("prefix_cache_quiescence_receipt_invalid"), false); }
        let request_sha256 = format!("{:x}", Sha256::digest(serde_json::to_vec(receipt)
            .expect("closed quiescence receipt serializes")));
        if let Some(existing) = &self.prefix_cache_migration {
            if existing.generation == receipt.generation {
                if existing.request_sha256 != request_sha256 {
                    return (refusal("prefix_cache_cutover_conflict"), false);
                }
                return (json!({"ok":true,"generation":existing.generation,
                    "receiptSha256":existing.receipt_sha256}), false);
            }
        }
        if !receipt.live_writer_pids.is_empty() { return (refusal("prefix_cache_legacy_writers_live"), false); }
        if receipt.raw_writers_in_flight != 0 { return (refusal("prefix_cache_raw_writers_in_flight"), false); }
        if self.outstanding() != 0 { return (refusal("prefix_cache_backend_work_live"), false); }
        let receipt_sha256 = format!("{:x}", Sha256::digest(serde_json::to_vec(&(
            "codevalanche.prefix_cache_migration_receipt.v1", receipt, &request_sha256,
        )).expect("closed migration receipt serializes")));
        self.prefix_cache_migration = Some(PrefixCacheMigrationState {
            generation: receipt.generation.clone(),
            cache_root_identity_sha256: receipt.cache_root_identity_sha256.clone(),
            supported_image_sha256: receipt.supported_image_sha256.iter().cloned().collect(),
            protocol_sha256: receipt.protocol_sha256.clone(),
            anchor_identity_sha256: receipt.anchor_identity_sha256.clone(),
            request_sha256,
            receipt_sha256: receipt_sha256.clone(),
            lease_directory: receipt.lease_directory.clone(),
        });
        (json!({"ok":true,"generation":receipt.generation,"receiptSha256":receipt_sha256}), true)
    }

    pub fn admit_prefix_cache_writer(&self, request: &PrefixCacheWriterAdmission) -> Value {
        match self.prefix_cache_admission_context(request) {
            Ok(context) => json!({"ok":true,"generation":context.generation,
                "receiptSha256":context.migration_receipt_sha256,
                "cacheRootIdentitySha256":context.cache_root_identity_sha256,
                "packageIdentitySha256":context.package_identity_sha256}),
            Err(error) => refusal(error),
        }
    }

    pub fn prefix_cache_admission_context(&self, request: &PrefixCacheWriterAdmission)
        -> Result<PrefixCacheAdmissionContext, &'static str> {
        let Some(migration) = &self.prefix_cache_migration else { return Err("prefix_cache_migration_required"); };
        if request.protocol_version != 1 || !valid_id(&request.generation) {
            return Err("prefix_cache_writer_admission_invalid");
        }
        if self.generation.as_deref() != Some(request.generation.as_str())
            || migration.generation != request.generation
        { return Err("prefix_cache_generation_stale"); }
        if request.protocol_sha256.is_empty()
            || request.anchor_identity_sha256.is_empty()
            || !valid_digest(&request.protocol_sha256)
            || !valid_digest(&request.anchor_identity_sha256)
            || request.protocol_sha256 != migration.protocol_sha256
            || request.anchor_identity_sha256 != migration.anchor_identity_sha256
        { return Err("share_lease_migration_incomplete"); }
        if request.cache_root_identity_sha256 != migration.cache_root_identity_sha256 {
            return Err("prefix_cache_root_identity_changed");
        }
        if !valid_digest(&request.package_identity_sha256)
            || !migration.supported_image_sha256.contains(&request.package_identity_sha256)
        { return Err("prefix_cache_image_stale"); }
        if !valid_id(&request.operation_id) { return Err("prefix_cache_operation_invalid"); }
        Ok(PrefixCacheAdmissionContext {
            generation: migration.generation.clone(),
            migration_receipt_sha256: migration.receipt_sha256.clone(),
            operation_id: request.operation_id.clone(),
            cache_root_identity_sha256: migration.cache_root_identity_sha256.clone(),
            package_identity_sha256: request.package_identity_sha256.clone(),
            protocol_sha256: migration.protocol_sha256.clone(),
            anchor_identity_sha256: migration.anchor_identity_sha256.clone(),
            lease_directory: migration.lease_directory.clone(),
        })
    }

    fn remember_retired(&mut self, domain: &str, generation: &str, identity: &str) {
        if self.retired_seen.is_empty() { self.retired_seen.resize(RETIRED_SEEN_WORDS, 0); }
        for bit in retired_seen_positions(domain, generation, identity) {
            let word=&mut self.retired_seen[bit / u64::BITS as usize];
            let mask=1u64 << (bit % u64::BITS as usize);
            if *word & mask == 0 { self.retired_seen_bits += 1; *word |= mask; }
        }
    }

    fn was_retired(&self, domain: &str, generation: &str, identity: &str) -> bool {
        !self.retired_seen.is_empty() && retired_seen_positions(domain, generation, identity).into_iter().all(|bit|
            self.retired_seen[bit / u64::BITS as usize] & (1u64 << (bit % u64::BITS as usize)) != 0)
    }

    fn retired_history_saturation_permille(&self) -> usize {
        self.retired_seen_bits.saturating_mul(1000) / (RETIRED_SEEN_WORDS * u64::BITS as usize)
    }

    fn retired_history_refusal(&self, error: &str) -> Value {
        json!({"ok":false,"error":error,
            "historySeenOperations":self.retired_seen_operations,
            "historySetBits":self.retired_seen_bits,
            "historyCapacityBits":RETIRED_SEEN_WORDS * u64::BITS as usize,
            "historySaturationThresholdPermille":RETIRED_SEEN_SATURATION_PERMILLE,
            "historySaturationPermille":self.retired_history_saturation_permille()})
    }

    fn retired_history_saturated(&self) -> bool {
        self.retired_history_saturation_permille() >= RETIRED_SEEN_SATURATION_PERMILLE
    }

    fn roll_retired_history_generation(&mut self) {
        // Operation admission is accepted only for the current generation, and
        // a known generation can never become current again. Reuse the bounded
        // probabilistic capacity for the successor while retaining exact
        // tombstones for late settlement and replay evidence.
        self.retired_seen.fill(0);
        self.retired_seen_operations = 0;
        self.retired_seen_bits = 0;
    }

    #[cfg(test)]
    pub(crate) fn force_retired_history_saturation_for_test(&mut self) {
        self.retired_seen = vec![u64::MAX; RETIRED_SEEN_WORDS];
        self.retired_seen_bits = RETIRED_SEEN_WORDS * u64::BITS as usize;
        self.retired_seen_operations = self.retired_seen_operations.max(1);
    }

    #[cfg(test)]
    pub(crate) fn retired_exact_record_count_for_test(&self) -> usize {
        self.retired.len()
    }

    fn retire_released(&mut self, key: &(String, String), settlement_response: Option<Value>) {
        let Some(record) = self.records.remove(key) else { return; };
        debug_assert_eq!(record.phase, OperationPhase::Released);
        self.retired_seen_operations = self.retired_seen_operations.saturating_add(1);
        self.remember_retired("operation", &record.generation, &record.operation_id);
        self.remember_retired("admission", &record.generation, &record.scope.admission_request_id);
        let retired = RetiredOperationRecord {
            scope: record.scope,
            run_id: record.run_id,
            journal_log_id: record.journal_log_id,
            nonce: record.nonce,
            recovery_digest: record.recovery_digest,
            settlement_response,
            receipts: record.receipts,
        };
        if self.retired.insert(key.clone(), retired).is_none() {
            self.retired_order.push_back(key.clone());
        }
        // Released work carries no live permit or process handle. Keep only the
        // compact exact-replay evidence, in insertion order, under a hard cap.
        while self.retired_order.len() > RETIRED_OPERATION_REPLAY_WINDOW {
            if let Some(expired) = self.retired_order.pop_front() {
                self.retired.remove(&expired);
            }
        }
    }

    fn retired_operation_replay(&self, key: &(String, String), sequence: u64, digest: &str) -> Option<Value> {
        let retired = self.retired.get(key)?;
        Some(match retired.receipts.get(&sequence) {
            Some(receipt) if receipt.digest == digest => receipt.response.clone(),
            Some(_) => refusal("backend_operation_replay_conflict"),
            None => refusal("backend_operation_not_live"),
        })
    }

    pub fn unpublished_candidates(&self, generation: &str, after: Option<&(String, String)>) -> Value {
        if self.generation.as_deref() != Some(generation) { return refusal("backend_generation_stale"); }
        let candidates: Vec<_> = self.records.iter().filter(|(key, record)|
            after.is_none_or(|after| *key > after) && record.phase == OperationPhase::Unknown
                && self.generation_is_contained(&record.generation) && !record.ever_executed
                && record.run_id.is_some() && record.journal_log_id.is_some()
                && record.native_creation.is_none() && record.native_process.is_none()).take(3).collect();
        let more = candidates.len() > 2;
        let rows: Vec<_> = candidates.iter().take(2).map(|(_, record)| json!({
            "generation":record.generation,"operationId":record.operation_id,
            "runId":record.run_id,"journalLogId":record.journal_log_id,
            "tenantId":record.scope.tenant_id,"userId":record.scope.user_id,"workspaceId":record.scope.workspace_id,
            "conversationId":record.scope.conversation_id,"origin":record.scope.origin,
            "admissionRequestId":record.scope.admission_request_id,"requestSha256":record.scope.request_sha256,
        })).collect();
        json!({"ok":true,"bindings":rows,"nextCursor":if more {Some(candidates[1].0.clone())}else{None}})
    }

    pub fn settle_unpublished(&mut self, request: &UnpublishedSettlementRequest) -> (Value, bool) {
        if self.generation.as_deref() != Some(&request.generation) { return (refusal("backend_generation_stale"), false); }
        if !self.generation_is_contained(&request.target_generation) { return (refusal("backend_recovery_containment_required"), false); }
        let key = (request.target_generation.clone(), request.operation_id.clone());
        let digest = match unpublished_settlement_digest(request) { Ok(value) => value, Err(error) => return (error, false) };
        let response = json!({"ok":true,"phase":"released","operationId":request.operation_id,"outcome":"unpublished"});
        if let Some(retired) = self.retired.get(&key) {
            if retired.scope != request.scope || retired.run_id.as_deref() != Some(&request.run_id)
                || retired.journal_log_id.as_deref() != Some(&request.journal_log_id) {
                return (refusal("backend_recovery_binding_mismatch"), false);
            }
            return (if retired.recovery_digest.as_deref() == Some(&digest) {
                retired.settlement_response.clone().unwrap_or(response)
            } else { refusal("backend_recovery_replay_conflict") }, false);
        }
        let Some(record) = self.records.get_mut(&key) else { return (refusal("backend_operation_missing"), false); };
        if record.ever_executed || record.native_creation.is_some() || record.native_process.is_some() {
            return (refusal("backend_unpublished_execution_not_excluded"), false);
        }
        if record.scope != request.scope || record.run_id.as_deref() != Some(&request.run_id)
            || record.journal_log_id.as_deref() != Some(&request.journal_log_id) {
            return (refusal("backend_recovery_binding_mismatch"), false);
        }
        if record.phase != OperationPhase::Unknown { return (refusal("backend_recovery_not_unknown"), false); }
        record.phase = OperationPhase::Released;
        record.recovery_digest = Some(digest);
        self.retire_released(&key, Some(response.clone()));
        (response, true)
    }
    pub fn power_activity(&self) -> BackendPowerActivity {
        BackendPowerActivity {
            active_task_count: self.power_work_count(),
            owned_run_ids: self.records.values().filter(|record| record.journal_log_id.is_some())
                .filter_map(|record| record.run_id.clone()).collect(),
        }
    }
    pub fn owns_durable_run(&self, run_id: &str) -> bool {
        self.records.values().any(|record|
            record.journal_log_id.is_some() && record.run_id.as_deref() == Some(run_id))
    }
    /// Whether this live operation holds no native process, created or being created.
    pub fn holds_no_native_process(&self,generation:&str,operation_id:&str)->bool{
        self.records.get(&(generation.to_owned(),operation_id.to_owned())).is_some_and(|r|r.native_creation.is_none()&&r.native_process.is_none())
    }
    pub fn begin_native_spawn(&mut self,request:&NativeSpawnRequest,freezing:bool)->Result<NativeSpawnBegin,Value>{
        if self.generation.as_deref()!=Some(&request.generation){return Err(refusal("backend_generation_stale"));}
        // Leave carrier capacity for cancellation while OS creation is pending.
        if self.records.values().filter(|record|record.native_creation.is_some()).count()>=4 {
            return Err(refusal("backend_process_creation_capacity"));
        }
        let key=(request.generation.clone(),request.operation_id.clone());
        let record=self.records.get_mut(&key).ok_or_else(||refusal("backend_operation_missing"))?;
        if !same_nonce(&record.nonce,&request.permit_nonce)||record.run_id.as_deref()!=Some(&request.run_id)||record.scope.request_sha256!=request.request_sha256{return Err(refusal("backend_operation_permit_mismatch"));}
        let digest=format!("{:x}",Sha256::digest(serde_json::to_vec(request).expect("closed spawn DTO")));
        if let Some((previous,response))=record.native_spawn_receipts.get(&request.attempt_id){return if *previous==digest {Ok(NativeSpawnBegin::Existing(response.clone()))}else{Err(refusal("backend_process_replay_conflict"))};}
        if freezing{return Err(refusal("update_restart_quiescing"));}
        if record.phase!=OperationPhase::Executing||record.native_cancelled.load(Ordering::Acquire){return Err(refusal("backend_execution_permit_not_live"));}
        if let Some((attempt,previous))=&record.native_creation{return Err(refusal(if *attempt==request.attempt_id&&*previous!=digest {"backend_process_replay_conflict"}else{"backend_process_creation_pending"}));}
        if record.native_process.as_ref().is_some_and(|child|!child.physical_settled()){return Err(refusal("backend_process_previous_unsettled"));}
        if record.native_spawn_receipts.len()>=1024{return Err(refusal("backend_process_attempt_capacity"));}
        if !std::path::Path::new(&request.executable).is_absolute()||!std::path::Path::new(&request.cwd).is_absolute()
            || request.executable.contains('\0')||request.cwd.contains('\0')||request.args.iter().any(|v|v.contains('\0'))
            || request.env.iter().any(|(key,value)|key.is_empty()||key.contains(['\0','='])||value.contains('\0')){
            return Err(refusal("backend_process_launch_invalid"));
        }
        record.native_creation=Some((request.attempt_id,digest));
        Ok(NativeSpawnBegin::Create(record.native_cancelled.clone()))
    }

    /// Publish ownership even when the generation changed while CreateProcess
    /// was in progress. The suspended result is then stopped outside this lock.
    pub fn attach_native_creation(&mut self,request:&NativeSpawnRequest,process:Arc<BackendOwnedProcess>,freezing:bool)->bool{
        let current=self.generation.as_deref()==Some(&request.generation);
        let Some(record)=self.records.get_mut(&(request.generation.clone(),request.operation_id.clone()))else{return false;};
        if !record.native_creation.as_ref().is_some_and(|(id,_)|*id==request.attempt_id){return false;}
        record.native_process=Some(process);
        current&&!freezing&&record.phase==OperationPhase::Executing&&!record.native_cancelled.load(Ordering::Acquire)
    }
    pub fn finish_native_creation(&mut self,request:&NativeSpawnRequest,response:Value)->Value{
        let Some(record)=self.records.get_mut(&(request.generation.clone(),request.operation_id.clone()))else{return refusal("backend_operation_missing");};
        let Some((attempt,digest))=record.native_creation.take()else{return refusal("backend_process_creation_missing");};
        if attempt!=request.attempt_id {record.native_creation=Some((attempt,digest));return refusal("backend_process_creation_mismatch");}
        record.native_spawn_receipts.insert(attempt,(digest,response.clone()));response
    }
    pub fn native_process_for_io(&self,request:&NativeIoRequest)->Result<Arc<BackendOwnedProcess>,Value>{
        if self.generation.as_deref()!=Some(&request.generation){return Err(refusal("backend_generation_stale"));}
        let record=self.records.get(&(request.generation.clone(),request.operation_id.clone())).ok_or_else(||refusal("backend_operation_missing"))?;
        if !same_nonce(&record.nonce,&request.permit_nonce)||record.phase==OperationPhase::Released{return Err(refusal("backend_operation_permit_mismatch"));}
        record.native_process.as_ref().filter(|child|child.identity()==request.process_identity).cloned().ok_or_else(||refusal("backend_process_identity_mismatch"))
    }
    pub fn cancel_native_process(&mut self,request:&NativeCancelRequest)->Result<Option<Arc<BackendOwnedProcess>>,Value>{
        if self.generation.as_deref()!=Some(&request.generation)||(request.target_generation!=request.generation&&!self.generation_is_contained(&request.target_generation)){return Err(refusal("backend_generation_stale"));}
        let key=(request.target_generation.clone(),request.operation_id.clone());
        if let Some(retired)=self.retired.get(&key){
            if !same_nonce(&retired.nonce,&request.permit_nonce){return Err(refusal("backend_operation_permit_mismatch"));}
            if request.process_identity.is_some(){return Err(refusal("backend_process_identity_mismatch"));}
            if !request.cancel_operation{return Err(refusal("backend_process_identity_required"));}
            return Ok(None);
        }
        let record=self.records.get_mut(&key).ok_or_else(||refusal("backend_operation_missing"))?;
        if !same_nonce(&record.nonce,&request.permit_nonce){return Err(refusal("backend_operation_permit_mismatch"));}
        if let Some(identity)=request.process_identity {if !record.native_process.as_ref().is_some_and(|child|child.identity()==identity){return Err(refusal("backend_process_identity_mismatch"));}}
        else if !request.cancel_operation {return Err(refusal("backend_process_identity_required"));}
        if request.cancel_operation {record.native_cancelled.store(true,Ordering::Release);}
        Ok(record.native_process.clone())
    }
    pub fn cancel_pending_creations_for_freeze(&self){
        for record in self.records.values(){
            if record.native_creation.is_some(){record.native_cancelled.store(true,Ordering::Release);}
            if let Some(child)=&record.native_process {if child.is_suspended(){child.cancel();}}
        }
    }
    pub fn contained_native_processes(&self)->Vec<Arc<BackendOwnedProcess>>{
        self.records.values().filter(|r|self.generation_is_contained(&r.generation)).filter_map(|r|r.native_process.clone()).filter(|child|!child.is_empty()).collect()
    }
    pub fn settle_contained(&mut self, request: &ContainedSettlementRequest) -> (Value, bool) {
        self.settle_verified(request,true)
    }
    pub fn settle_current(&mut self,request:&ContainedSettlementRequest)->(Value,bool){
        self.settle_verified(request,false)
    }
    fn replay_retired_settlement(&self, request: &ContainedSettlementRequest, recovery: bool) -> Option<Value> {
        let retired = self.retired.get(&(request.target_generation.clone(), request.operation_id.clone()))?;
        if self.generation.as_deref() != Some(&request.generation) {
            return Some(refusal("backend_generation_stale"));
        }
        if (recovery && !self.generation_is_contained(&request.target_generation))
            || (!recovery && request.target_generation != request.generation) {
            return Some(refusal(if recovery { "backend_recovery_containment_required" } else { "backend_generation_stale" }));
        }
        if retired.scope != request.scope || retired.run_id.as_deref() != Some(&request.run_id)
            || retired.journal_log_id.as_deref() != Some(&request.journal_log_id) {
            return Some(refusal("backend_recovery_binding_mismatch"));
        }
        let digest = match verified_settlement_digest(request) { Ok(value) => value, Err(error) => return Some(error) };
        Some(if retired.recovery_digest.as_deref() == Some(&digest) {
            retired.settlement_response.clone().unwrap_or_else(|| refusal("backend_operation_missing"))
        } else { refusal("backend_recovery_replay_conflict") })
    }
    fn validate_settlement(&self, request: &ContainedSettlementRequest, recovery: bool) -> Result<String, Value> {
        if self.generation.as_deref() != Some(&request.generation) {
            return Err(refusal("backend_generation_stale"));
        }
        if recovery && !self.generation_is_contained(&request.target_generation) { // #82/#89: a generation never held here is not pending.
            return Err(refusal(if self.known_generations.contains(&request.target_generation) { "backend_recovery_containment_required" } else { "backend_recovery_generation_unknown" }));
        }
        if !recovery && request.target_generation != request.generation {
            return Err(refusal("backend_generation_stale"));
        }
        let record = self.records.get(&(request.target_generation.clone(), request.operation_id.clone()))
            .ok_or_else(|| refusal("backend_operation_missing"))?;
        if record.native_creation.is_some() { return Err(refusal("backend_recovery_native_process_pending")); }
        if record.scope != request.scope || record.run_id.as_deref() != Some(&request.run_id)
            || record.journal_log_id.as_deref() != Some(&request.journal_log_id) {
            return Err(refusal("backend_recovery_binding_mismatch"));
        }
        let digest = verified_settlement_digest(request)?;
        if let Some(previous) = &record.recovery_digest {
            if previous != &digest { return Err(refusal("backend_recovery_replay_conflict")); }
        } else if record.phase != if recovery { OperationPhase::Unknown } else { OperationPhase::Releasing } {
            return Err(refusal("backend_recovery_not_unknown"));
        }
        Ok(digest)
    }

    pub fn contained_settlement_process(&self, request: &ContainedSettlementRequest) -> Result<Option<Arc<BackendOwnedProcess>>, Value> {
        if let Some(response) = self.replay_retired_settlement(request, true) {
            return if response.get("ok").and_then(Value::as_bool) == Some(true) { Ok(None) } else { Err(response) };
        }
        self.validate_settlement(request, true)?;
        let record = &self.records[&(request.target_generation.clone(), request.operation_id.clone())];
        if record.native_process.as_ref().is_some_and(|child| !child.is_empty()) {
            return Err(refusal("backend_recovery_native_process_pending"));
        }
        Ok(record.native_process.clone())
    }

    fn settle_verified(&mut self, request: &ContainedSettlementRequest, recovery: bool) -> (Value, bool) {
        if let Some(response) = self.replay_retired_settlement(request, recovery) { return (response, false); }
        let digest = match self.validate_settlement(request, recovery) { Ok(digest) => digest, Err(error) => return (error, false) };
        let record = self.records.get_mut(&(request.target_generation.clone(), request.operation_id.clone())).expect("validated operation");
        if let Some(parked) = parked::park(record, &digest, recovery) { return parked; } // #81
        if record.native_process.as_ref().is_some_and(|child| !child.physical_settled()) {
            return (refusal("backend_recovery_native_process_pending"), false);
        }
        let response = json!({"ok":true,"generation":request.target_generation,"operationId":request.operation_id,"phase":"released",
            "discardedRetiredOutput":record.native_process.as_ref().is_some_and(|child| child.retired_output_discarded())});
        record.phase = OperationPhase::Released;
        record.recovery_digest = Some(digest);
        let key=(request.target_generation.clone(),request.operation_id.clone());
        self.retire_released(&key,Some(response.clone()));
        (response, true)
    }
    pub fn retire_generation(&mut self, generation: &str) -> bool {
        if self.generation.as_deref() != Some(generation) { return false; }
        parked::orphan_live_work(&mut self.records);
        self.generation = None;
        true
    }
    /// Native supervisor registration only; the callback protocol has no such method.
    /// Retirement never asserts that a child/process/persistence obligation died.
    pub fn register_generation(&mut self, generation: &str) -> Result<bool, &'static str> {
        self.register_generation_owned(generation, None)
    }

    pub fn register_generation_owned(&mut self, generation: &str, owner: Option<uuid::Uuid>) -> Result<bool, &'static str> {
        if !valid_id(generation) {
            return Err("backend_generation_invalid");
        }
        if self.generation.as_deref() == Some(generation) {
            return if self.generation_owners.get(generation) == Some(&owner) { Ok(false) } else { Err("backend_generation_owner_conflict") };
        }
        if self.known_generations.contains(generation) {
            return Err("backend_generation_reused");
        }
        if self.known_generations.len() >= MAX_KNOWN_GENERATIONS {
            return Err("backend_generation_capacity");
        }
        parked::orphan_live_work(&mut self.records);
        self.roll_retired_history_generation();
        self.generation = Some(generation.to_owned());
        self.known_generations.insert(generation.to_owned());
        self.generation_owners.insert(generation.to_owned(), owner);
        Ok(true)
    }

    /// Native typed evidence only. Physical containment does NOT settle work:
    /// journal/projection recovery remains a separate blocking obligation.
    pub fn record_containment(&mut self, receipt: &crate::contained_process::ContainmentReceipt) -> Result<bool, &'static str> {
        let matched = self.generation_owners.iter().filter(|(_, owner)| **owner == Some(receipt.identity())).map(|(generation, _)| generation.clone()).collect::<Vec<_>>();
        if matched.is_empty() { return Err("backend_containment_owner_mismatch"); }
        let mut changed = false;
        for generation in matched {
            changed |= self.retire_generation(&generation);
            changed |= self.contained_generations.insert(generation);
        }
        Ok(changed)
    }

    pub fn generation_is_contained(&self, generation: &str) -> bool { self.contained_generations.contains(generation) }
    pub fn generation_matches_containment(&self,generation:&str,receipt:&crate::contained_process::ContainmentReceipt)->bool {
        self.generation_owners.get(generation)==Some(&Some(receipt.identity()))
    }

    pub fn outstanding(&self) -> usize { self.records.values().filter(|r| !parked::settled(r.phase)).count() }
    pub fn has_unknown(&self) -> bool {
        self.records
            .values()
            .any(|r| r.phase == OperationPhase::Unknown)
    }

    /// Caller must hold the ONE update/activity mutex and authenticate generation
    /// through the private callback lane before calling this method. Scope strings
    /// describe backend-authorized work; they do not authorize it here.
    pub fn apply(&mut self, request: &OperationRequest, freezing: bool) -> (Value, bool) {
        if request.protocol_version != 1 || !valid_id(&request.operation_id) {
            return (refusal("backend_operation_request_invalid"), false);
        }
        if self.generation.as_deref() != Some(request.generation.as_str()) {
            return (refusal("backend_generation_stale"), false);
        }
        let body = serde_json::to_vec(request).expect("closed operation DTO serializes");
        let digest = format!("{:x}", Sha256::digest(body));
        let key = (request.generation.clone(), request.operation_id.clone());
        if let Some(response) = self.retired_operation_replay(&key, request.sequence, &digest) {
            return (response, false);
        }
        if let Some(record) = self.records.get(&key) {
            if let Some(receipt) = record.receipts.get(&request.sequence) {
                return (
                    if receipt.digest == digest {
                        receipt.response.clone()
                    } else {
                        refusal("backend_operation_replay_conflict")
                    },
                    false,
                );
            }
            if request.sequence <= record.last_sequence {
                return (refusal("backend_operation_sequence_retired"), false);
            }
            if record.last_sequence.checked_add(1) != Some(request.sequence) {
                return (refusal("backend_operation_sequence_gap"), false);
            }
            if matches!(
                record.phase,
                OperationPhase::Released | OperationPhase::Unknown
            ) {
                return (refusal("backend_operation_not_live"), false);
            }
        } else {
            let (scope, durable_binding) = match &request.command {
                OperationCommand::Reserve { scope } => (scope, None),
                OperationCommand::ReserveRun { scope, run_id, journal_log_id } => {
                    if !valid_id(run_id) || !valid_id(journal_log_id) {
                        return (refusal("backend_operation_run_binding_invalid"), false);
                    }
                    (scope, Some((run_id.clone(), journal_log_id.clone())))
                },
                _ => return (refusal("backend_operation_missing"), false),
            };
            if request.sequence != 0 {
                return (refusal("backend_operation_sequence_gap"), false);
            }
            if freezing {
                return (refusal("update_restart_quiescing"), false);
            }
            if self.has_unknown() {
                return (refusal("backend_operation_reconciliation_required"), false);
            }
            if !valid_digest(&scope.request_sha256)
                || [
                    &scope.tenant_id,
                    &scope.user_id,
                    &scope.workspace_id,
                    &scope.conversation_id,
                    &scope.admission_request_id,
                ]
                .iter()
                .any(|v| !valid_id(v))
            {
                return (refusal("backend_operation_scope_invalid"), false);
            }
            if self.records.values().any(|r| {
                r.generation == request.generation
                    && r.scope.admission_request_id == scope.admission_request_id
            }) || self.retired.iter().any(|((generation,_),r)| {
                generation == &request.generation && r.scope.admission_request_id == scope.admission_request_id
            }) {
                return (refusal("backend_admission_already_reserved"), false);
            }
            if self.retired_history_saturated() {
                return (self.retired_history_refusal("backend_operation_history_saturated"), false);
            }
            if self.was_retired("operation", &request.generation, &request.operation_id) {
                return (self.retired_history_refusal("backend_operation_retired_or_history_collision"), false);
            }
            if self.was_retired("admission", &request.generation, &scope.admission_request_id) {
                return (self.retired_history_refusal("backend_admission_retired_or_history_collision"), false);
            }
            if self.records.len() >= MAX_ACTIVE_OPERATIONS {
                return (refusal("backend_operation_capacity"), false);
            }
            self.records.insert(
                key.clone(),
                OperationRecord {
                    generation: request.generation.clone(),
                    operation_id: request.operation_id.clone(),
                    scope: scope.clone(),
                    phase: if durable_binding.is_some() { OperationPhase::Admitted } else { OperationPhase::Reserved },
                    run_id: durable_binding.as_ref().map(|(run, _)| run.clone()),
                    journal_log_id: durable_binding.map(|(_, journal)| journal),
                    nonce: uuid::Uuid::new_v4().to_string(),
                    last_sequence: 0,
                    ever_executed: false,
                    recovery_digest: None,
                    native_cancelled:Arc::new(AtomicBool::new(false)),native_creation:None,native_process:None,native_spawn_receipts:BTreeMap::new(),
                    receipts: BTreeMap::new(),
                },
            );
        }
        let record = self.records.get_mut(&key).expect("existing or inserted");
        let mut changed = false;
        match &request.command {
            OperationCommand::Reserve { .. } | OperationCommand::ReserveRun { .. } => {
                if request.sequence != 0 {
                    return (refusal("backend_operation_already_reserved"), false);
                }
                changed = true;
            }
            command => {
                let nonce = match command {
                    OperationCommand::BindRun { permit_nonce, .. }
                    | OperationCommand::BindDurableRun { permit_nonce, .. }
                    | OperationCommand::Phase { permit_nonce, .. }
                    | OperationCommand::Renew { permit_nonce }
                    | OperationCommand::Release { permit_nonce, .. } => permit_nonce,
                    OperationCommand::Reserve { .. } | OperationCommand::ReserveRun { .. } => unreachable!(),
                };
                if !same_nonce(&record.nonce, nonce) {
                    return (refusal("backend_operation_permit_mismatch"), false);
                }
                match command {
                    OperationCommand::BindDurableRun { run_id, journal_log_id, .. } => {
                        if !valid_id(run_id) || !valid_id(journal_log_id)
                            || record.run_id.is_some() || record.phase != OperationPhase::Reserved {
                            return (refusal("backend_operation_run_binding_conflict"), false);
                        }
                        record.run_id = Some(run_id.clone());
                        record.journal_log_id = Some(journal_log_id.clone());
                        record.phase = OperationPhase::Admitted;
                        changed = true;
                    }
                    OperationCommand::BindRun { run_id, .. } => {
                        if !valid_id(run_id)
                            || record.run_id.is_some()
                            || record.phase != OperationPhase::Reserved
                        {
                            return (refusal("backend_operation_run_binding_conflict"), false);
                        }
                        record.run_id = Some(run_id.clone());
                        record.phase = OperationPhase::Admitted;
                        changed = true;
                    }
                    OperationCommand::Phase { phase, .. } => {
                        let allowed = matches!(
                            (record.phase, *phase),
                            (OperationPhase::Admitted, OperationPhase::Executing)
                                | (OperationPhase::Executing, OperationPhase::Persisting)
                                | (OperationPhase::Persisting, OperationPhase::Releasing)
                                | (
                                    OperationPhase::Reserved | OperationPhase::Admitted,
                                    OperationPhase::Releasing
                                )
                        );
                        if !allowed {
                            return (refusal("backend_operation_phase_invalid"), false);
                        }
                        record.phase = *phase;
                        record.ever_executed |= *phase == OperationPhase::Executing;
                        changed = true;
                    }
                    OperationCommand::Release { settlement, .. } => {
                        if record.native_creation.is_some()||record.native_process.as_ref().is_some_and(|child|!child.physical_settled()) {
                            return (refusal("backend_process_settlement_required"),false);
                        }
                        if record.journal_log_id.is_some(){return (refusal("backend_operation_verified_settlement_required"),false);}
                        if record.phase != OperationPhase::Releasing {
                            return (refusal("backend_operation_settlement_required"), false);
                        }
                        let valid = match settlement {
                            Settlement::NeverDispatched => !record.ever_executed,
                            Settlement::Committed { receipt_sha256 }
                            | Settlement::RecoveryRecorded { receipt_sha256 } => {
                                valid_digest(receipt_sha256)
                            }
                        };
                        if !valid {
                            return (refusal("backend_operation_settlement_invalid"), false);
                        }
                        record.phase = OperationPhase::Released;
                        changed = true;
                    }
                    OperationCommand::Renew { .. } => {}
                    OperationCommand::Reserve { .. } | OperationCommand::ReserveRun { .. } => unreachable!(),
                }
            }
        }
        record.last_sequence = request.sequence;
        let response = json!({"ok":true,"generation":record.generation,"operationId":record.operation_id,
            "permitNonce":record.nonce,"sequence":request.sequence,"phase":record.phase,"runId":record.run_id});
        record.receipts.insert(
            request.sequence,
            ReplayReceipt {
                digest,
                response: response.clone(),
            },
        );
        // Reserve's nonce receipt and the latest replay window remain. Retired
        // sequence retries refuse; they never apply another mutation or revive work.
        while record.receipts.len() > REPLAY_WINDOW + 1 {
            let retired = *record
                .receipts
                .keys()
                .find(|&&seq| seq != 0)
                .expect("non-reserve receipt");
            record.receipts.remove(&retired);
        }
        let released = record.phase == OperationPhase::Released;
        if released { self.retire_released(&key, None); }
        (response, changed)
    }

    pub fn claims(&self) -> Vec<Value> {
        self.records.values().filter(|r| !parked::settled(r.phase)).map(|r| json!({
            "ownerId":format!("backend:{}",r.generation),"workId":r.operation_id,"kind":"backend_operation",
            "phase":if r.native_creation.is_some(){json!("spawning")}else{json!(r.phase)},"runId":r.run_id,
        })).collect()
    }

    /// Fresh final-spawn check, NEVER a cached mutation receipt. Replaying an
    /// old admitted/executing receipt after settlement is not a live permit.
    pub(crate) fn custody_can_seal(&self,binding:&super::agent_turn_custody::CustodyBinding,nonce:Option<&str>)->bool{
        let key=(binding.generation.clone(),binding.operation_id.clone());
        if let Some(record)=self.records.get(&key){
            if record.run_id.as_deref()!=Some(&binding.run_id)||record.scope.request_sha256!=binding.request_sha256||record.native_creation.is_some(){return false}
            return record.phase!=OperationPhase::Executing||nonce.is_some_and(|n|same_nonce(&record.nonce,n));
        }
        if let Some(record)=self.retired.get(&key){return record.run_id.as_deref()==Some(&binding.run_id)&&record.scope.request_sha256==binding.request_sha256}
        // A replacement authenticated native generation cannot accept an old
        // generation's private permit. The old producer may still be alive,
        // while every writer must independently prove its complete OS closure.
        self.generation.as_deref().is_some_and(|current|current!=binding.generation)
    }
    pub fn execution_is_live(
        &self,
        generation: &str,
        operation_id: &str,
        nonce: &str,
        run_id: &str,
        request_sha256: &str,
    ) -> bool {
        self.generation.as_deref() == Some(generation)
            && self
                .records
                .get(&(generation.to_owned(), operation_id.to_owned()))
                .is_some_and(|r| {
                    r.phase == OperationPhase::Executing
                        && !r.native_cancelled.load(Ordering::Acquire)
                        && same_nonce(&r.nonce, nonce)
                        && r.run_id.as_deref() == Some(run_id)
                        && r.scope.request_sha256 == request_sha256
                })
    }

    /// Power projection is deliberately narrower than restart admission. The
    /// reserved create/input gap blocks restart but is not executing work.
    pub fn power_work_count(&self) -> usize {
        self.records
            .values()
            .filter(|r| {
                if r.phase == OperationPhase::Unknown && self.generation_is_contained(&r.generation)
                    && r.native_creation.is_none() && r.native_process.as_ref().is_none_or(|child| child.is_empty()) {
                    return false;
                }
                matches!(
                    r.phase,
                    OperationPhase::Executing
                        | OperationPhase::Persisting
                        | OperationPhase::Releasing
                        | OperationPhase::Unknown
                )
            })
            .count()
    }
}
