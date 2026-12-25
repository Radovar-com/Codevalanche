//! Which runs a pass rewrites, what it would save, and the rewrite itself
//! (`selectCodevalancheAgentJournalCompactionRuns`, `estimateSavings`,
//! `rewriteJournal`, `verifyRewrite`), streaming, with no journal lock: the
//! snapshot's lines 1..N are never changed by a writer.
use codevalanche_fs_journal::io_scope;
use super::{
    archive::{ArchiveRecord, ArchiveWriter},
    create_new_under,
    forget::forget_plan,
    ledger::{self, Ledger},
    line::{self, LineContext, LinePlan},
    parse_iso, sha256_hex,
    walk::{self, Walked},
    write_durably, CResult, CompactionResult, Fault, HeldRuns,
};
use codevalanche_agent_durable_writer::{persisted_json_line, RecordVerifier};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::Path,
};

#[cfg(test)]
thread_local! { pub(super) static SCAN_BYTES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) }; }

/// `scanCodevalancheAgentDurableEventLogJsonl` over `[start, end)`: each
/// non-blank line, trimmed, numbered from 1. `visit` false stops the scan.
pub(crate) fn scan(path:&Path,start:u64,end:u64,visit:impl FnMut(u64,&str)->CResult<bool>)->CResult<u64> {
    scan_mirrored(path,start,end,None,visit)
}

fn scan_mirrored(path:&Path,start:u64,end:u64,mut mirror:Option<&mut dyn Write>,mut visit:impl FnMut(u64,&str)->CResult<bool>)->CResult<u64> {
    if end <= start {
        return Ok(0);
    }
    let mut file = io_scope::File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut reader = BufReader::with_capacity(1 << 20, file.take(end - start));
    let mut raw = Vec::new();
    // Keep the original line endings and blanks. Bound the mirror to the
    // same transfer size as copy_range, with no deferred write on error.
    const CHUNK: usize = 64 * 1024;
    let mut pending = Vec::new();
    let mut count = 0;
    loop {
        raw.clear();
        if reader.read_until(b'\n', &mut raw).map_err(|e| e.to_string())? == 0 {
            break;
        }
        if let Some(copy) = mirror.as_mut() {
            let mut rest = raw.as_slice();
            while !rest.is_empty() {
                let n = rest.len().min(CHUNK - pending.len());
                pending.extend_from_slice(&rest[..n]);
                rest = &rest[n..];
                if pending.len() == CHUNK {
                    copy.write_all(&pending).map_err(|e| e.to_string())?;
                    pending.clear();
                }
            }
        }
        #[cfg(test)]
        SCAN_BYTES.with(|b| b.set(b.get() + raw.len() as u64));
        let text = std::str::from_utf8(&raw).map_err(|_| "codevalanche_agent_journal_line_not_utf8".to_owned())?;
        let text = text.trim_matches(|c: char| c.is_ascii_whitespace());
        if text.is_empty() {
            continue;
        }
        count += 1;
        if !visit(count, text)? {
            break;
        }
    }
    if let Some(copy) = mirror {
        copy.write_all(&pending).map_err(|e| e.to_string())?;
    }
    Ok(count)
}

#[test]
fn the_backup_mirror_batches_records_without_losing_the_tail_or_write_errors() {
    struct Sink {
        writes: usize,
        bytes: Vec<u8>,
        fail: bool,
    }
    impl Write for Sink {
        fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.writes += 1;
            if self.fail { return Err(std::io::Error::other("mirror-write")); }
            self.bytes.extend_from_slice(data);
            Ok(data.len())
        }
    }
    let raw = "  {\"event\":true}\r\n".repeat(12_000) + "\n{}";
    let path = std::env::temp_dir().join(format!("cv-mirror-{}.jsonl", super::uuid8()));
    std::fs::write(&path, raw.as_bytes()).unwrap();
    let mut sink = Sink { writes: 0, bytes: Vec::new(), fail: false };
    let n = scan_mirrored(&path, 0, raw.len() as u64, Some(&mut sink), |_, _| Ok(true)).unwrap();
    assert_eq!(n, 12_001);
    assert_eq!(sink.bytes, raw.as_bytes());
    assert!(sink.writes <= 5, "mirror performed {} writes", sink.writes);
    sink.fail = true;
    let err = scan_mirrored(&path, 0, 30, Some(&mut sink), |_, _| Ok(true)).unwrap_err();
    assert_eq!(err, "mirror-write");
    std::fs::remove_file(path).unwrap();
}

