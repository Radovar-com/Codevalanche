//! A disposable, authenticated cache of calculated state. Historical run events
//! remain solely in the journal/archive; snapshots never include live originals.
use super::*;
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
#[path = "store_snapshot_codec.rs"]
pub(super) mod codec;
#[path = "store_snapshot_blocks.rs"]
mod blocks;
use super::details::Details;
pub(super) use codec::Metrics;

const FILE: &str = "events.state-snapshot.json";
const SCHEMA: &str = "codevalanche-runtime-state@1";
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const INTERVAL: u64 = 256;
/// Owner, 9 Nov 2026 (1.1.40, "pare ca e blocat totul"): taking the state for a
/// snapshot holds the store 2.3–2.5 s on the owner's journal (195 MB of state),
/// and with an agent streaming, 256 events pass in seconds, so every agent, list
/// and read stopped again and again (11.5 s answers, a 500 on the run list).
/// The snapshot only shortens the next start, which replays the events after
/// it; a few minutes of events cost far less there than a stall here. One
/// periodic snapshot in this long, the first one not delayed.
pub(super) const MIN_SPACING: std::time::Duration = std::time::Duration::from_secs(10 * 60);
/// The newest runs loaded with the first one a person opens: 80 were 19 MB of
/// a 331 MB journal on disk (owner's copy, 8 Nov 2026), several times that
/// in memory; 20 cover the conversations a person switches between.
pub(super) const RECENT_RUNS_HELD: usize = 20;

/// The calculated state and the durable head it belongs to, both fixed while
/// the store lock was held.
pub(super) struct PendingSnapshot {
    pub(super) count: u64,
    pub(super) order: u64,
    pub(super) parts: Parts,
    pub(super) ticket: codevalanche_agent_durable_writer::StateSnapshotTicket,
    pub(super) started: Instant,
    pub(super) locked: std::time::Duration,
    /// Set only by the upgrade after a full verification: the old-format file
    /// this owner opened from may be replaced even when it is not the kept
    /// `before-v3` original (see `blocks::protect_previous`).
    pub(super) opened_from: Option<[u8; 32]>,
}

/// One snapshot file per journal root: `order` numbers snapshots in the order
/// their state was taken (under the store lock), `written` is the last one on
/// disk and is held while a file is sealed and written.
struct WriteGate {
    order: AtomicU64,
    written: Mutex<u64>,
}

fn write_gate(root: &std::path::Path) -> Arc<WriteGate> {
    static GATES: OnceLock<Mutex<HashMap<std::path::PathBuf, Arc<WriteGate>>>> = OnceLock::new();
    let mut gates = GATES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    gates
        .entry(root.to_path_buf())
        .or_insert_with(|| {
            Arc::new(WriteGate {
                order: AtomicU64::new(0),
                written: Mutex::new(0),
            })
        })
        .clone()
}

/// One `run-trace.log` line per snapshot: how long the store was held, how
/// long the whole snapshot took, and its sizes, so its real cost is read from
/// the owner's logs instead of estimated.
fn trace_snapshot(
    count: u64,
    status: &str,
    locked: std::time::Duration,
    total: Option<std::time::Duration>,
    metrics: &Metrics,
    outcome: &str,
) {
    crate::runtime::run_trace::trace(
        "runtime-store",
        "store.state_snapshot",
        json!({"eventCount": count, "status": status, "outcome": outcome,
            "lockedMs": locked.as_millis() as u64,
            "totalMs": total.map(|total| total.as_millis() as u64),
            "rawBytes": metrics.raw_bytes, "compressedBytes": metrics.compressed_bytes}),
    );
}

pub(super) fn event_count(index: &Index) -> u64 {
    index.total_events
}

pub(super) fn read_candidate(root: &std::path::Path) -> Option<Value> {
    read_candidate_bytes(root).map(|(envelope, _)| envelope)
}

/// `read_candidate` plus the SHA-256 of an old-format file's exact bytes
/// (None for v3): what this owner opened from, should it be upgraded later.
pub(super) fn read_candidate_with_digest(root: &std::path::Path) -> Option<(Value, Option<[u8; 32]>)> {
    read_candidate_bytes(root).map(|(envelope, bytes)| {
        use sha2::Digest as _;
        let old = envelope["payload"]["schema"] != blocks::SCHEMA_V3;
        let digest = old.then(|| sha2::Sha256::digest(&bytes).into());
        (envelope, digest)
    })
}

