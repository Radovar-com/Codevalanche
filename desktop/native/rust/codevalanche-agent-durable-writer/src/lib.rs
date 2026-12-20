#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]
#![cfg_attr(not(test), deny(clippy::panic, clippy::todo))]
#![cfg_attr(not(test), deny(clippy::undocumented_unsafe_blocks))]

//! Signed JSONL storage for events already admitted by the runtime kernel.
//! The writer owns disk serialization, exclusive ownership, HMAC verification and recovery.
mod append;
mod disk;
mod encoding;
mod identity;
pub mod masking;
pub mod evidence_fit;
mod worker;
mod checkpoint;
pub use checkpoint::{PayloadHasher, StateSnapshotTicket};
pub mod background_verification;
pub use background_verification::VerificationStatus;
pub mod worker_leases;
use chrono::{DateTime, SecondsFormat};
/// The existing cooperative exclusive-file protocol, shared by signed sibling ledgers.
pub use disk::Lock as FileLock;
use disk::{err, Lock, Result};
use encoding::{hash, mac, stringify};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};
pub use worker::{Admission, ManyAdmission, Ticket, WriterClient};
/// Existing persisted JSON canonicalization, including UTF-16 key order and JS numbers.
pub fn canonical_persisted_json(value: &Value) -> String {
    stringify(value, true)
}
/// `JSON.stringify(value)`: the spelling of every persisted journal line.
pub fn persisted_json_line(value: &Value) -> String {
    stringify(value, false)
}
fn verify_secret_material(root: &Path, manifest: &Value, expected: &str) -> Result<()> {
    let path = if manifest["audit"]["keyStorage"] == "external_file" {
        PathBuf::from(
            manifest["audit"]["keyPath"]
                .as_str()
                .ok_or("journal_external_key_missing")?,
        )
    } else {
        root.join("events.audit.key")
    };
    let secret = String::from_utf8(disk::read(&path)?).map_err(err)?;
    if secret.trim() != expected {
        return Err("journal_key_invalid".into());
    }
    Ok(())
}
/// Native-only snapshot issued by this writer after verified bootstrap or durable ACK.
/// It is evidence of that commit, not a filesystem revalidation or an execution permit.
#[derive(Clone)]
pub struct CommittedHead {
    log_id: String,
    key_id: String,
    document: Value,
}
impl CommittedHead {
    pub fn log_id(&self) -> &str {
        &self.log_id
    }
    pub fn key_id(&self) -> &str {
        &self.key_id
    }
    pub fn document(&self) -> &Value {
        &self.document
    }
}

/// Opaque, native-only capability for differently domain-separated legacy records.
/// It reuses this journal's canonical signer without exporting key material.
#[derive(Clone)]
pub struct RecordVerifier {
    patterns: std::sync::Arc<masking::Patterns>,
    secret: std::sync::Arc<str>,
    manifest: Value,
    root: PathBuf,
}
impl RecordVerifier {
    fn attachment_identity(&self) -> Result<(&str, &str)> {
        if self.manifest["audit"]["mode"] != "local_hmac_sha256" {
            return Err("attachment_manifest_signed_journal_required".into());
        }
        if disk::json(&self.root.join("manifest.json"))? != self.manifest {
            return Err("attachment_manifest_signing_key_unavailable".into());
        }
        verify_secret_material(&self.root, &self.manifest, &self.secret)
            .map_err(|_| "attachment_manifest_signing_key_unavailable".to_owned())?;
        let key = self.manifest["audit"]["keyId"]
            .as_str()
            .ok_or("attachment_manifest_signing_key_unavailable")?;
        let log = self.manifest["audit"]["logId"]
            .as_str()
            .ok_or("attachment_manifest_signing_key_unavailable")?;
        Ok((key, log))
    }
    /// Fixed incumbent domain only; the canonical journal key never leaves this capability.
    pub fn sign_accepted_attachment_manifest(&self, checkpoint: &Value) -> Result<Value> {
        let (key, log) = self.attachment_identity()?;
        let payload = stringify(
            &json!({"checkpoint":checkpoint,"keyId":key,"logId":log}),
            true,
        );
        let data = format!("codevalanche.server.accepted-attachment-manifest.v1\0{payload}");
        let signature = encoding::hex(&encoding::hmac(self.secret.as_bytes(), data.as_bytes()));
        Ok(
            json!({"checkpoint":checkpoint,"proof":{"algorithm":"hmac-sha256","keyId":key,"logId":log,"mac":signature}}),
        )
    }
    pub fn verify_accepted_attachment_manifest(&self, value: &Value) -> bool {
        let Ok((key, log)) = self.attachment_identity() else {
            return false;
        };
        let proof = &value["proof"];
        if proof["algorithm"] != "hmac-sha256" || proof["keyId"] != key || proof["logId"] != log {
            return false;
        }
        let Some(signature) = proof["mac"].as_str().filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }) else {
            return false;
        };
        let Ok(expected) = self.sign_accepted_attachment_manifest(&value["checkpoint"]) else {
            return false;
        };
        expected["proof"]["mac"]
            .as_str()
            .is_some_and(|expected| encoding::mac_matches(signature, expected))
    }
    pub fn manifest(&self) -> &Value {
        &self.manifest
    }
    pub fn verify(&self, domain: &str, payload: &Value, signature: &str) -> bool {
        let expected = mac(&self.secret, &json!({"domain":domain,"payload":payload}));
        encoding::mac_matches(signature, &expected)
    }
    /// L3 (journal compaction): the MAC `verify` checks, for a record this
    /// journal's owner writes (the archive ledger, a swap transaction).
    pub fn sign(&self, domain: &str, payload: &Value) -> String {
        mac(&self.secret, &json!({"domain":domain,"payload":payload}))
    }
    /// An audit entry, a head: its own `mac` over the rest.
    pub fn entry_signed(&self, entry: &Value) -> bool {
        signed(entry, &self.secret).is_ok()
    }
    /// The signed head of `count` events, as the writer writes it.
    pub fn head(&self, count: u64, last_mac: Value, events_bytes: u64, audit_bytes: u64) -> Value {
        head(&self.manifest, &self.secret, count, last_mac, events_bytes, audit_bytes)
    }
    /// The persisted (masked) copy of an event (#142).
    pub fn mask_event(&self, event: &Value) -> Result<Value> {
        masking::mask_event_with(event, &self.secret, &self.patterns)
    }
}
/// The only exception to the active verifier's hash comparison is an authenticated
/// legacy compaction ledger. The active chain/head/MAC verifier remains the owner.
pub trait LegacyJournalReader: Send {
    /// Compatibility decoding may retain otherwise unrepresentable string units.
    /// Hashes below always use the original raw line, never this decoded Value.
    fn decode_event(&mut self, raw_line: &str) -> Result<Value> {
        serde_json::from_str(raw_line).map_err(err)
    }
    fn recover(&mut self, _root: &Path, _anchor: &Path, _authority: &RecordVerifier) -> Result<()> {
        Ok(())
    }
    fn begin(&mut self, root: &Path, authority: &RecordVerifier) -> Result<()>;
    fn rewritten(&mut self, line: u64, original_hash: &str, live_hash: &str) -> Result<bool>;
    fn finish(&mut self, verified_lines: u64) -> Result<()>;
}