/// How long after its expiry a lease still counts.
const LEASE_GRACE_MS: i64 = 60 * 60_000;

/// `readCodevalancheAgentJournalHeldRunIds`: runs a worker lease or a run lease
/// holds (unexpired, lapsed within the grace, or unreadable).
pub(crate) fn held_run_ids(root:&Path,now_ms:i64)->CResult<HashSet<String>> {
    lease_state(root,now_ms).map(|(held,_)|held)
}

pub(super) fn lease_state(root:&Path,now_ms:i64)->CResult<(HashSet<String>,Option<i64>)> {
    let mut held = HashSet::new();
    let mut deadline=None;
    for (folder, suffix) in [("worker-leases", ".worker.json"), ("leases", ".lease.json")] {
        let entries = match io_scope::read_dir(root.join(folder)) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue };
            let Some(encoded) = name.strip_suffix(suffix) else { continue };
            let Some(run_id) = decode_uri_component(encoded) else { continue };
            let expires_at = io_scope::read(entry.path())
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|lease| lease["expiresAt"].as_str().and_then(parse_iso));
            let until=expires_at.map(|at|at.saturating_add(LEASE_GRACE_MS));
            if until.is_none_or(|at|at>now_ms) {
                held.insert(run_id);
                if let Some(at)=until {deadline=Some(deadline.map_or(at,|d:i64|d.min(at)));}
            }
        }
    }
    Ok((held,deadline))
}

/// `decodeURIComponent`; None where it would throw.
fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `selectCodevalancheAgentJournalCompactionRuns`: finished, settled, last
/// written before the cutoff, held by no worker or lease.
pub(crate) fn select_runs(walked: &Walked, cutoff_ms: i64, held: &HashSet<String>) -> (HashSet<String>, HeldRuns) {
    let mut eligible = HashSet::new();
    let mut back = HeldRuns::default();
    for run in &walked.order {
        let summary = &walked.runs[run];
        if !summary.terminal {
            back.open += 1;
        } else if !summary.pending_approvals.is_empty() || !summary.pending_questions.is_empty() {
            back.awaiting_user += 1;
        } else if parse_iso(&summary.last_ts).is_none_or(|ended| ended > cutoff_ms) {
            back.recent += 1;
        } else if held.contains(run) {
            back.held += 1;
        } else {
            eligible.insert(run.clone());
        }
    }
    (eligible, back)
}

/// `JSON.parse` of a committed line for the planner. A line serde cannot hold
/// (a lone surrogate escape) stays as it is: never rewritten, never lost.
fn parse(text: &str) -> Option<Value> {
    serde_json::from_str(text).ok()
}

#[derive(Default)]
pub(crate) struct Estimate {
    pub saved_bytes: u64,
    pub archived_raw_bytes: u64,
    pub rewritten_lines: u64,
    /// Lines of deleted chats' runs that still hold text.
    pub forgotten_lines: u64,
}

impl Estimate {
    /// A line of a run of a deleted chat (`forget.rs`): all its text goes.
    fn observe_forgotten(&mut self,text:&str)->bool {
        let Some(event)=parse(text) else {return false};
        let next=forget_plan(&event);
        if next==event {return false;}
        self.rewritten_lines+=1;
        self.forgotten_lines+=1;
        self.saved_bytes+=(text.len() as u64).saturating_sub(persisted_json_line(&next).len() as u64);
        true
    }
    pub(super) fn observe(&mut self,text:&str,verifier:&RecordVerifier,context:&mut LineContext)->CResult<()> {
        let Some(event)=parse(text) else {return Ok(())};
        if let LinePlan::Rewrite{next,archive_line,..}=line::plan(&event,verifier,context)? {
            self.rewritten_lines+=1;
            self.saved_bytes+=(text.len() as u64).saturating_sub(persisted_json_line(&next).len() as u64);
            if archive_line.is_some() {self.archived_raw_bytes+=text.len() as u64;}
        }
        Ok(())
    }
}

fn scan_source(events:&Path, bytes:u64, text:Option<&str>, mut visit:impl FnMut(u64,&str)->CResult<bool>)->CResult<u64> {
    let Some(text)=text else {return scan(events,0,bytes,visit)};
    let mut count=0;
    for line in text.split_terminator('\n') {
        let line=line.trim_matches(|c:char|c.is_ascii_whitespace());
        if !line.is_empty() {
            count+=1;
            if !visit(count,line)? {break;}
        }
    }
    Ok(count)
}