fn read_candidate_bytes(root: &std::path::Path) -> Option<(Value, Vec<u8>)> {
    let path = codevalanche_projects::fs::checked_path(root, FILE, false).ok()?;
    let file = codevalanche_fs_journal::io_scope::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let envelope: Value = serde_json::from_slice(&bytes).ok()?;
    if envelope["payload"]["schema"] != SCHEMA && envelope["payload"]["schema"] != codec::SCHEMA
        && envelope["payload"]["schema"] != blocks::SCHEMA_V3 {
        return None;
    }
    Some((envelope, bytes))
}

/// Keep a usable snapshot at this exact head. The verified replay remains
/// the source of the in-memory state and the snapshot is only a cache.
pub(super) fn current_metrics(
    root: &std::path::Path,
    writer: &WriterClient,
    cost: &mut super::opening_cost::Steps,
) -> Option<Metrics> {
    let mut envelope = cost.step(|step| &mut step.read_ms, || read_candidate(root))?;
    let payload = cost.step(|step| &mut step.open_ms, || {
        writer.exclusive(move |journal| {
            journal.verify_current_state_snapshot(&envelope).ok()?;
            Some(envelope["payload"].take())
        })
    });
    let payload = payload.ok().flatten()?;
    // Even a signed snapshot can fail to restore. A private string table
    // keeps validation of the cache separate from the verified replay.
    cost.step(|step| &mut step.restore_ms, || {
        restore(&payload, &crate::store_archive::LegacyReader::new())
            .ok()
            .map(|restored| restored.snapshot_metrics)
    })
}

#[cfg(test)]
pub(super) fn payload(
    index: &Index,
    legacy: &crate::store_archive::LegacyReader,
) -> AgentResult<Value> {
    Ok(parts(index, legacy)?.assemble()?.0)
}

/// One run's entry of the last snapshot, compressed, with the event count and
/// the string table it was written with. A run changes only by an event, so
/// while both are the same the entry is exactly what encoding it again gives.
pub(super) struct CachedPart {
    count: usize,
    shadows: Arc<crate::projection_legacy_strings::ShadowStrings>,
    block: Details,
}

enum Part {
    Cached(Details),
    Fresh { id: String, count: usize, text: String },
}

/// The state of a snapshot as taken under the store lock: the runs that
/// changed since the last snapshot are encoded, the others are their kept
/// entries. Owner, 9 Nov 2026: encoding every run held the store 2.4 s; the
/// runs an agent touches between two snapshots are a handful.
pub(super) struct Parts {
    runs: Vec<Part>,
    details: Vec<Option<Details>>,
    packed: Vec<(String, CachedPart)>,
    ids: Value,
    event_count: u64,
    shadows: Arc<crate::projection_legacy_strings::ShadowStrings>,
}

#[cfg(test)]
pub(super) fn parts(index: &Index, legacy: &crate::store_archive::LegacyReader) -> AgentResult<Parts> {
    collect_parts(index, legacy, false)
}

// Synchronous writes hold the index throughout. Compress each changed run
// immediately there, so closing a cold store never retains all raw strings.
// Periodic writes still defer compression until after releasing the lock.
fn collect_parts(index: &Index, legacy: &crate::store_archive::LegacyReader, synchronous: bool) -> AgentResult<Parts> {
    let mut packed = Vec::new();
    let shadows = legacy.shadows()?;
    let mut runs = Vec::with_capacity(index.runs.len());
    let mut details = Vec::with_capacity(index.runs.len());
    for (id, run) in &index.runs {
        details.push(run.details.clone());
        if let Some(kept) = run
            .snapshot_part
            .as_ref()
            .filter(|kept| kept.count == run.event_count && Arc::ptr_eq(&kept.shadows, &shadows))
        {
            runs.push(Part::Cached(kept.block.clone()));
            continue;
        }
        let text = run_text(id, run, &shadows)?;
        let count = run.event_count;
        if synchronous {
            let block = Details { raw: text.len(), zipped: compress_run(&text)? };
            runs.push(Part::Cached(block.clone()));
            packed.push((id.clone(), CachedPart { count, shadows: shadows.clone(), block }));
        } else {
            runs.push(Part::Fresh { id: id.clone(), count, text });
        }
    }
    Ok(Parts { runs, details, packed, ids: json!(index.ids), event_count: event_count(index), shadows })
}

fn run_text(id: &str, run: &RunIndex, shadows: &crate::projection_legacy_strings::ShadowStrings) -> AgentResult<String> {
    let validation = run.validation.snapshot_value().ok_or_else(unknown)?;
    let value = json!({
        "id": id, "count": run.event_count, "summary": run.summary,
        "control": run.control, "policyOpaque": run.policy_opaque,
        "projection": run.projection.snapshot_value(), "validation": validation,
        // Projects' control store consumes its control stream at boot. It has
        // no run projection, so retain that state input, never run history.
        "controlEvents": if run.control { json!(run.events) } else { Value::Null },
    });
    Ok(crate::projection_legacy_strings::encode(&value, shadows))
}