const MAX_EVENT: usize = 1024 * 1024;
const MAX_NATIVE_ANSWER_EVENT: usize = 2 * MAX_EVENT;
// Masked tags can enlarge an admitted input; bound stored lines separately.
const MAX_STORED_EVENT: usize = 8 * MAX_EVENT;

/// Whether the journal would take this event's size (the same rule `append`
/// refuses with `durable_writer_event_too_large`).
pub fn event_size_fits(event: &Value) -> bool {
    event_size_allowed(event, stringify(event, false).len())
}
fn event_size_allowed(event: &Value, size: usize) -> bool {
    if size <= MAX_EVENT {
        return true;
    }
    let payload = &event["payload"];
    if size > MAX_NATIVE_ANSWER_EVENT || payload["capabilityId"] != "external_agent.run" {
        return false;
    }
    match event["kind"].as_str() {
        Some("tool.resolved" | "tool.failed") => payload["output"]["assistantMessage"].is_string(),
        Some("evidence.added") if payload["kind"] == "stream_json" => payload["content"]
            .as_str()
            .and_then(|content| serde_json::from_str::<Value>(content).ok())
            .is_some_and(|frame| {
                frame["schema"] == "codevalanche.harness_semantic_event.v1"
                    && frame["harnessId"] == "codex"
                    && frame["eventType"] == "item/completed"
                    && frame["raw"]["item"]["type"] == "agentMessage"
                    && frame["raw"]["item"]["text"].is_string()
            }),
        _ => false,
    }
}
const TX_DOMAIN: &str = "codevalanche-agent-durable-event-transaction-v1";
const RUN_LEASE_TTL_MS: i64 = 30_000;

pub struct Journal {
    root: PathBuf,
    anchor: PathBuf,
    owner: String,
    secret: String,
    manifest: Value,
    head: Value,
    runs: HashMap<String, (u64, String)>,
    legacy: Option<Box<dyn LegacyJournalReader>>,
    provisional: bool,
    verification_cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    snapshot_auxiliary_at_open: Option<Value>,
    /// What the last complete chain walk, or this writer's own commit on top of
    /// it, left on disk. See `unchanged_since_verified`.
    verified_files: Option<VerifiedFiles>,
    line_index: Option<LineIndex>,
    /// Changes whenever `line_index` is dropped or built again; a commit that
    /// extends it keeps it.
    line_generation: u64,
    /// True while the last `append_with_event` failed in a place that leaves the
    /// journal exactly as its last verified commit: an admission refusal (lease,
    /// sequence, size, input) that wrote nothing. A writer keeps its committed head
    /// across such a refusal; any other failure (chain walk, a file write) is not.
    refused_before_write: bool,
    /// Durable commits this writer made (one per event, or one per group).
    commits: u64,
    _writer: Lock,
}