fn run_of(text:&str)->Option<String> {
    parse(text).and_then(|e|e["runId"].as_str().map(str::to_owned))
}

pub(crate) fn estimate(
    events:&Path, events_bytes:u64, eligible:&[u8], runs:&HashSet<String>,
    old:Option<&Ledger>, verifier:&RecordVerifier, source:&walk::VerifiedSource, forgotten:&HashSet<String>,
)->CResult<Estimate> {
    let mut out=Estimate::default();
    if let Some(estimates) = source.estimates.as_ref().filter(|_| runs.is_disjoint(forgotten)) {
        for found in runs.iter().filter_map(|run| estimates.get(run)) {
            out.saved_bytes+=found.saved_bytes;
            out.archived_raw_bytes+=found.archived_raw_bytes;
            out.rewritten_lines+=found.rewritten_lines;
        }
        return Ok(out);
    }
    let mut context=LineContext::default();
    scan_source(events,events_bytes,source.text.as_deref(),|number,text|{
        if ledger::bit(eligible,number) {
            if !forgotten.is_empty() && run_of(text).is_some_and(|run|forgotten.contains(&run)) {
                out.observe_forgotten(text);
            } else if !old.is_some_and(|l|l.is_rewritten(number)) {
                out.observe(text,verifier,&mut context)?;
            }
        }
        Ok(true)
    })?;
    Ok(out)
}

pub(crate) struct Rewrite {
    pub bitmap: Vec<u8>,
    pub digest: String,
    pub rewritten_count: u64,
    pub archived_events: u64,
    pub masked_events: u64,
    pub archived_raw_bytes: u64,
    pub bytes: u64,
    pub hash: Sha256,
    pub archive_index: Value,
    /// The runs with a line that reads differently now.
    pub runs: HashSet<String>,
}

pub(crate) struct RewriteInput<'a> {
    pub root: &'a Path,
    pub temp: &'a Path,
    pub archive_temp: &'a Path,
    pub pass_id: &'a str,
    pub archive_relative: &'a str,
    pub event_count: u64,
    pub events_bytes: u64,
    pub source: &'a walk::VerifiedSource,
    pub eligible: &'a [u8],
    pub old: Option<&'a Ledger>,
    pub verifier: &'a RecordVerifier,
    pub fault: &'a Fault,
    /// Runs of deleted chats (`forget.rs`): their eligible lines lose all text.
    pub forgotten: &'a HashSet<String>,
}