/// Encodes a run not yet in the index, so the snapshot that first holds it
/// does not do so under the store lock.
pub(super) fn prepare_part(id: &str, run: &mut RunIndex) -> AgentResult<()> {
    let shadows = run.projection.shadows.clone();
    let text = run_text(id, run, &shadows)?;
    let block = Details { raw: text.len(), zipped: compress_run(&text)? };
    run.snapshot_part = Some(CachedPart { count: run.event_count, shadows, block });
    Ok(())
}

fn compress_run(text: &str) -> std::io::Result<Arc<[u8]>> {
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    std::io::Write::write_all(&mut encoder, text.as_bytes())?;
    Ok(encoder.finish()?.into())
}

impl Parts {
    #[cfg(test)]
    pub(super) fn assemble_for_tests(self) -> Value {
        self.assemble().unwrap().0
    }
    #[cfg(test)]
    pub(super) fn fresh_runs(&self) -> usize {
        self.runs.iter().filter(|part| matches!(part, Part::Fresh { .. })).count()
    }
    /// Off the store lock: the payload, and each newly encoded run compressed
    /// for the next snapshot.
    #[cfg(test)]
    fn assemble(self) -> AgentResult<(Value, Vec<(String, CachedPart)>)> {
        if self.details.iter().any(Option::is_some) { return Err(unknown()) }
        let mut fresh = self.packed;
        let mut runs = Vec::with_capacity(self.runs.len());
        for part in self.runs {
            runs.push(Value::String(match part {
                Part::Cached(block) => String::from_utf8(block.expand()?).map_err(|_| unknown())?,
                Part::Fresh { id, count, text } => {
                    let zipped = compress_run(&text).map_err(|_| unknown())?;
                    fresh.push((id, CachedPart { count, shadows: self.shadows.clone(), block: Details { raw: text.len(), zipped } }));
                    text
                }
            }));
        }
        Ok((json!({"schema": SCHEMA, "eventCount": self.event_count, "runs": runs, "ids": self.ids}), fresh))
    }
}

/// Counts what passes, and refuses past `limit` (the raw state's ceiling).
struct Counted<W> {
    inner: W,
    count: u64,
    limit: u64,
}

impl<W: std::io::Write> std::io::Write for Counted<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.count += bytes.len() as u64;
        if self.count > self.limit {
            return Err(std::io::Error::other("state_snapshot_raw_too_large"));
        }
        self.inner.write_all(bytes)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl Parts {
    /// n10 H2 (step 3): the payload `assemble` builds, written as JSON into
    /// `out` run by run (the same bytes `serde_json::to_vec` gives), so the
    /// whole state is never in memory at once. Returns the raw size and each
    /// newly encoded run, compressed, for the next snapshot.
    fn stream(self, out: impl std::io::Write, raw_limit: u64) -> AgentResult<(u64, Vec<(String, CachedPart)>)> {
        if self.details.iter().any(Option::is_some) { return Err(unknown()) }
        let too_large = || AgentError::new(409, "state_snapshot_raw_too_large", "state_snapshot_raw_too_large");
        let mut out = Counted { inner: out, count: 0, limit: raw_limit };
        let mut fresh = self.packed;
        let result = (|| -> std::io::Result<()> {
            use std::io::Write;
            write!(out, "{{\"schema\":{},\"eventCount\":{},\"runs\":[", serde_json::to_string(SCHEMA)?, serde_json::to_string(&json!(self.event_count))?)?;
            for (i, part) in self.runs.into_iter().enumerate() {
                if i > 0 {
                    out.write_all(b",")?;
                }
                let text = match part {
                    Part::Cached(block) => {
                        let mut text = String::new();
                        flate2::read::ZlibDecoder::new(&block.zipped[..]).read_to_string(&mut text)?;
                        text
                    }
                    Part::Fresh { id, count, text } => {
                        let zipped = compress_run(&text)?;
                        fresh.push((id, CachedPart { count, shadows: self.shadows.clone(), block: Details { raw: text.len(), zipped } }));
                        text
                    }
                };
                serde_json::to_writer(&mut out, &text)?;
            }
            out.write_all(b"],\"ids\":")?;
            serde_json::to_writer(&mut out, &self.ids)?;
            out.write_all(b"}")?;
            out.flush()
        })();
        match result {
            Ok(()) => Ok((out.count, fresh)),
            Err(_) if out.count > raw_limit => Err(too_large()),
            Err(_) => Err(unknown()),
        }
    }
}