/// The head and the two files exactly as a complete walk (or this writer's
/// own commit after one) vouched for them. While the head, the anchor and both
/// files' length and modification time are still these, nothing changed on
/// disk, and an append does not walk the whole signed chain again.
///
/// Performance audit, 7 Nov 2026: every append used to re-read, re-parse and
/// re-authenticate every line (JSON, HMAC and SHA-256 per event), so a journal
/// of N events cost O(N) per new event and O(N^2) over a session. A streaming
/// agent commits one event per text fragment and every agent shares this
/// writer, so a long-lived profile slowed every agent down. Opening,
/// `refresh`, `verified_events` and any observed change keep the complete walk.
#[derive(Clone, PartialEq)]
struct VerifiedFiles {
    head: Value,
    events: FileStamp,
    audit: FileStamp,
}
/// Where the asked runs' authenticated lines are, so they can be read off the
/// writer's thread; valid while `Journal::line_plan_holds` says so.
pub struct LinePlan {
    pub path: PathBuf,
    pub generation: u64,
    /// Offset and length of each line, in log order.
    pub lines: Vec<(u64, u32)>,
}

/// Where each run's lines are in `events.jsonl`, as the last complete walk
/// (and this writer's own commits since) found them: offset and length of
/// each line, about 16 bytes per event.
struct LineIndex {
    lines: u64,
    runs: HashMap<String, Vec<(u64, u32)>>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: std::time::SystemTime,
}
/// A plain file's length and modification time; nothing for a link, a folder or
/// a platform that cannot say when the file changed.
fn stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok()?,
    })
}
impl Journal {
    /// Canonical anchor locator, also used to refuse an unsigned downgrade.
    pub fn anchor_for_root(root: &Path) -> Result<PathBuf> {
        disk::anchor(root)
    }
    pub fn open(root: &Path, created_at: &str, owner: &str) -> Result<Self> {
        Self::open_with_key(root, created_at, owner, None)
    }
    pub fn open_with_key(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
    ) -> Result<Self> {
        Self::open_with_reader(root, created_at, owner, external_key, None)
    }
    pub fn open_with_reader(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        legacy: Option<Box<dyn LegacyJournalReader>>,
    ) -> Result<Self> {
        Self::open_verified(root, created_at, owner, external_key, legacy, false)
            .map(|(journal, _)| journal)
    }
    // Return replay from the opening verification itself, before releasing the
    // initialization/append fences. Explicit later reads still verify afresh.
    pub(crate) fn open_verified(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        legacy: Option<Box<dyn LegacyJournalReader>>,
        replay: bool,
    ) -> Result<(Self, Vec<Value>)> {
        Self::open_prepared(root, created_at, owner, external_key, legacy, replay, None)
            .map(|(journal, events, _)| (journal, events))
    }
    pub(crate) fn open_prepared(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        legacy: Option<Box<dyn LegacyJournalReader>>,
        replay: bool,
        snapshot: Option<Value>,
    ) -> Result<(Self, Vec<Value>, Option<Value>)> {
        if !root.is_absolute() || owner.trim().is_empty() {
            return Err("journal_open_invalid".into());
        }
        time(created_at)?;
        disk::plain(root)?;
        fs::create_dir_all(root).map_err(err)?;
        let _initialize = Lock::take(root.join("initialize.lock"))?;
        let _append = Lock::take(root.join("events.append.lock"))?;
        let writer = Lock::take(root.join("durable.writer.lock"))?;
        let anchor = disk::anchor(root)?;
        let manifest_path = root.join("manifest.json");
        let (manifest, secret) = if let Some(m) = disk::optional(&manifest_path)? {
            if m["schemaVersion"] != 2
                || m["storageEngine"] != "jsonl"
                || m["audit"]["algorithm"] != "hmac-sha256"
                || m["audit"]["mode"] != "local_hmac_sha256"
            {
                return Err("journal_manifest_invalid".into());
            }
            let key = if m["audit"]["keyStorage"] == "external_file" {
                PathBuf::from(
                    m["audit"]["keyPath"]
                        .as_str()
                        .ok_or("journal_external_key_missing")?,
                )
            } else {
                root.join("events.audit.key")
            };
            let secret = String::from_utf8(disk::read(&key)?)
                .map_err(err)?
                .trim()
                .to_owned();
            if secret.is_empty() || m["audit"]["keyId"] != hash(&secret)[..16] {
                return Err("journal_key_invalid".into());
            }
            (m, secret)
        } else {
            for p in [
                root.join("events.jsonl"),
                root.join("events.audit.jsonl"),
                root.join("events.head.json"),
                root.join("events.transaction.json"),
                root.join("events.audit.key"),
                anchor.clone(),
            ] {
                if p.try_exists().map_err(err)? {
                    return Err("journal_incomplete_initialization".into());
                }
            }
            let key = external_key
                .map(Path::to_owned)
                .unwrap_or_else(|| root.join("events.audit.key"));
            if !key.is_absolute() {
                return Err("journal_external_key_invalid".into());
            }
            let secret = if external_key.is_some() && key.try_exists().map_err(err)? {
                String::from_utf8(disk::read(&key)?)
                    .map_err(err)?
                    .trim()
                    .to_owned()
            } else {
                let secret = encoding::secret();
                disk::exclusive(&key, format!("{secret}\n").as_bytes())?;
                secret
            };
            if secret.is_empty() {
                return Err("journal_key_empty".into());
            }
            let mut audit = json!({"mode":"local_hmac_sha256","algorithm":"hmac-sha256","keyId":&hash(&secret)[..16],"logId":encoding::uuid(),"createdAt":created_at,"keyStorage":if external_key.is_some(){"external_file"}else{"local_file"}});
            if external_key.is_some() {
                audit["keyPath"] = json!(key.to_str().ok_or("journal_path_not_utf8")?);
            }
            let manifest = json!({"schemaVersion":2,"storageEngine":"jsonl","createdAt":created_at,"audit":audit});
            disk::exclusive(&root.join("events.jsonl"), b"")?;
            disk::exclusive(&root.join("events.audit.jsonl"), b"")?;
            let head = head(&manifest, &secret, 0, Value::Null, 0, 0);
            disk::atomic(&root.join("events.head.json"), &head)?;
            disk::atomic(&anchor, &head)?;
            disk::atomic(&manifest_path, &manifest)?;
            (manifest, secret)
        };
        let mut out = Self {
            root: root.to_owned(),
            anchor,
            owner: owner.to_owned(),
            secret,
            manifest,
            head: Value::Null,
            runs: HashMap::new(),
            legacy,
            provisional: false,
            verification_cancel: None,
            snapshot_auxiliary_at_open: None,
            verified_files: None,
            line_index: None,
            line_generation: 0,
            refused_before_write: false,
            commits: 0,
            _writer: writer,
        };
        // A cache never authorizes recovery. Pending journal/compaction transactions
        // take the incumbent complete verification and recovery path below.
        if let Some(snapshot) = snapshot {
            if let Ok((events, payload)) = out.restore_state_snapshot(snapshot) {
                out.provisional = true;
                return Ok((out, events, Some(payload)));
            }
        }
        if let Some(legacy) = &mut out.legacy {
            legacy.recover(
                &out.root,
                &out.anchor,
                &RecordVerifier {
                    patterns: Default::default(),
                    secret: out.secret.clone().into(),
                    manifest: out.manifest.clone(),
                    root: out.root.clone(),
                },
            )?;
        }
        out.recover()?;
        let mut events = Vec::new();
        out.verify_collect(replay.then_some(&mut events))?;
        Ok((out, events, None))
    }
    /// Durable commits this writer made since it opened: one per event appended
    /// alone, one per group commit.
    pub fn durable_commits(&self) -> u64 {
        self.commits
    }
    /// See the field: the last append's error wrote nothing to a verified journal.
    pub fn last_append_refused_before_write(&self) -> bool {
        self.refused_before_write
    }
    pub fn manifest(&self) -> &Value {
        &self.manifest
    }
    pub fn head(&self) -> &Value {
        &self.head
    }
    pub fn anchor_path(&self) -> &Path {
        &self.anchor
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    /// L3: signs and verifies with this journal's key, never exposing it.
    pub fn record_verifier(&self) -> RecordVerifier {
        RecordVerifier { patterns: Default::default(), secret: self.secret.clone().into(), manifest: self.manifest.clone(), root: self.root.clone() }
    }
    /// Re-reads and walks the committed journal as an append does first, after
    /// another owner replaced it under this writer's fence (a compaction swap).
    pub fn refresh(&mut self) -> Result<()> {
        self.verify_secret()?;
        self.recover()?;
        self.verify()
    }

    /// Read through the same signed chain verifier while retaining exclusive writer ownership.
    /// No independent JSONL trust path is exposed to callers.
    pub fn verified_events(&mut self) -> Result<Vec<Value>> {
        self.verified_events_where(None)
    }
    /// The whole log verified as `verified_events` does, but only the named
    /// runs' events are collected. Owner, 8 Nov 2026 (1.1.36 at 4 GB): opening one
    /// old run held every run's history in memory.
    pub fn verified_events_of(&mut self, runs: &std::collections::HashSet<String>) -> Result<Vec<Value>> {
        self.verified_events_where(Some(runs))
    }
    fn verified_events_where(&mut self, keep: Option<&std::collections::HashSet<String>>) -> Result<Vec<Value>> {
        if let Some(runs) = keep {
            if let Some(events) = self.indexed_events_of(runs)? {
                return Ok(events);
            }
        }
        let mut events = Vec::new();
        self.verified_events_each(&mut |event| {
            if keep.is_none_or(|runs| event["runId"].as_str().is_some_and(|run| runs.contains(run))) {
                events.push(event);
            }
            Ok(())
        })?;
        Ok(events)
    }
    /// Owner, 9 Nov 2026 (1.1.40): opening a project after a restart took
    /// 15-19 s, because reading one old run walked and authenticated the
    /// whole 359 MB log again. The complete walk (at opening, or since)
    /// already authenticated every line and noted where each run's lines are;
    /// while the head, the anchor and both files are exactly what that walk
    /// and this writer's own commits since left (`unchanged_since_verified`),
    /// the asked runs' lines are read from there. Any doubt answers `None` and
    /// the caller walks the whole log, as before.
    fn indexed_events_of(&mut self, runs: &std::collections::HashSet<String>) -> Result<Option<Vec<Value>>> {
        use std::io::{Seek, SeekFrom};
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.verify_secret()?;
        if !self.unchanged_since_verified() {
            return Ok(None);
        }
        let Some(index) = &self.line_index else { return Ok(None) };
        if index.lines != integer(&self.head["eventCount"])? {
            return Ok(None);
        }
        let mut wanted: Vec<(u64, u32)> = runs.iter().filter_map(|run| index.runs.get(run)).flatten().copied().collect();
        wanted.sort_unstable();
        let mut file = codevalanche_fs_journal::io_scope::File::open(self.root.join("events.jsonl")).map_err(err)?;
        let mut events = Vec::with_capacity(wanted.len());
        let mut bytes = Vec::new();
        for (offset, length) in wanted {
            file.seek(SeekFrom::Start(offset)).map_err(err)?;
            bytes.resize(length as usize, 0);
            file.read_exact(&mut bytes).map_err(err)?;
            let Ok(line) = std::str::from_utf8(&bytes) else { return Ok(None) };
            if !line.ends_with('\n') {
                return Ok(None);
            }
            let event: Value = if let Some(legacy) = &mut self.legacy {
                legacy.decode_event(line)?
            } else {
                serde_json::from_str(line).map_err(err)?
            };
            if !event["runId"].as_str().is_some_and(|run| runs.contains(run)) {
                return Ok(None);
            }
            events.push(event);
        }
        if !self.unchanged_since_verified() {
            return Ok(None);
        }
        Ok(Some(events))
    }
    /// Where the asked runs' lines are, for a read off the writer's thread;
    /// `None` whenever `indexed_events_of` would walk. The reader checks
    /// `line_plan_holds` after reading: only then are the bytes it read the
    /// ones the complete walk authenticated.
    pub fn line_plan(&mut self, runs: &std::collections::HashSet<String>) -> Result<Option<LinePlan>> {
        self.plan_lines(runs, false)
    }

    /// The same authenticated index and generation as a full read. Callers must
    /// check line_plan_holds before publishing any first events.
    pub fn first_line_plan(&mut self, runs: &std::collections::HashSet<String>) -> Result<Option<LinePlan>> {
        self.plan_lines(runs, true)
    }

    fn plan_lines(&mut self, runs: &std::collections::HashSet<String>, first_only: bool) -> Result<Option<LinePlan>> {
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.verify_secret()?;
        if !self.unchanged_since_verified() {
            return Ok(None);
        }
        let Some(index) = &self.line_index else { return Ok(None) };
        if index.lines != integer(&self.head["eventCount"])? {
            return Ok(None);
        }
        let mut lines = Vec::new();
        for entries in runs.iter().filter_map(|run| index.runs.get(run)) {
            if first_only {
                lines.extend(entries.first().copied());
            } else {
                lines.extend_from_slice(entries);
            }
        }
        lines.sort_unstable();
        Ok(Some(LinePlan { path: self.root.join("events.jsonl"), generation: self.line_generation, lines }))
    }
    /// Whether nothing but this writer's own commits touched the log since
    /// `line_plan` gave `generation`: a change on disk is seen at the next
    /// commit or read and walks again, which builds a new generation.
    pub fn line_plan_holds(&mut self, generation: u64) -> Result<bool> {
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        Ok(self.line_index.is_some() && self.line_generation == generation && self.unchanged_since_verified())
    }
    /// The same verified walk, handing each event to `sink` as it is read so
    /// a caller can fold the log without holding all of it. An error from the
    /// sink, or a walk that fails after some events were handed over, fails
    /// the whole read: the caller must discard what it folded.
    pub fn verified_events_each(&mut self, sink: &mut dyn FnMut(Value) -> Result<()>) -> Result<()> {
        self.verified_walk(Some(sink), None)
    }

    /// Full writer verification after a swap, additionally requiring byte
    /// equality with the staged projection. This is not a cache of MACs.
    pub fn verify_replayed_events(&mut self, sha256: [u8; 32]) -> Result<()> {
        self.verified_walk(None, Some(sha256))
    }

    fn verified_walk(
        &mut self,
        sink: Option<&mut dyn FnMut(Value) -> Result<()>>,
        expected: Option<[u8; 32]>,
    ) -> Result<()> {
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.verify_secret()?;
        self.recover()?;
        self.verified_files = None;
        let before = self.stamps();
        let h = disk::json(&self.root.join("events.head.json"))?;
        if h != disk::json(&self.anchor)? {
            return Err("journal_anchor_mismatch".into());
        }
        self.verify_prefix_collect(&h, false, sink, expected)?;
        self.head = h;
        self.record_walked(before);
        Ok(())
    }

    /// See `VerifiedFiles`. Any doubt -- no complete walk yet, a transaction
    /// left behind, a different head or anchor, a file that changed length or
    /// time, a read that fails -- answers false and the append takes the
    /// complete recovery and verification path, as before.
    fn unchanged_since_verified(&self) -> bool {
        let Some(verified) = &self.verified_files else {
            return false;
        };
        if verified.head != self.head {
            return false;
        }
        let transaction = self.root.join("events.transaction.json");
        if !matches!(transaction.try_exists(), Ok(false)) {
            return false;
        }
        let Ok(head) = disk::json(&self.root.join("events.head.json")) else {
            return false;
        };
        let anchored = matches!(disk::json(&self.anchor), Ok(anchor) if anchor == head);
        if head != self.head || !anchored {
            return false;
        }
        self.stamps() == Some((verified.events, verified.audit))
    }
    fn stamps(&self) -> Option<(FileStamp, FileStamp)> {
        Some((
            stamp(&self.root.join("events.jsonl"))?,
            stamp(&self.root.join("events.audit.jsonl"))?,
        ))
    }
    fn stamped(&self, head: Value) -> Option<VerifiedFiles> {
        let (events, audit) = self.stamps()?;
        Some(VerifiedFiles {
            head,
            events,
            audit,
        })
    }
    /// A complete walk vouches for the files only if they did not move during it.
    fn record_walked(&mut self, before: Option<(FileStamp, FileStamp)>) {
        self.verified_files = match before {
            Some(before) if self.stamps() == Some(before) => Some(VerifiedFiles {
                head: self.head.clone(),
                events: before.0,
                audit: before.1,
            }),
            _ => None,
        };
    }

    fn verify_secret(&self) -> Result<()> {
        verify_secret_material(&self.root, &self.manifest, &self.secret)
    }

    fn verify(&mut self) -> Result<()> {
        self.verify_collect(None)
    }
    fn verify_collect(&mut self, mut collected: Option<&mut Vec<Value>>) -> Result<()> {
        self.verified_files = None;
        let before = self.stamps();
        let h = disk::json(&self.root.join("events.head.json"))?;
        if h != disk::json(&self.anchor)? {
            return Err("journal_anchor_mismatch".into());
        }
        let mut push = |event: Value| -> Result<()> {
            if let Some(events) = collected.as_mut() {
                events.push(event);
            }
            Ok(())
        };
        self.verify_prefix_collect(&h, false, Some(&mut push), None)?;
        self.head = h;
        self.record_walked(before);
        Ok(())
    }
    fn verify_prefix(&mut self, h: &Value, prefix: bool) -> Result<()> {
        self.verify_prefix_collect(h, prefix, None, None)
    }
    fn verify_prefix_collect(
        &mut self,
        h: &Value,
        prefix: bool,
        mut sink: Option<&mut dyn FnMut(Value) -> Result<()>>,
        expected: Option<[u8; 32]>,
    ) -> Result<()> {
        use sha2::{Digest, Sha256};
        let mut digest = expected.map(|_| Sha256::new());
        if let Some(legacy) = &mut self.legacy {
            legacy.begin(
                &self.root,
                &RecordVerifier {
                    patterns: Default::default(),
                    secret: self.secret.clone().into(),
                    manifest: self.manifest.clone(),
                    root: self.root.clone(),
                },
            )?;
        }
        signed(h, &self.secret)?;
        if h["v"] != 1
            || h["logId"] != self.manifest["audit"]["logId"]
            || h["keyId"] != self.manifest["audit"]["keyId"]
            || h["algorithm"] != "hmac-sha256"
        {
            return Err("journal_head_invalid".into());
        }
        let epath = self.root.join("events.jsonl");
        let apath = self.root.join("events.audit.jsonl");
        let eb = integer(&h["eventsBytes"])?;
        let ab = integer(&h["auditBytes"])?;
        disk::plain(&epath)?;
        disk::plain(&apath)?;
        let ef = codevalanche_fs_journal::io_scope::File::open(&epath).map_err(err)?;
        let af = codevalanche_fs_journal::io_scope::File::open(&apath).map_err(err)?;
        for (actual, expected) in [
            (ef.metadata().map_err(err)?.len(), eb),
            (af.metadata().map_err(err)?.len(), ab),
        ] {
            if actual < expected || !prefix && actual != expected {
                return Err("journal_size_mismatch".into());
            }
        }
        // Keep small journals small and bound read-ahead to the signed prefix.
        const BLOCK: usize = 128 * 1024;
        let capacity = |bytes: u64| bytes.clamp(8192, BLOCK as u64) as usize;
        let mut events = BufReader::with_capacity(capacity(eb), ef.take(eb));
        let mut audits = BufReader::with_capacity(capacity(ab), af.take(ab));
        self.line_index = None;
        self.line_generation += 1;
        let mut count = 0;
        let mut last = Value::Null;
        let mut runs = HashMap::new();
        let mut offset = 0u64;
        let mut lines_of = HashMap::<String, Vec<(u64, u32)>>::new();
        let (mut el, mut al) = (String::new(), String::new());
        loop {
            if self.verification_cancel.as_ref().is_some_and(|cancel|
                cancel.load(std::sync::atomic::Ordering::Acquire)) {
                return Err("journal_verification_cancelled".into());
            }
            // Don't retain a rare multi-megabyte event for the rest of the walk.
            if el.capacity() > BLOCK {
                el = String::new();
            } else {
                el.clear();
            }
            al.clear();
            let en = (&mut events)
                .take((MAX_STORED_EVENT + 2) as u64)
                .read_line(&mut el)
                .map_err(err)?;
            let an = (&mut audits).take(8193).read_line(&mut al).map_err(err)?;
            if en == 0 && an == 0 {
                break;
            }
            if en == 0
                || an == 0
                || !el.ends_with('\n')
                || !al.ends_with('\n')
                || el.len() > MAX_STORED_EVENT + 1
                || al.len() > 8192
            {
                return Err("journal_line_invalid".into());
            }
            if let Some(hash) = &mut digest {
                hash.update(el.as_bytes());
            }
            let event: Value = if let Some(legacy) = &mut self.legacy {
                legacy.decode_event(&el)?
            } else {
                serde_json::from_str(&el).map_err(err)?
            };
            let audit: Value = serde_json::from_str(&al).map_err(err)?;
            signed(&audit, &self.secret)?;
            count += 1;
            let live_hash = format!(
                "sha256:{}",
                hash(el.trim_end_matches('\n').trim_end_matches('\r'))
            );
            let rewritten = if let Some(legacy) = &mut self.legacy {
                legacy.rewritten(
                    count,
                    audit["eventHash"]
                        .as_str()
                        .ok_or("journal_chain_mismatch")?,
                    &live_hash,
                )?
            } else {
                false
            };
            if audit["line"] != count
                || audit["previousMac"] != last
                || audit["runId"] != event["runId"]
                || audit["seq"] != event["seq"]
                || audit["keyId"] != self.manifest["audit"]["keyId"]
                || audit["algorithm"] != "hmac-sha256"
                || audit["v"] != 1
                || !rewritten && audit["eventHash"] != live_hash
            {
                return Err("journal_chain_mismatch".into());
            }
            let run = event["runId"]
                .as_str()
                .filter(|s| valid_stream(s))
                .ok_or("journal_event_invalid")?;
            match lines_of.get_mut(run) {
                Some(lines) => lines.push((offset, en as u32)),
                None => {
                    lines_of.insert(run.to_owned(), vec![(offset, en as u32)]);
                }
            }
            offset += en as u64;
            runs.insert(
                run.to_owned(),
                (
                    integer(&event["seq"])?,
                    event["kind"]
                        .as_str()
                        .ok_or("journal_event_invalid")?
                        .to_owned(),
                ),
            );
            if let Some(sink) = sink.as_mut() {
                sink(event)?;
            }
            last = audit["mac"].clone();
        }
        if h["eventCount"] != count || h["lastMac"] != last {
            return Err("journal_head_mismatch".into());
        }
        if let Some(legacy) = &mut self.legacy {
            legacy.finish(count)?;
        }
        if digest.map(|hash| <[u8; 32]>::from(hash.finalize())) != expected {
            return Err("journal_staged_replay_mismatch".into());
        }
        self.runs = runs;
        if !prefix {
            self.line_index = Some(LineIndex { lines: count, runs: lines_of });
            self.line_generation += 1;
        }
        Ok(())
    }
    fn recover(&mut self) -> Result<()> {
        let path = self.root.join("events.transaction.json");
        let Some(tx) = disk::optional(&path)? else {
            return Ok(());
        };
        let mut payload = tx.clone();
        let signature = payload
            .as_object_mut()
            .ok_or("journal_transaction_invalid")?
            .shift_remove("mac")
            .ok_or("journal_transaction_invalid")?;
        if signature != mac(&self.secret, &json!({"domain":TX_DOMAIN,"payload":payload}))
            || tx["v"] != 1
        {
            return Err("journal_transaction_mac_invalid".into());
        }
        let anchor = disk::json(&self.anchor)?;
        let committed = anchor == tx["nextHead"];
        if !committed && anchor != tx["previousHead"] {
            return Err("journal_transaction_anchor_mismatch".into());
        }
        let h = if committed {
            &tx["nextHead"]
        } else {
            &tx["previousHead"]
        };
        // One event, or a group commit of consecutive events of `runId`
        // (1.1.85.3). The walk below authenticates every line up to `nextHead`.
        if committed
            && integer(&tx["nextHead"]["eventCount"])?
                <= integer(&tx["previousHead"]["eventCount"])?
        {
            return Err("journal_transaction_transition_invalid".into());
        }
        self.verify_prefix(h, true)?;
        disk::truncate(&self.root.join("events.jsonl"), integer(&h["eventsBytes"])?)?;
        disk::truncate(
            &self.root.join("events.audit.jsonl"),
            integer(&h["auditBytes"])?,
        )?;
        disk::atomic(&self.root.join("events.head.json"), h)?;
        disk::atomic(&self.anchor, h)?;
        let run = tx["runId"]
            .as_str()
            .filter(|s| valid_stream(s))
            .ok_or("journal_transaction_run_invalid")?;
        let lease_path = lease_file(&self.root, run);
        let _lease_lock = Lock::take(lease_path.with_extension("json.lock"))?;
        let current = disk::optional(&lease_path)?.unwrap_or(Value::Null);
        let expected = !current.is_null()
            && ["ownerId", "acquiredAt", "heartbeatAt", "expiresAt"]
                .iter()
                .all(|k| current[k] == tx["leaseGrant"][k]);
        let previous = current == tx["previousLease"];
        if committed {
            if tx["releaseLeaseOnCommit"] == true {
                if !current.is_null() && !expected && !previous {
                    return Err("run_lease_reconcile_state_changed".into());
                }
                disk::remove(&lease_path)?;
            } else if !expected && previous {
                disk::atomic(
                    &lease_path,
                    &json!({"v":1,"ownerId":tx["leaseGrant"]["ownerId"],"acquiredAt":tx["leaseGrant"]["acquiredAt"],"heartbeatAt":tx["leaseGrant"]["heartbeatAt"],"expiresAt":tx["leaseGrant"]["expiresAt"]}),
                )?;
            } else if !expected {
                return Err("run_lease_reconcile_state_changed".into());
            }
        } else if expected {
            if tx["previousLease"].is_null() {
                disk::remove(&lease_path)?;
            } else {
                disk::atomic(&lease_path, &tx["previousLease"])?;
            }
        } else if !previous {
            return Err("run_lease_reconcile_state_changed".into());
        }
        disk::remove(&path)?;
        Ok(())
    }
}
fn signed(v: &Value, secret: &str) -> Result<()> {
    if encoding::verifies_record(v, secret) != Some(true) {
        return Err("journal_signature_invalid".into());
    }
    Ok(())
}
fn head(manifest: &Value, secret: &str, count: u64, last: Value, events: u64, audit: u64) -> Value {
    let mut h = json!({"v":1,"logId":manifest["audit"]["logId"],"algorithm":"hmac-sha256","keyId":manifest["audit"]["keyId"],"eventCount":count,"lastMac":last,"eventsBytes":events,"auditBytes":audit});
    h["mac"] = json!(mac(secret, &h));
    h
}
fn integer(v: &Value) -> Result<u64> {
    v.as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or("journal_integer_invalid".into())
}
/// L6a: a stream the journal holds: a run, or a Projects control stream.
fn valid_stream(s: &str) -> bool {
    valid_run(s) || control_stream(s)
}
fn control_stream(s: &str) -> bool {
    codevalanche_projects_lead::canonical::is_control_stream_id(s)
}
/// `resolveCodevalancheRunLeasePath`: `leases/<encodeURIComponent(runId)>.lease.json`.
fn lease_file(root: &std::path::Path, run: &str) -> std::path::PathBuf {
    root.join("leases").join(format!(
        "{}.lease.json",
        codevalanche_projects_lead::canonical::lease_file_stem(run)
    ))
}
fn valid_run(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn terminal(s: &str) -> bool {
    matches!(s, "run.finished" | "run.failed" | "run.cancelled")
}
fn lease_has_refresh_margin(lease: &Value, now: DateTime<chrono::FixedOffset>) -> bool {
    let heartbeat = lease["heartbeatAt"]
        .as_str()
        .and_then(|value| time(value).ok());
    let expires = lease["expiresAt"]
        .as_str()
        .and_then(|value| time(value).ok());
    matches!((heartbeat, expires), (Some(heartbeat), Some(expires))
        if now >= heartbeat
            && expires - now >= chrono::Duration::milliseconds(RUN_LEASE_TTL_MS / 2))
}
fn time(s: &str) -> Result<DateTime<chrono::FixedOffset>> {
    DateTime::parse_from_rfc3339(s).map_err(err)
}
fn add_ms(s: &str, ms: i64) -> Result<String> {
    Ok((time(s)? + chrono::Duration::milliseconds(ms))
        .with_timezone(&chrono::Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[cfg(test)]
mod write_faults;
#[cfg(test)]
pub(crate) use write_faults::{write_fault, WRITE_FAULTS};
#[cfg(test)]
mod opening_tests;
#[cfg(test)]
mod checkpoint_tests;
#[cfg(test)]
mod append_cost_tests;
#[cfg(test)]
mod signed_tests;
#[cfg(test)]
mod group_commit_tests;