/// `rewriteJournal`: the new journal and the archive, to temp files. A
/// failure removes both; a simulated kill leaves them, as a kill would.
pub(crate) fn rewrite(input:RewriteInput<'_>)->CResult<Rewrite> {rewrite_mirrored(input,None)}

pub(super) fn rewrite_mirrored(input:RewriteInput<'_>,mirror:Option<&mut dyn Write>)->CResult<Rewrite> {
    let events = input.root.join("events.jsonl");
    let hashes=&input.source.audit_hashes;
    let mut archive = ArchiveWriter::create(input.root, input.archive_temp, input.pass_id, input.archive_relative)?;
    let file = match create_new_under(input.root, input.temp) {
        Ok(file) => file,
        Err(error) => {
            archive.abort();
            return Err(error);
        }
    };
    let mut out = BufWriter::with_capacity(1 << 20, file);
    let mut state = Rewrite {
        bitmap: vec![0; input.event_count.div_ceil(8) as usize],
        digest: ledger::digest_seed(),
        rewritten_count: 0,
        archived_events: 0,
        masked_events: 0,
        archived_raw_bytes: 0,
        bytes: 0,
        hash: Sha256::new(),
        archive_index: Value::Null,
        runs: HashSet::new(),
    };
    let (mut old_digest, mut old_folded) = (ledger::digest_seed(), 0u64);
    let mut context = LineContext::default();
    let midway = input.event_count.div_ceil(2);
    let result = (|| -> CResult<()> {
        let mut emit = |state: &mut Rewrite, text: &str| -> CResult<()> {
            out.write_all(text.as_bytes()).and_then(|_| out.write_all(b"\n")).map_err(|e| e.to_string())?;
            state.hash.update(text.as_bytes());
            state.hash.update(b"\n");
            state.bytes += text.len() as u64 + 1;
            Ok(())
        };
        let mut rewrite_line=|number:u64,text:&str| {
            if number > input.event_count {
                return Err("codevalanche_agent_journal_compaction_unsigned_line".into());
            }
            if number == midway {
                input.fault.at("rewrite-midway")?;
            }
            let at = (number - 1) as usize * 64;
            let original = format!("sha256:{}", std::str::from_utf8(&hashes[at..at + 64]).map_err(|e| e.to_string())?);
            let live = format!("sha256:{}", sha256_hex(text.as_bytes()));
            let forgotten_line = || -> Option<Value> {
                if input.forgotten.is_empty() || !ledger::bit(input.eligible, number) {
                    return None;
                }
                let event = parse(text)?;
                input.forgotten.contains(event["runId"].as_str()?).then(|| forget_plan(&event))
            };
            if input.old.is_some_and(|l| l.is_rewritten(number)) {
                if let Some(next) = forgotten_line() {
                    // A deleted chat's line an earlier pass rewrote: its stub loses its text too.
                    old_digest = ledger::fold(&old_digest, number, &original, &live);
                    old_folded += 1;
                    let next_text = persisted_json_line(&next);
                    ledger::set_bit(&mut state.bitmap, number);
                    state.digest = ledger::fold(&state.digest, number, &original, &format!("sha256:{}", sha256_hex(next_text.as_bytes())));
                    state.rewritten_count += 1;
                    state.runs.extend(next["runId"].as_str().map(str::to_owned));
                    emit(&mut state, &next_text)?;
                    return Ok(true);
                }
                // Rewritten by an earlier pass: carried as it is, still named by the ledger.
                old_digest = ledger::fold(&old_digest, number, &original, &live);
                old_folded += 1;
                ledger::set_bit(&mut state.bitmap, number);
                state.digest = ledger::fold(&state.digest, number, &original, &live);
                state.rewritten_count += 1;
                emit(&mut state, text)?;
                return Ok(true);
            }
            if live != original {
                return Err(format!("codevalanche_agent_journal_compaction_source_hash_mismatch:{number}"));
            }
            let planned = if let Some(next) = forgotten_line() {
                let event = parse(text).ok_or("codevalanche_agent_journal_compaction_forget_parse")?;
                (next != event).then_some((LinePlan::Rewrite { next, archive_line: None, masked: false }, event))
            } else if ledger::bit(input.eligible, number) {
                match parse(text) {
                    Some(event) => Some((line::plan(&event, input.verifier, &mut context)?, event)),
                    None => None,
                }
            } else {
                None
            };
            let Some((LinePlan::Rewrite { next, archive_line, masked }, event)) = planned else {
                emit(&mut state, text)?;
                return Ok(true);
            };
            let next_text = persisted_json_line(&next);
            if let Some(archived) = &archive_line {
                archive.add(ArchiveRecord {
                    line: number,
                    run_id: event["runId"].as_str().unwrap_or(""),
                    seq: &event["seq"],
                    original_hash: &original,
                    masked,
                    text: archived,
                })?;
                state.archived_events += 1;
                state.archived_raw_bytes += text.len() as u64;
            }
            if masked {
                state.masked_events += 1;
            }
            if let Some(run) = event["runId"].as_str().filter(|run| !state.runs.contains(*run)) {
                state.runs.insert(run.to_owned());
            }
            ledger::set_bit(&mut state.bitmap, number);
            state.digest = ledger::fold(&state.digest, number, &original, &format!("sha256:{}", sha256_hex(next_text.as_bytes())));
            state.rewritten_count += 1;
            emit(&mut state, &next_text)?;
            Ok(true)
        };
        let lines=match mirror {
            Some(copy)=>scan_mirrored(&events,0,input.events_bytes,Some(copy),&mut rewrite_line)?,
            None=>scan_source(&events,input.events_bytes,input.source.text.as_deref(),&mut rewrite_line)?,
        };
        if lines != input.event_count {
            return Err(format!("codevalanche_agent_journal_compaction_line_count:{}:{lines}", input.event_count));
        }
        if let Some(old) = input.old {
            if old.line_count > input.event_count {
                return Err(format!("codevalanche_agent_event_log_archive_ledger_coverage_mismatch:{}:{}", old.line_count, input.event_count));
            }
            if old_folded != old.rewritten_count {
                return Err(format!("codevalanche_agent_event_log_archive_ledger_count_mismatch:{}:{old_folded}", old.rewritten_count));
            }
            if old_digest != old.digest {
                return Err("codevalanche_agent_event_log_archive_ledger_digest_mismatch".into());
            }
        }
        out.flush().map_err(|e| e.to_string())?;
        out.get_ref().sync_all().map_err(|e| e.to_string())
    })();
    if let Err(error) = result {
        if !input.fault.killed() {
            archive.abort();
            let _ = io_scope::remove_file(input.temp);
        }
        return Err(error);
    }
    state.archive_index = archive.finish()?;
    if state.archive_index["records"] == 0 {
        let _ = io_scope::remove_file(input.archive_temp);
    }
    Ok(state)
}

/// `verifyRewrite`: the temp journal walks clean with the new ledger, the
/// same runs with the same event counts, and no id counter goes down.
pub(crate) fn verify_rewrite(
    root: &Path,
    temp: &Path,
    next_head: &Value,
    verifier: &RecordVerifier,
    ledger: &Ledger,
    expected: &Walked,
    decode: &dyn Fn(&str) -> CResult<Value>,
    staged: Option<&mut crate::store::StagedReplay>,
) -> CResult<Walked> {
    #[cfg(test)]
    if staged.is_some() {
        assert!(expected.source.as_ref().is_none_or(|s| s.audit_hashes.is_empty() && s.estimates.is_none()),
            "planning bytes retained during replay");
    }
    let audit=root.join("events.audit.jsonl");
    let cached=expected.source.as_ref().filter(|s|super::source_version::unchanged(&audit,s.audit_version))
        .and_then(|s|s.audit_text.as_deref());
    // The staged journal is always read back after sync. Its audit chain is
    // checked again against the signed head, including when its bytes are cached.
    let walked = walk::walk_with_audit(temp, &audit, next_head, verifier, Some(ledger), true, decode,false,cached,staged)
        .map_err(|reason| format!("codevalanche_agent_journal_compaction_unverified:{reason}"))?;
    if walked.count != expected.count {
        return Err("codevalanche_agent_journal_compaction_event_count_changed".into());
    }
    if walked.runs.len() != expected.runs.len() {
        return Err("codevalanche_agent_journal_compaction_run_set_changed".into());
    }
    for (run, summary) in &walked.runs {
        if expected.runs.get(run).map(|s| s.event_count) != Some(summary.event_count) {
            return Err(format!("codevalanche_agent_journal_compaction_run_changed:{run}"));
        }
    }
    let lowered = |ids: &HashMap<String, u64>| expected.ids.iter().find(|(prefix, highest)| ids.get(*prefix).copied().unwrap_or(0) < **highest).map(|(p, _)| p.clone());
    if let Some(prefix) = lowered(&walked.ids) {
        return Err(format!("codevalanche_agent_journal_compaction_id_counter_lowered:{prefix}"));
    }
    Ok(walked)
}

const STATE_FILE: &str = "events.compaction-state.json";

/// The pacing record: (checkedAtMs, eventsBytes, outcome).
pub(crate) fn read_state(root: &Path) -> Option<(f64, f64, String, String)> {
    let state: Value = serde_json::from_slice(&io_scope::read(root.join(STATE_FILE)).ok()?).ok()?;
    if state["format"] != "codevalanche.journal-compaction-state.v1" {
        return None;
    }
    let bytes = state["totalBeforeBytes"].as_f64().or_else(|| state["eventsBytes"].as_f64())?;
    Some((state["checkedAtMs"].as_f64()?, bytes, state["outcome"].as_str().unwrap_or("").to_owned(), state["reason"].as_str().unwrap_or("").to_owned()))
}

/// `recordState`: pacing only, never fails the pass.
pub(crate) fn record_state(root: &Path, now_ms: i64, result: CompactionResult) -> CompactionResult {
    let state = json!({
        "format": "codevalanche.journal-compaction-state.v1", "checkedAtMs": now_ms, "totalBeforeBytes": result.total_before_bytes,
        "eventsBytes": result.after_bytes.unwrap_or(result.before_bytes), "outcome": result.outcome, "reason": result.reason,
        "estimatedSavedBytes": result.estimated_saved_bytes, "minimumSavedBytes": result.minimum_saved_bytes,
    });
    let _ = write_durably(root, &root.join(STATE_FILE), format!("{}\n", persisted_json_line(&state)).as_bytes());
    result
}