/// Keeps each newly encoded run for the next snapshot, unless it changed since.
fn keep_parts(index: &mut Index, fresh: Vec<(String, CachedPart)>) {
    for (id, part) in fresh {
        if let Some(&i) = index.positions.get(&id) {
            let run = &mut index.runs[i].1;
            // An archive pass may have rewritten the run since, with its own
            // entry: the one encoded before must not come back.
            let newer = run.snapshot_part.as_ref().is_some_and(|kept| kept.count == part.count && Arc::ptr_eq(&kept.shadows, &part.shadows));
            if run.event_count == part.count && !newer {
                run.snapshot_part = Some(part);
            }
        }
    }
}

pub(super) fn restore(
    payload: &Value,
    legacy: &crate::store_archive::LegacyReader,
) -> AgentResult<Index> {
    // C returns this payload only after validating its HMAC, head and anchor.
    // No decompression happens in the unauthenticated read_candidate path.
    let metrics = codec::metrics(payload);
    let already_segmented = payload["schema"] == blocks::SCHEMA_V3;
    let (decoded, rows) = if already_segmented {
        blocks::decode(payload, &metrics)?
    } else {
        (codec::decode_authenticated(payload)?, Vec::new())
    };
    let payload = &decoded;
    let fail = unknown;
    if payload["schema"] != SCHEMA {
        return Err(fail());
    }
    let mut index = Index {
        runs: Vec::new(),
        positions: HashMap::new(),
        total_events: 0,
        ids: serde_json::from_value(payload.get("ids").ok_or_else(fail)?.clone())
            .map_err(|_| fail())?,
        unavailable: None,
        closing: false,
        snapshot_at: payload["eventCount"].as_u64().ok_or_else(fail)?,
        snapshot_order: 0,
        snapshot_status: "loaded",
        snapshot_metrics: metrics,
        snapshot_begun: None,
        migrate_on_verification: false,
        send_prompts: None,
    };
    if index.ids.values().any(|n| *n > 9_007_199_254_740_991) {
        return Err(fail());
    }
    let mut blocks = rows.into_iter();
    for encoded in payload["runs"].as_array().ok_or_else(fail)? {
        let mut value = legacy.decode_raw(encoded.as_str().ok_or_else(fail)?)?;
        let id = value["id"].as_str().ok_or_else(fail)?.to_owned();
        if !(valid_id(&id) || kernel::is_project_stream(&id)) || index.positions.contains_key(&id) {
            return Err(fail());
        }
        let count =
            usize::try_from(value["count"].as_u64().ok_or_else(fail)?).map_err(|_| fail())?;
        if count == 0 || count as u64 > index.snapshot_at {
            return Err(fail());
        }
        index.total_events = index.total_events.saturating_add(count as u64);
        let control = value["control"].as_bool().ok_or_else(fail)?;
        let validation =
            kernel::ValidationState::from_snapshot(&mut value["validation"], count).ok_or_else(fail)?;
        let summary = value
            .get_mut("summary")
            .filter(|v| v.is_object() && v["runId"] == id)
            .ok_or_else(fail)?
            .take();
        let events: Vec<Value> = if control {
            let events: Vec<Value> =
                serde_json::from_value(value.get_mut("controlEvents").ok_or_else(fail)?.take()).map_err(|_| fail())?;
            if events.len() != count
                || events
                    .iter()
                    .enumerate()
                    .any(|(i, e)| e["runId"] != id || e["seq"].as_u64() != Some(i as u64 + 1))
            {
                return Err(fail());
            }
            events
        } else {
            if !value["controlEvents"].is_null() {
                return Err(fail());
            }
            Vec::new()
        };
        let projection =
            kernel::WireProjection::from_snapshot(&mut value["projection"], legacy.shadows()?)
                .ok_or_else(fail)?;
        if !control && projection.logic_view()["runId"] != id {
            return Err(fail());
        }
        index.positions.insert(id.clone(), index.runs.len());
        index.runs.push((
            id,
            RunIndex {
                events,
                event_count: count,
                history_loaded: control,
                details: None,
                summary,
                projection,
                validation,
                control,
                policy_opaque: value["policyOpaque"].as_bool().ok_or_else(fail)?,
                snapshot_part: None,
            },
        ));
        let run = &mut index.runs.last_mut().ok_or_else(unknown)?.1;
        let cached = blocks.next();
        let header = if let Some(details) = cached.as_ref().and_then(|row| row.details.clone()) {
            let state = run.projection.logic_view();
            if !run.can_defer() || state.get("toolCalls") != Some(&Value::Null)
                || state.get("evidence") != Some(&Value::Null) {
                return Err(unknown());
            }
            run.details = Some(details);
            cached.map(|row| row.header)
        } else {
            // Migrate one row at a time. Never accumulate the full set of
            // legacy evidence trees just to immediately discard them.
            run.defer_details()?;
            if run.details.is_some() {
                value["projection"] = run.projection.snapshot_value();
                value["summary"] = run.summary.clone();
                value["validation"] = run.validation.snapshot_value().ok_or_else(unknown)?;
                let text = crate::projection_legacy_strings::encode(&value, &run.projection.shadows);
                Some(Details { raw: text.len(), zipped: compress_run(&text)? })
            } else {
                cached.map(|row| row.header)
            }
        };
        if let Some(block) = header {
            run.snapshot_part = Some(CachedPart { count: run.event_count, shadows: run.projection.shadows.clone(), block });
        }
    }
    let shadows = legacy.shadows()?;
    let segmented = index.runs.iter().any(|(_,run)| run.details.is_some());
    index.migrate_on_verification = segmented && !already_segmented;
    for (i, (_, run)) in index.runs.iter_mut().enumerate() {
        run.projection.shadows = shadows.clone();
        if let Some(part) = &mut run.snapshot_part {
            part.shadows = shadows.clone();
        } else if segmented {
            let text = payload["runs"][i].as_str().ok_or_else(unknown)?;
            let block = Details { raw: text.len(), zipped: compress_run(text)? };
            run.snapshot_part = Some(CachedPart { count: run.event_count, shadows: shadows.clone(), block });
        }
    }
    if event_count(&index) != index.snapshot_at {
        return Err(fail());
    }
    Ok(index)
}

