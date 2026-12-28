//! Durable native custody for one immutable agent-turn execution.
//! This metadata carries OS ownership evidence; project bytes remain in fs-journal.
use codevalanche_fs_journal::{
    atomic::{write_atomic, AtomicWriteOptions},
    lock, FsLimits,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[path = "agent_turn_custody_owner.rs"]
mod owner;
/// Finished writer scopes kept per work folder; older ones are removed when a run starts.
const KEEP_CLOSED: usize = 64;
use serde_json::Value;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CustodyBinding {
    pub generation: String,
    pub operation_id: String,
    pub run_id: String,
    pub request_sha256: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CustodyRef {
    pub turn_id: String,
    pub binding: CustodyBinding,
    pub ticket: String,
    pub kind: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CustodyOwner {
    pub pid: u32,
    pub birth: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CustodyAttempt {
    pub attempt_id: uuid::Uuid,
    pub process_identity: uuid::Uuid,
    pub pid: u32,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coalition_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guardian_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guardian_birth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_birth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_ready: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_launch_failed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_released: Option<bool>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CustodyRecord {
    pub format: String,
    pub workspace_root: PathBuf,
    pub turn_id: String,
    pub binding: CustodyBinding,
    pub ticket: String,
    pub kind: String,
    pub owner: CustodyOwner,
    pub phase: String,
    pub attempts: Vec<CustodyAttempt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller_birth: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_turn_id: Option<String>,
}
/// A proof file from before item 28 may still carry `producerRevoked`; it is ignored.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CustodyProof {
    pub format: String,
    pub workspace_root: PathBuf,
    pub turn_id: String,
    pub binding: CustodyBinding,
    pub ticket: String,
    pub proof_token: String,
    pub kind: String,
    pub attempts: Vec<ClosedAttempt>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ClosedAttempt {
    pub attempt_id: uuid::Uuid,
    pub process_identity: uuid::Uuid,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JobOwnerLease {
    writer: CustodyRef,
    format: String,
    workspace_root: PathBuf,
    process_identity: uuid::Uuid,
    owner: CustodyOwner,
    turn_id: String,
    binding: CustodyBinding,
}
#[derive(Clone)]
pub(crate) struct CustodyStore {
    root: PathBuf,
    dir: PathBuf,
    limits: FsLimits,
}
impl CustodyStore {
    pub(crate) fn open(profile: &Path, workspace: &Path) -> Result<Self, String> {
        let root = fs::canonicalize(workspace).map_err(err)?;
        fs::create_dir_all(profile).map_err(err)?;
        let profile = fs::canonicalize(profile).map_err(err)?;
        if profile.starts_with(&root) {
            return Err("turn_custody_profile_inside_workspace".into());
        }
        let key = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
        let dir = profile.join("agent-turns").join(key).join("custody");
        fs::create_dir_all(&dir).map_err(err)?;
        Ok(Self {
            root,
            dir,
            limits: FsLimits {
                max_file_bytes: 1024 * 1024,
                ..FsLimits::DEFAULT
            },
        })
    }
    pub(crate) fn acquire(
        &self,
        logical: &str,
        binding: &CustodyBinding,
        owner: CustodyOwner,
    ) -> Result<CustodyRef, String> {
        let _guard = self.guard()?;
        let index = self.dir.join(format!(
            "current-{}.json",
            instance_id(logical, binding, "")
        ));
        if index.exists() {
            let current: CustodyRef = self.read_json(&index)?;
            // A lost/uncontrolled writer record is not evidence of an empty
            // launch history. Keep its dangling index instead of overwriting it.
            let r = self.read_optional(&current.turn_id)?.ok_or("fn3_custody_missing")?;
            self.validate(&r, &current.turn_id, binding)?;
            if r.ticket != current.ticket || current.binding != *binding || current.kind != r.kind {
                return Err("turn_custody_ticket_mismatch".into());
            }
            if matches!(r.phase.as_str(), "prepared" | "armed") && r.owner == owner {
                return Ok(current);
            }
        }
        let ticket = uuid::Uuid::new_v4().to_string();
        let id = instance_id(logical, binding, &ticket);
        let kind = if cfg!(windows) { "native" } else { "guardian" }.to_owned();
        let record = CustodyRecord {
            format: "codevalanche.agent-turn-custody/v1".into(),
            workspace_root: self.root.clone(),
            turn_id: id.clone(),
            binding: binding.clone(),
            ticket,
            kind,
            owner,
            phase: "prepared".into(),
            attempts: vec![],
            controller_pid: Some(std::process::id()),
            controller_birth: Some(CustodyOwner::observe(std::process::id())?.birth),
            logical_turn_id: Some(logical.into()),
        };
        self.prune_closed(KEEP_CLOSED);
        self.write(&self.record_path(&id)?, &record)?;
        let reference = reference(&record);
        self.write(&index, &reference)?;
        Ok(reference)
    }
    pub(crate) fn prepare(
        &self,
        id: &str,
        binding: &CustodyBinding,
        owner: CustodyOwner,
    ) -> Result<CustodyRef, String> {
        let _guard = self.guard()?;
        let path = self.record_path(id)?;
        if path.exists() {
            let old = self.read(id)?;
            self.validate(&old, id, binding)?;
            return Ok(reference(&old));
        }
        let record = CustodyRecord {
            format: "codevalanche.agent-turn-custody/v1".into(),
            workspace_root: self.root.clone(),
            turn_id: id.into(),
            binding: binding.clone(),
            ticket: uuid::Uuid::new_v4().to_string(),
            kind: "native".into(),
            owner,
            phase: "prepared".into(),
            attempts: vec![],
            controller_pid: None,
            controller_birth: None,
            logical_turn_id: None,
        };
        self.write(&path, &record)?;
        Ok(reference(&record))
    }
    /// A failed snapshot must never gate a valid official CLI launch. Remove
    /// its proof authority durably before continuing without a captured turn.
    pub(crate) fn invalidate_before_untracked_launch(
        &self,
        reference: &CustodyRef,
    ) -> Result<(), String> {
        let _guard = self.guard()?;
        let mut record = self.read(&reference.turn_id)?;
        self.validate(&record, &reference.turn_id, &reference.binding)?;
        if record.ticket != reference.ticket
            || record.kind != reference.kind
            || record.phase == "closed"
        {
            return Err("turn_custody_ticket_mismatch".into());
        }
        self.invalidate_record(&mut record)
    }
    fn invalidate_record(&self, record: &mut CustodyRecord) -> Result<(), String> {
        record.phase = "uncontrolled".into();
        if self
            .write(&self.record_path(&record.turn_id)?, record)
            .is_err()
        {
            // Unlinking an unusable authority also works on a full filesystem.
            fs::remove_file(self.record_path(&record.turn_id)?).map_err(err)?;
            #[cfg(unix)]
            fs::File::open(&self.dir)
                .and_then(|file| file.sync_all())
                .map_err(err)?;
        }
        Ok(())
    }
    pub(crate) fn read(&self, id: &str) -> Result<CustodyRecord, String> {
        self.read_json(&self.record_path(id)?)
    }
    /// Exact native instances for one logical file interval. The launch guard
    /// keeps discovery consistent; closure is still proved separately per instance.
    pub(crate) fn for_logical_turn(&self, logical: &str, owner_pid: u32) -> Result<Vec<CustodyRecord>, String> {
        let _guard = self.guard()?;
        let mut records = Vec::new();
        let mut count = 0usize;
        let check = |record: &CustodyRecord| -> Result<(), String> {
            if binding_logical_turn(&record.binding) != logical { return Err("turn_custody_binding_mismatch".into()); }
            if record.logical_turn_id.as_deref().unwrap_or(&record.turn_id) != logical { return Err("turn_custody_binding_mismatch".into()); }
            if record.owner.pid != owner_pid { return Err("turn_custody_owner_mismatch".into()); }
            Ok(())
        };
        for entry in fs::read_dir(&self.dir).map_err(err)? {
            let entry = entry.map_err(err)?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { return Err("turn_custody_id_invalid".into()) };
            let Some(id) = name.strip_suffix(".json") else { continue };
            if id.ends_with(".closed") { continue; }
            count += 1;
            if count > 4096 { return Err("turn_custody_attempt_capacity".into()); }
            if id.starts_with("current-") {
                let current: CustodyRef = self.read_json(&entry.path())?;
                if binding_logical_turn(&current.binding) != logical { continue; }
                if id != format!("current-{}", instance_id(logical, &current.binding, "")) {
                    return Err("turn_custody_binding_mismatch".into());
                }
                let record = self.read_optional(&current.turn_id)?.ok_or("fn3_custody_missing")?;
                self.validate(&record, &current.turn_id, &current.binding)?;
                if record.ticket != current.ticket || record.kind != current.kind { return Err("turn_custody_ticket_mismatch".into()); }
                check(&record)?;
                records.push(record);
                continue;
            }
            let record = self.read(id)?;
            self.validate(&record, id, &record.binding)?;
            if record.logical_turn_id.as_deref().unwrap_or(&record.turn_id) == logical {
                check(&record)?;
                records.push(record);
            }
        }
        records.sort_by(|left,right| left.turn_id.cmp(&right.turn_id));
        records.dedup_by(|left,right| left.turn_id == right.turn_id);
        if records.is_empty() { return Err("fn3_custody_missing".into()); }
        Ok(records)
    }
    pub(crate) fn read_optional(&self, id: &str) -> Result<Option<CustodyRecord>, String> {
        if self.record_path(id)?.exists() {
            self.read(id).map(Some)
        } else {
            Ok(None)
        }
    }
    pub(crate) fn prepare_attempt(
        &self,
        expected: &CustodyRef,
        attempt_id: uuid::Uuid,
        process_identity: uuid::Uuid,
    ) -> Result<AttemptLease, String> {
        let guard = self.guard()?;
        let id = &expected.turn_id;
        let mut record = self.read(id)?;
        self.validate(&record, id, &expected.binding)?;
        if record.ticket != expected.ticket || record.kind != expected.kind {
            return Err("turn_custody_ticket_mismatch".into());
        }
        if !matches!(record.phase.as_str(), "prepared" | "armed") {
            return Err("turn_custody_closed".into());
        }
        if record.attempts.len() >= 1024 {
            return Err("turn_custody_attempt_capacity".into());
        }
        if record
            .attempts
            .iter()
            .any(|a| a.attempt_id == attempt_id || a.process_identity == process_identity)
        {
            return Err("turn_custody_attempt_replayed".into());
        }
        record.attempts.push(CustodyAttempt {
            attempt_id,
            process_identity,
            pid: std::process::id(),
            phase: "prepared".into(),
            ..Default::default()
        });
        self.write(&self.record_path(id)?, &record)?;
        Ok(AttemptLease {
            store: self.clone(),
            _guard: guard,
            record,
            attempt_id,
        })
    }
    pub(crate) fn prove(
        &self,
        id: &str,
        binding: &CustodyBinding,
        mut verify: impl FnMut(&CustodyAttempt, &CustodyOwner) -> Result<(), String>,
    ) -> Result<CustodyProof, String> {
        let _guard = self.guard()?;
        let mut record = self.read(id)?;
        self.validate(&record, id, binding)?;
        if !matches!(record.phase.as_str(), "prepared" | "armed" | "closed") {
            return Err("turn_custody_uncontrolled".into());
        }
        // Hold the same native launch lock while querying OS ownership and sealing.
        // A creation waiting for this guard observes Closed and never resumes.
        for attempt in &record.attempts {
            let owner = self
                .job_owner(attempt.process_identity)?
                .unwrap_or_else(|| record.owner.clone());
            verify(attempt, &owner)?;
        }
        for attempt in &mut record.attempts {
            attempt.phase = "closed".into()
        }
        record.phase = "closed".into();
        self.write(&self.record_path(id)?, &record)?;
        let proof = CustodyProof {
            format: "codevalanche.agent-turn-closure/v1".into(),
            workspace_root: self.root.clone(),
            turn_id: id.into(),
            binding: record.binding.clone(),
            ticket: record.ticket.clone(),
            proof_token: record.ticket.clone(),
            kind: record.kind.clone(),
            attempts: record
                .attempts
                .iter()
                .map(|a| ClosedAttempt {
                    attempt_id: a.attempt_id,
                    process_identity: a.process_identity,
                })
                .collect(),
        };
        self.write(&self.proof_path(id)?, &proof)?;
        Ok(proof)
    }
    pub(crate) fn transfer_writer(
        &self,
        writer: &CustodyRef,
        next: &CustodyRef,
    ) -> Result<(), String> {
        let _guard = self.guard()?;
        let old = self.read(&writer.turn_id)?;
        let current = self.read(&next.turn_id)?;
        self.validate(&old, &writer.turn_id, &writer.binding)?;
        self.validate(&current, &next.turn_id, &next.binding)?;
        if old.ticket != writer.ticket || current.ticket != next.ticket {
            return Err("turn_custody_ticket_mismatch".into());
        }
        if old.phase == "closed" {
            return Err("turn_custody_writer_closed".into());
        }
        for attempt in &old.attempts {
            self.save_job_owner(attempt.process_identity, &current, Some(writer))?;
        }
        Ok(())
    }
    fn job_owner(&self, identity: uuid::Uuid) -> Result<Option<CustodyOwner>, String> {
        let path = self.dir.join("jobs").join(format!("{identity}.json"));
        if !path.exists() {
            return Ok(None);
        }
        let lease: JobOwnerLease = self.read_json(&path)?;
        if lease.format != "codevalanche.agent-turn-job-owner/v1"
            || lease.workspace_root != self.root
            || lease.process_identity != identity
        {
            return Err("turn_custody_job_owner_mismatch".into());
        }
        Ok(Some(lease.owner))
    }
    fn save_job_owner(
        &self,
        identity: uuid::Uuid,
        record: &CustodyRecord,
        writer: Option<&CustodyRef>,
    ) -> Result<(), String> {
        let lease = JobOwnerLease {
            writer: writer.cloned().unwrap_or_else(|| reference(record)),
            format: "codevalanche.agent-turn-job-owner/v1".into(),
            workspace_root: self.root.clone(),
            process_identity: identity,
            owner: record.owner.clone(),
            turn_id: record.turn_id.clone(),
            binding: record.binding.clone(),
        };
        self.write(
            &self.dir.join("jobs").join(format!("{identity}.json")),
            &lease,
        )
    }
    pub(crate) fn bind_writer(
        &self,
        writer: &CustodyRef,
        identity: uuid::Uuid,
    ) -> Result<(), String> {
        let _guard = self.guard()?;
        let record = self.read(&writer.turn_id)?;
        self.validate(&record, &writer.turn_id, &writer.binding)?;
        if record.ticket != writer.ticket || record.phase == "closed" {
            return Err("turn_custody_binding_mismatch".into());
        }
        self.save_job_owner(identity, &record, Some(writer))
    }
    pub(crate) fn find_writer(
        &self,
        binding: &CustodyBinding,
        identity: uuid::Uuid,
    ) -> Result<CustodyRef, String> {
        let lease: JobOwnerLease =
            self.read_json(&self.dir.join("jobs").join(format!("{identity}.json")))?;
        if lease.workspace_root != self.root
            || lease.process_identity != identity
            || &lease.writer.binding != binding
        {
            return Err("turn_custody_writer_mismatch".into());
        }
        let record = self.read(&lease.writer.turn_id)?;
        self.validate(&record, &lease.writer.turn_id, binding)?;
        if record.ticket != lease.writer.ticket
            || !record
                .attempts
                .iter()
                .any(|a| a.process_identity == identity)
        {
            return Err("turn_custody_writer_mismatch".into());
        }
        Ok(lease.writer)
    }
    pub(crate) fn closed_proof(
        &self,
        id: &str,
        binding: &CustodyBinding,
    ) -> Result<CustodyProof, String> {
        let _guard = self.guard()?;
        self.read_closed_proof(id, binding)
    }
    fn read_closed_proof(
        &self,
        id: &str,
        binding: &CustodyBinding,
    ) -> Result<CustodyProof, String> {
        let record = self.read(id)?;
        self.validate(&record, id, binding)?;
        let proof: CustodyProof = self.read_json(&self.proof_path(id)?)?;
        let attempts = record
            .attempts
            .iter()
            .map(|a| ClosedAttempt {
                attempt_id: a.attempt_id,
                process_identity: a.process_identity,
            })
            .collect::<Vec<_>>();
        if record.phase != "closed"
            || record
                .attempts
                .iter()
                .any(|a| a.phase != "closed" || a.pid == 0)
            || proof.format != "codevalanche.agent-turn-closure/v1"
            || proof.workspace_root != self.root
            || proof.turn_id != id
            || proof.binding != *binding
            || proof.ticket != record.ticket
            || proof.proof_token != record.ticket
            || proof.kind != record.kind
            || proof.attempts != attempts
        {
            return Err("turn_custody_closed_proof_invalid".into());
        }
        Ok(proof)
    }
    fn validate(
        &self,
        record: &CustodyRecord,
        id: &str,
        binding: &CustodyBinding,
    ) -> Result<(), String> {
        if record.format != "codevalanche.agent-turn-custody/v1"
            || record.workspace_root != self.root
            || record.turn_id != id
            || &record.binding != binding
            || uuid::Uuid::parse_str(&record.ticket).is_err()
        {
            return Err("turn_custody_binding_mismatch".into());
        }
        Ok(())
    }
    fn guard(&self) -> Result<lock::LockGuard, String> {
        lock::acquire(
            &self.dir.join("custody.lock"),
            "native turn custody",
            now_ms(),
            &self.limits,
        )
        .map_err(err)
    }
    fn record_path(&self, id: &str) -> Result<PathBuf, String> {
        if codevalanche_fs_journal::TransactionId::parse(id).is_none() {
            return Err("turn_custody_id_invalid".into());
        }
        Ok(self.dir.join(format!("{id}.json")))
    }
    fn proof_path(&self, id: &str) -> Result<PathBuf, String> {
        self.record_path(id)
            .map(|_| self.dir.join(format!("{id}.closed.json")))
    }
    fn read_json<T: serde::de::DeserializeOwned>(&self, path: &Path) -> Result<T, String> {
        let bytes = fs::read(path).map_err(err)?;
        if bytes.len() > self.limits.max_file_bytes as usize {
            return Err("turn_custody_record_too_large".into());
        }
        serde_json::from_slice(&bytes).map_err(err)
    }
    /// Removes the oldest finished writer scopes beyond `keep`, with their
    /// closure, index and job files. A scope that is not closed is kept.
    /// Best effort: a file that cannot be read or removed stays.
    fn prune_closed(&self, keep: usize) {
        let Ok(entries) = fs::read_dir(&self.dir) else { return };
        let mut closed = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json") else { continue };
            if id.ends_with(".closed") || codevalanche_fs_journal::TransactionId::parse(id).is_none() {
                continue;
            }
            let Ok(record) = self.read(id) else { continue };
            if record.phase == "closed" {
                let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(UNIX_EPOCH);
                closed.push((modified, id.to_owned()));
            }
        }
        if closed.len() <= keep {
            return;
        }
        closed.sort();
        let removed: std::collections::BTreeSet<String> =
            closed[..closed.len() - keep].iter().map(|(_, id)| id.clone()).collect();
        let references = |path: &Path| {
            self.read_json::<Value>(path)
                .ok()
                .and_then(|v| v["turnId"].as_str().or(v["writer"]["turnId"].as_str()).map(str::to_owned))
                .is_some_and(|id| removed.contains(&id))
        };
        for dir in [self.dir.clone(), self.dir.join("jobs")] {
            for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                let owned = name
                    .strip_suffix(".closed.json")
                    .or_else(|| name.strip_suffix(".json"))
                    .is_some_and(|id| removed.contains(id));
                if owned || ((name.starts_with("current-") || dir.ends_with("jobs")) && references(&path)) {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    fn write(&self, path: &Path, value: &impl Serialize) -> Result<(), String> {
        let bytes = serde_json::to_vec(value).map_err(err)?;
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {}
            Ok(_) => return Err("turn_custody_unexpected_link".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(err(error)),
        }
        write_atomic(
            path,
            &bytes,
            &AtomicWriteOptions {
                create_parents: true,
                ..AtomicWriteOptions::durable()
            },
            &self.limits,
        )
        .map_err(err)?;
        Ok(())
    }
}
pub(crate) struct AttemptLease {
    store: CustodyStore,
    _guard: lock::LockGuard,
    record: CustodyRecord,
    attempt_id: uuid::Uuid,
}
impl AttemptLease {
    pub(crate) fn invalidate(mut self) -> Result<(), String> {
        self.store.invalidate_record(&mut self.record)
    }
    pub(crate) fn arm(&mut self, pid: u32) -> Result<(), String> {
        let attempt = self
            .record
            .attempts
            .iter_mut()
            .find(|a| a.attempt_id == self.attempt_id)
            .ok_or("turn_custody_attempt_missing")?;
        if pid == 0 {
            return Err("turn_custody_pid_invalid".into());
        }
        attempt.pid = pid;
        attempt.phase = "armed".into();
        self.record.phase = "armed".into();
        self.store
            .save_job_owner(attempt.process_identity, &self.record, None)?;
        self.store
            .write(&self.store.record_path(&self.record.turn_id)?, &self.record)
    }
    pub(crate) fn closed(&mut self) -> Result<(), String> {
        let attempt = self
            .record
            .attempts
            .iter_mut()
            .find(|a| a.attempt_id == self.attempt_id)
            .ok_or("turn_custody_attempt_missing")?;
        attempt.phase = "closed".into();
        self.store
            .write(&self.store.record_path(&self.record.turn_id)?, &self.record)
    }
    pub(crate) fn reference(&self) -> CustodyRef {
        reference(&self.record)
    }
}
// The native workspace turn-id contract, kept independent of the runtime
// crate so the custody authority also remains usable by its isolated harness.
fn binding_logical_turn(binding: &CustodyBinding) -> String {
    let run = &binding.run_id;
    if !run.is_empty() && run.len() <= 64 && run.as_bytes()[0].is_ascii_alphanumeric()
        && run.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'.'|b'_'|b'-')) {
        run.clone()
    } else {
        format!("{:x}", Sha256::digest(run.as_bytes()))
    }
}
pub(crate) fn instance_id(logical: &str, b: &CustodyBinding, ticket: &str) -> String {
    let mut hash = Sha256::new();
    for (i, value) in [
        logical,
        &b.generation,
        &b.operation_id,
        &b.request_sha256,
        ticket,
    ]
    .into_iter()
    .enumerate()
    {
        if i > 0 {
            hash.update([0]);
        }
        hash.update(value.as_bytes());
    }
    format!("{:x}", hash.finalize())
}
fn reference(r: &CustodyRecord) -> CustodyRef {
    CustodyRef {
        turn_id: r.turn_id.clone(),
        binding: r.binding.clone(),
        ticket: r.ticket.clone(),
        kind: r.kind.clone(),
    }
}
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|x| x.as_millis() as i64)
        .unwrap_or(0)
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        base: PathBuf,
        store: CustodyStore,
        binding: CustodyBinding,
        owner: CustodyOwner,
    }
    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!("turn-custody-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(base.join("work")).unwrap();
            let store = CustodyStore::open(&base.join("profile"), &base.join("work")).unwrap();
            Self {
                base,
                store,
                binding: CustodyBinding {
                    generation: uuid::Uuid::new_v4().to_string(),
                    operation_id: uuid::Uuid::new_v4().to_string(),
                    run_id: "run-A".into(),
                    request_sha256: "a".repeat(64),
                },
                owner: CustodyOwner {
                    pid: std::process::id(),
                    birth: "birth-A".into(),
                },
            }
        }
        fn prepare(&self) -> CustodyRef {
            self.store
                .prepare("custody-A", &self.binding, self.owner.clone())
                .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }
    #[test]
    fn prepare_is_durable_and_idempotent_before_child_launch() {
        let f = Fixture::new();
        let first = f.prepare();
        let second = f.prepare();
        assert_eq!(first, second);
        let record = f.store.read("custody-A").unwrap();
        assert_eq!(record.phase, "prepared");
        assert!(record.attempts.is_empty());
        assert_eq!(record.owner, f.owner);
        assert_eq!(record.ticket, first.ticket);
    }
    #[test]
    fn old_generation_or_request_cannot_retarget_custody() {
        let f = Fixture::new();
        let old = f.prepare();
        for key in ["generation", "operation", "request"] {
            let mut b = f.binding.clone();
            match key {
                "generation" => b.generation = "new-generation".into(),
                "operation" => b.operation_id = "new-operation".into(),
                _ => b.request_sha256 = "b".repeat(64),
            }
            assert!(f.store.prepare("custody-A", &b, f.owner.clone()).is_err());
        }
        assert_eq!(f.prepare(), old);
    }
    #[test]
    fn durable_attempt_is_armed_before_resume_and_proof_seals_future_spawns() {
        let f = Fixture::new();
        let r = f.prepare();
        let attempt = uuid::Uuid::new_v4();
        let identity = uuid::Uuid::new_v4();
        {
            let mut lease = f
                .store
                .prepare_attempt(&r, attempt, identity)
                .unwrap();
            let prepared = f.store.read("custody-A").unwrap();
            assert_eq!(prepared.attempts[0].phase, "prepared");
            lease.arm(42).unwrap();
            let armed = f.store.read("custody-A").unwrap();
            assert_eq!(armed.attempts[0].phase, "armed");
            assert_eq!(armed.attempts[0].pid, 42);
        }
        let proof = f
            .store
            .prove("custody-A", &f.binding, |a, o| {
                assert_eq!(o, &f.owner);
                assert_eq!(a.process_identity, identity);
                Ok(())
            })
            .unwrap();
        assert_eq!(proof.proof_token, r.ticket);
        assert_eq!(
            proof.attempts,
            vec![ClosedAttempt {
                attempt_id: attempt,
                process_identity: identity
            }]
        );
        assert_eq!(f.store.read("custody-A").unwrap().phase, "closed");
        assert!(f
            .store
            .prepare_attempt(&r, uuid::Uuid::new_v4(), uuid::Uuid::new_v4())
            .is_err());
    }
    #[test]
    fn one_live_writer_prevents_any_closed_certificate() {
        let f = Fixture::new();
        let r = f.prepare();
        for _ in 0..2 {
            let mut a = f
                .store
                .prepare_attempt(&r, uuid::Uuid::new_v4(), uuid::Uuid::new_v4())
                .unwrap();
            a.arm(42).unwrap();
        }
        let mut calls = 0;
        let failed = f.store.prove("custody-A", &f.binding, |_, _| {
            calls += 1;
            if calls == 2 {
                Err("still-live".into())
            } else {
                Ok(())
            }
        });
        assert!(failed.is_err());
        assert_ne!(f.store.read("custody-A").unwrap().phase, "closed");
        assert!(!f.store.dir.join("custody-A.closed.json").exists());
    }
    #[test]
    fn profile_must_stay_outside_project_and_identifiers_cannot_escape() {
        let base = std::env::temp_dir().join(format!("turn-paths-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        assert!(CustodyStore::open(&base.join("profile"), &base).is_err());
        let f = Fixture::new();
        for id in ["../outside", "/absolute", ".hidden"] {
            assert!(f.store.prepare(id, &f.binding, f.owner.clone()).is_err());
        }
        let _ = fs::remove_dir_all(base);
    }
    #[test]
    fn an_adopted_writer_uses_the_new_live_owner_for_orphan_decisions() {
        let f = Fixture::new();
        let first = f.prepare();
        {
            let mut a = f
                .store
                .prepare_attempt(&first, uuid::Uuid::new_v4(), uuid::Uuid::new_v4())
                .unwrap();
            a.arm(42).unwrap();
        }
        let owner = CustodyOwner {
            pid: 222,
            birth: "new-owner-birth".into(),
        };
        let mut binding = f.binding.clone();
        binding.operation_id = "new-operation".into();
        binding.run_id = "run-B".into();
        let next = f
            .store
            .prepare("custody-B", &binding, owner.clone())
            .unwrap();
        f.store.transfer_writer(&first, &next).unwrap();
        let result = f.store.prove("custody-A", &f.binding, |_, actual| {
            assert_eq!(actual, &owner);
            Err("new-owner-is-alive".into())
        });
        assert!(result.is_err());
        assert!(!f.store.dir.join("custody-A.closed.json").exists());
    }
    #[test]
    fn a_closed_scope_never_reopens_when_the_same_binding_retries() {
        let f = Fixture::new();
        let first = f
            .store
            .acquire("run-A", &f.binding, f.owner.clone())
            .unwrap();
        assert_eq!(
            first,
            f.store
                .acquire("run-A", &f.binding, f.owner.clone())
                .unwrap()
        );
        f.store
            .prove(&first.turn_id, &f.binding, |_, _| Ok(()))
            .unwrap();
        let next = f
            .store
            .acquire("run-A", &f.binding, f.owner.clone())
            .unwrap();
        assert_ne!(first.turn_id, next.turn_id);
        assert_ne!(first.ticket, next.ticket);
        assert_eq!(f.store.read(&first.turn_id).unwrap().phase, "closed");
        assert_eq!(f.store.read(&next.turn_id).unwrap().phase, "prepared");
    }
    #[test]
    fn guardian_prepare_records_its_controller_before_any_attempt() {
        let f = Fixture::new();
        let r = f
            .store
            .acquire("logical", &f.binding, f.owner.clone())
            .unwrap();
        // The guardian is a Unix program: Windows keeps the custody in its own Job.
        assert_eq!(r.kind, if cfg!(windows) { "native" } else { "guardian" });
        if !cfg!(windows) {
            let controller = f.store.read(&r.turn_id).unwrap().controller_pid;
            assert_eq!(controller, Some(std::process::id()));
        }
    }
    #[test]
    fn uncontrolled_scope_is_never_reused_for_a_retry() {
        let f = Fixture::new();
        let r = f
            .store
            .acquire("logical", &f.binding, f.owner.clone())
            .unwrap();
        let mut record = f.store.read(&r.turn_id).unwrap();
        record.phase = "uncontrolled".into();
        f.store
            .write(&f.store.record_path(&r.turn_id).unwrap(), &record)
            .unwrap();
        let next = f
            .store
            .acquire("logical", &f.binding, f.owner.clone())
            .unwrap();
        assert_ne!(r.turn_id, next.turn_id);
        assert!(f
            .store
            .prepare_attempt(&r, uuid::Uuid::new_v4(), uuid::Uuid::new_v4())
            .is_err());
        assert!(f
            .store
            .prove(&r.turn_id, &f.binding, |_, _| Ok(()))
            .is_err());
    }
    #[test]
    fn a_new_run_keeps_only_the_newest_finished_scopes() {
        let f = Fixture::new();
        let mut ids = Vec::new();
        for n in 0..3 {
            let binding = CustodyBinding { run_id: format!("run-{n}"), ..f.binding.clone() };
            let r = f.store.acquire(&format!("logical-{n}"), &binding, f.owner.clone()).unwrap();
            f.store.prove(&r.turn_id, &binding, |_, _| Ok(())).unwrap();
            ids.push(r.turn_id);
        }
        let live = f.store.acquire("live", &f.binding, f.owner.clone()).unwrap();
        f.store.prune_closed(1);
        assert!(!f.store.dir.join(format!("{}.json", ids[0])).exists());
        assert!(!f.store.dir.join(format!("{}.closed.json", ids[1])).exists());
        assert!(f.store.dir.join(format!("{}.json", ids[2])).exists());
        assert!(f.store.dir.join(format!("{}.json", live.turn_id)).exists());
    }
    #[test]
    fn metadata_degradation_cannot_turn_an_untracked_launch_into_empty_closure() {
        let f = Fixture::new();
        let reference = f
            .store
            .acquire("logical", &f.binding, f.owner.clone())
            .unwrap();
        f.store
            .invalidate_before_untracked_launch(&reference)
            .unwrap();
        assert_eq!(
            f.store.read(&reference.turn_id).unwrap().phase,
            "uncontrolled"
        );
        assert!(f
            .store
            .prove(&reference.turn_id, &f.binding, |_, _| Ok(()))
            .is_err());
        assert!(!f.store.proof_path(&reference.turn_id).unwrap().exists());
        let next = f
            .store
            .acquire("logical", &f.binding, f.owner.clone())
            .unwrap();
        assert_ne!(reference.turn_id, next.turn_id);
    }
}