pub(super) fn initial_summary(event: &Value) -> Value {
    let mut summary = json!({"runId": event["runId"], "lastTs": null, "terminal": false,
        "startedAt": null, "workspaceId": null, "workspaceRootRef": null});
    fold_summary(&mut summary, event);
    summary
}

/// Why a turn has no Undo, as its last event says it.
pub(crate) const UNDO_HINTS: [&str; 6] = ["undoBlockedByOverlap", "commandsWithoutUndo", "undoCopyLate", "undoCopyNone", "undoCopyPending", "undoCopyWaiting"];

pub(super) fn fold_summary(summary: &mut Value, event: &Value) {
    summary["lastTs"] = event["ts"].clone();
    let kind = event["kind"].as_str().unwrap_or_default();
    if matches!(kind, "run.finished" | "run.failed" | "run.cancelled") {
        summary["terminal"] = json!(true);
        for hint in UNDO_HINTS {
            if event["payload"][hint] == true {
                summary[hint] = Value::Bool(true);
            }
        }
    }
    if kind == "run.started" {
        let nonempty = |value: &Value| {
            value
                .as_str()
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |s| json!(s))
        };
        summary["startedAt"] = event["ts"].clone();
        summary["workspaceId"] = nonempty(&event["payload"]["workspace"]["id"]);
        summary["workspaceRootRef"] = nonempty(&event["payload"]["workspace"]["rootRef"]);
        if let Some(scope) = super::studio_send_scope(&event["payload"]) {
            summary["sendPromptScope"] = serde_json::json!(scope);
        }
    }
}

impl RuntimeStore {
    /// Only a hint. Check the original admission and conversation visibility
    /// before showing it. A missing turn alone should never load old histories.
    pub(crate) fn recorded_undo_hint(&self, id: &str, workspace: &Value, hint: &str) -> AgentResult<bool> {
        let index = self.lock()?;
        let Some(&position) = index.positions.get(id) else { return Ok(false) };
        let run = &index.runs[position].1;
        if run.control || self.writer.is_none() || run.summary["workspaceId"] != *workspace
            || run.summary[hint] != true
        {
            return Ok(false);
        }
        self.require_verified()?;
        Ok(true)
    }

    /// The end of a run settles the hint above; until then the live owner has it.
    /// A run this journal does not hold is not running.
    pub(crate) fn run_ended(&self, id: &str) -> AgentResult<bool> {
        let index = self.lock()?;
        Ok(index.positions.get(id).is_none_or(|&position| index.runs[position].1.summary["terminal"] == true))
    }

    pub(super) fn require_verified(&self) -> AgentResult<()> {
        self.writer
            .as_ref()
            .ok_or_else(unsigned_mutation)?
            .last_committed_head()
            .map(|_| ())
            .map_err(AgentError::from)
    }

    /// The whole snapshot while the caller holds the store: opening, the
    /// compaction swap and shutdown, where nothing else may run in between.
    pub(super) fn persist_state_snapshot(&self, index: &mut Index) -> AgentResult<()> {
        let pending = self.prepare_snapshot(index, true)?;
        let (result, status, metrics, fresh) = self.seal_and_write_state_snapshot(pending);
        keep_parts(index, fresh);
        if let Some(status) = status {
            index.snapshot_status = status;
            index.snapshot_metrics = metrics;
        }
        result
    }

    /// 28 Nov 2026 (Maintainer's log, a 56 s start): the archive ledger is part of what a state
    /// snapshot is bound to. Expiring archived details publishes a new ledger and wrote no new
    /// snapshot, so the one on disk no longer matched; unless the app then closed cleanly, the
    /// next start rebuilt the state from every event (783,067 of them, 45 s) before the window
    /// loaded its page. Whoever changed the ledger calls this once it is done. The state and its
    /// head are fixed under the lock; compressing and writing happen after it is released.
    pub(crate) fn refresh_state_snapshot(&self) -> bool {
        // The ledger changed what archived events read as: the run-history rows worked out
        // before it are not kept either (a kept file would be refused at the next start anyway).
        self.forget_history_rows();
        let pending = match self.index.lock() {
            Ok(mut index) if index.unavailable.is_none() && !index.closing => self.begin_state_snapshot(&mut index).ok(),
            _ => None,
        };
        pending.is_some_and(|pending| self.finish_state_snapshot(pending))
    }

    pub(super) fn upgrade_verified_snapshot(&self) {
        let pending = {
            let Ok(mut index) = self.index.lock() else { return };
            if !index.migrate_on_verification || index.closing || index.unavailable.is_some()
                || index.snapshot_begun.is_some() || index.snapshot_status != "verification_unavailable"
            {
                return;
            }
            index.migrate_on_verification = false;
            self.begin_state_snapshot(&mut index).ok().map(|mut pending| {
                pending.opened_from = self.opened_old_cache.lock().ok().and_then(|mut digest| digest.take());
                pending
            })
        };
        if let Some(pending) = pending {
            self.finish_state_snapshot(pending);
        }
    }

    /// Every `INTERVAL` events. Only the calculated state and the head it
    /// belongs to are taken here, under the store lock; the caller finishes
    /// the rest with [`RuntimeStore::finish_state_snapshot`] after releasing it.
    pub(super) fn maybe_snapshot(&self, index: &mut Index) -> Option<PendingSnapshot> {
        if event_count(index).saturating_sub(index.snapshot_at) < INTERVAL
            || index.snapshot_begun.is_some_and(|begun| begun.elapsed() < MIN_SPACING)
        {
            return None;
        }
        let pending = self.begin_state_snapshot(index).ok()?;
        index.snapshot_begun = Some(Instant::now());
        Some(pending)
    }

    /// SPEED AUDIT ITEM 7 (2026-11-08). Compressing, authenticating and writing
    /// the state (195 MB of JSON on the reference system, 32 MB on disk, ~9 times a
    /// day) used to run inside `append` with the store lock held, so every
    /// agent, run list and run read waited for it. Now it runs after the lock
    /// is released, on the thread whose append was due; the state and its head
    /// were fixed under the lock, so the file is exactly what it was before.
    pub(super) fn finish_state_snapshot(&self, pending: PendingSnapshot) -> bool {
        let count = pending.count;
        let order = pending.order;
        let (result, status, metrics, fresh) = self.seal_and_write_state_snapshot(pending);
        // A newer snapshot already won the write gate.
        let Some(status) = status else { return result.is_ok() };
        if let Ok(mut index) = self.index.lock() {
            // An older writer may have released the file gate, then waited
            // for a compaction swap or a second capture of the same count.
            if index.snapshot_order != order {
                return result.is_ok();
            }
            keep_parts(&mut index, fresh);
            // A later snapshot already started reports for itself.
            if index.snapshot_at == count {
                index.snapshot_status = status;
                index.snapshot_metrics = metrics;
            }
        }
        result.is_ok()
    }

    pub(super) fn begin_state_snapshot(&self, index: &mut Index) -> AgentResult<PendingSnapshot> {
        self.prepare_snapshot(index, false)
    }

    fn prepare_snapshot(&self, index: &mut Index, synchronous: bool) -> AgentResult<PendingSnapshot> {
        let started = Instant::now();
        let result = (|| -> AgentResult<PendingSnapshot> {
            index.snapshot_status = "verification_unavailable";
            self.require_verified()?;
            index.snapshot_at = event_count(index);
            let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
            index.snapshot_status = "state_serialization_failed";
            let parts = collect_parts(index, &self.legacy, synchronous)?;
            // This private cache contains calculated canonical state only.
            // Output was masked at commit; LiveOriginals never enter payload().
            // Do not reinterpret the entire state JSON as new tool output: that
            // changes the canonical contract and can exhaust the output matcher.
            index.snapshot_status = "proof_failed";
            let count = json!(parts.event_count);
            let ticket = writer
                .exclusive(move |journal| journal.state_snapshot_ticket(&count))
                .map_err(AgentError::from)?
                .map_err(AgentError::from)?;
            index.snapshot_status = "writing";
            index.snapshot_order = write_gate(&self.config.root_dir)
                .order
                .fetch_add(1, Ordering::SeqCst) + 1;
            Ok(PendingSnapshot {
                count: index.snapshot_at,
                order: index.snapshot_order,
                parts,
                ticket,
                started,
                locked: started.elapsed(),
                opened_from: None,
            })
        })();
        // Before verification every append past the interval asks again; that
        // refusal costs nothing and is not traced, or it would be one line per
        // event until the background verifier finishes.
        let refused_unverified = index.snapshot_status == "verification_unavailable";
        if let (Err(error), false) = (&result, refused_unverified) {
            trace_snapshot(
                index.snapshot_at,
                index.snapshot_status,
                started.elapsed(),
                None,
                &Metrics::default(),
                &error.code,
            );
        }
        result
    }

    /// Never called with the store lock required: it takes only the root's
    /// write gate, so a deferred write and a locked one cannot interleave, and
    /// a snapshot begun earlier never replaces one begun later.
    fn seal_and_write_state_snapshot(
        &self,
        pending: PendingSnapshot,
    ) -> (AgentResult<()>, Option<&'static str>, Metrics, Vec<(String, CachedPart)>) {
        let gate = write_gate(&self.config.root_dir);
        let mut written = gate.written.lock().unwrap_or_else(|p| p.into_inner());
        if pending.order < *written {
            return (Ok(()), None, Metrics::default(), Vec::new());
        }
        let PendingSnapshot {
            count,
            order,
            parts,
            ticket,
            started,
            locked,
            opened_from,
        } = pending;
        let mut metrics = Metrics::default();
        let mut status = "state_serialization_failed";
        let mut fresh = Vec::new();
        let count_value = json!(parts.event_count);
        let result = (|| -> AgentResult<u64> {
            use base64::Engine as _;
            // n10 H2 (step 3): the file is written as a stream, byte for
            // byte what encoding the whole payload, sealing it and writing
            // the envelope gave (`write_buffered_for_tests`), holding only
            // the compressed state (the reference system: a 0.6–0.9 GB jump before).
            let use_blocks = parts.details.iter().any(Option::is_some);
            let (schema, codec_name, compressed) = if use_blocks {
                (blocks::SCHEMA_V3, blocks::CODEC, blocks::encode(parts, &mut metrics, &mut fresh)?)
            } else {
                let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
                let (raw_bytes, encoded) = parts.stream(&mut encoder, codec::MAX_RAW_BYTES).inspect_err(|error| {
                    if error.code == "state_snapshot_raw_too_large" {
                        status = "raw_too_large";
                    }
                })?;
                metrics.raw_bytes = raw_bytes;
                fresh = encoded;
                status = "compression_failed";
                (codec::SCHEMA, codec::CODEC, encoder.finish().map_err(|_| unknown())?)
            };
            metrics.compressed_bytes = compressed.len() as u64;
            let fields = json!({"schema": schema, "eventCount": count_value, "codec": codec_name,
                "rawBytes": metrics.raw_bytes, "compressedBytes": metrics.compressed_bytes});
            // Base64 of whole 3-byte groups joins to the base64 of the whole.
            const PIECE: usize = 3 * 64 * 1024;
            let encode = |piece: &[u8]| base64::engine::general_purpose::STANDARD.encode(piece);
            status = "proof_failed";
            let mut hasher = codevalanche_agent_durable_writer::PayloadHasher::new(&fields, "data").map_err(|_| unknown())?;
            for piece in compressed.chunks(PIECE) {
                hasher.update(encode(piece).as_bytes());
            }
            let payload_hash = hasher.finish();
            let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
            let sealed_count = fields["eventCount"].clone();
            let proof = writer
                .exclusive(move |journal| journal.seal_state_snapshot_hash(ticket, &sealed_count, payload_hash))
                .map_err(AgentError::from)?
                .map_err(AgentError::from)?;
            status = "envelope_encoding_failed";
            const MARK: &str = "\u{0}codevalanche-stream-mark\u{0}";
            let mut shell_payload = fields;
            shell_payload["data"] = json!(MARK);
            let shell = serde_json::to_string(&json!({"payload": shell_payload, "proof": proof})).map_err(|_| unknown())?;
            let mark = serde_json::to_string(MARK).map_err(|_| unknown())?;
            let (head, tail) = shell.split_once(&mark).ok_or_else(unknown)?;
            let size = (head.len() + 2 + compressed.len().div_ceil(3) * 4 + tail.len()) as u64;
            if size > MAX_BYTES {
                status = "too_large";
                return Err(unknown());
            }
            status = "write_failed";
            let path = codevalanche_projects::fs::checked_path(&self.config.root_dir, FILE, true)?;
            if use_blocks {
                blocks::protect_previous(&self.config.root_dir, &path, opened_from.as_ref())?;
            }
            let contents = codevalanche_projects::fs::private_stream(|file| {
                file.write_all(head.as_bytes())?;
                file.write_all(b"\"")?;
                for piece in compressed.chunks(PIECE) {
                    file.write_all(encode(piece).as_bytes())?;
                }
                file.write_all(b"\"")?;
                file.write_all(tail.as_bytes())?;
                Ok(())
            });
            codevalanche_projects::fs::write_atomic(&path, contents)?;
            status = "written";
            Ok(size)
        })();
        if result.is_ok() {
            *written = order;
        }
        let outcome = result
            .as_ref()
            .err()
            .map_or("ok", |error| error.code.as_str());
        trace_snapshot(
            count,
            status,
            locked,
            Some(started.elapsed()),
            &metrics,
            outcome,
        );
        (result.map(|_| ()), Some(status), metrics, fresh)
    }

    /// Explicit I/O boundary, after whole-log verification. A failed historical
    /// read makes the owner unavailable instead of publishing partial history.
    pub(super) fn hydrate_history(&self, index: &mut Index, id: &str) -> AgentResult<()> {
        self.hydrate_histories(index, std::iter::once(id), true)
    }

    /// Check only the requested keys. Resident and unknown runs need neither
    /// a journal walk nor an allocation for a set of owned run IDs.
    pub(super) fn hydrate_histories<'a>(
        &self,
        index: &mut Index,
        ids: impl Iterator<Item = &'a str> + Clone,
        with_recent: bool,
    ) -> AgentResult<()> {
        if !ids.clone().any(|id| {
            index.positions.get(id).is_some_and(|&i| !index.runs[i].1.history_loaded)
        }) {
            return Ok(());
        }
        self.require_verified()?;
        let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
        // Owner, 8 Nov 2026 (1.1.36 at 4 GB): opening ONE old run loaded every
        // run's history and kept it (0.6 -> 2.4 GB on a 331 MB journal). The
        // whole log is still verified; only the asked run and the most recent
        // runs (the ones a person switches between) are collected and held.
        // Owner, 9 Nov 2026 (1.1.39 at 2.8 GB): "recent" counted only runs
        // not yet held, so each read of an old run reached 80 runs further
        // back; a startup sweep of six old runs held 330 histories (+0.8 GB
        // on a copy). Recent now means the newest runs of the journal.
        let mut requested = index
            .runs
            .iter()
            .rev()
            .filter(|(_, run)| !run.control)
            .take(if with_recent { RECENT_RUNS_HELD } else { 0 })
            .filter(|(_, run)| !run.history_loaded)
            .map(|(id, _)| id.clone())
            .collect::<std::collections::HashSet<_>>();
        requested.extend(ids.map(str::to_owned));
        let (events, requested) = writer
            .exclusive(move |journal| (journal.verified_events_of(&requested), requested))
            .map_err(AgentError::from)?;
        let result = (|| {
            let mut histories = HashMap::<String, Vec<Value>>::new();
            for event in events.map_err(AgentError::from)? {
                let run_id = event["runId"].as_str().ok_or_else(unknown)?;
                histories.entry(run_id.into()).or_default().push(event);
            }
            for id in &requested {
                let Some(&position) = index.positions.get(id) else { continue };
                let run = &mut index.runs[position].1;
                if run.history_loaded {
                    continue;
                }
                let events = histories.remove(id).unwrap_or_default();
                if events.len() != run.event_count {
                    return Err(unknown());
                }
                run.events = events;
                run.history_loaded = true;
            }
            Ok(())
        })();
        if result.is_err() {
            index.unavailable = Some(unknown());
        }
        result
    }

    /// Terminal barrier used by the hidden-window shutdown worker. The index
    /// lock waits for every RuntimeStore append's durable acknowledgment.
    pub fn drain_for_shutdown(&self) -> Result<(), String> {
        let mut index = self
            .index
            .lock()
            .map_err(|_| "runtime_truth_unknown".to_owned())?;
        let uncertainty = index.unavailable.as_ref().map(|error| error.code.clone());
        if !index.closing {
            index.closing = true;
            if uncertainty.is_none() {
                let _ = self.persist_state_snapshot(&mut index);
            }
        }
        self.writer
            .as_ref()
            .map_or(Ok(()), |writer| writer.drain_for_shutdown())?;
        match uncertainty {
            Some(reason) => Err(reason),
            None => Ok(()),
        }
    }
}
