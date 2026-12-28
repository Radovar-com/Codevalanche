//! Incumbent signed compaction ledger, gzip history, retirement and swap recovery.
//! The active JSONL chain remains verified exclusively by FN3a.
use crate::{projection::*, AgentError, AgentResult};
use base64::Engine;
use codevalanche_agent_durable_writer::{LegacyJournalReader, RecordVerifier};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
const LEDGER: &str = "events.archive-ledger.json";
const LEDGER_DOMAIN: &str = "codevalanche-agent-durable-event-log-archive-ledger-v1";
const RETIRED_DOMAIN: &str = "codevalanche.retired-runs@1";
const SWAP: &str = "events.compaction.json";
const SWAP_DOMAIN: &str = "codevalanche-agent-durable-event-log-compaction-transaction-v1";
const MAX_LEDGER: u64 = 64 * 1024 * 1024;
const MAX_INFLATED: u64 = 256 * 1024 * 1024;

pub(crate) struct LegacyState {
    strings: crate::projection_legacy_strings::StringTable,
    root: PathBuf,
    authority: Option<RecordVerifier>,
    ledger: Option<Value>,
    bitmap: Vec<u8>,
    digest: String,
    folded: u64,
    // Only full verified recovery replays may publish a cached archive view.
    capturing: Option<crate::journal_compaction::walk::ArchiveFacts>,
    archive_facts: Option<crate::journal_compaction::walk::ArchiveFacts>,
}
#[derive(Clone)]
pub(crate) struct LegacyReader(pub(crate) Arc<Mutex<LegacyState>>);
impl LegacyReader {
    pub(crate) fn archive_facts(&self,stamp:&str)->Option<crate::journal_compaction::walk::ArchiveFacts> {
        let state=self.0.lock().ok()?;
        let f=state.archive_facts.as_ref().filter(|f|f.stamp==stamp)?;
        Some(crate::journal_compaction::walk::ArchiveFacts{
            stamp:f.stamp.clone(),digest:f.digest.clone(),walked:f.walked.archive_facts()})
    }

    pub(crate) fn remember_archive_facts(&self,facts:crate::journal_compaction::walk::ArchiveFacts) {
        if let Ok(mut state)=self.0.lock(){state.archive_facts=Some(facts);}
    }

    /// Takes the facts another reader's complete walk captured, if any.
    pub(crate) fn take_archive_facts_of(&self, other: &LegacyReader) {
        let facts = other.0.lock().ok().and_then(|mut state| state.archive_facts.take());
        if let Some(facts) = facts {
            self.remember_archive_facts(facts);
        }
    }

    pub(crate) fn release_archive_facts(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.archive_facts = None;
        }
    }

    pub(crate) fn attachment_authority(&self) -> AgentResult<RecordVerifier> {
        self.0
            .lock()
            .map_err(|_| failure("legacy_reader_poisoned"))?
            .authority
            .clone()
            .ok_or_else(|| failure("attachment_manifest_signed_journal_required"))
    }
    pub(crate) fn new() -> Self {
        Self(Arc::new(Mutex::new(LegacyState {
            strings: crate::projection_legacy_strings::StringTable::default(),
            root: PathBuf::new(),
            authority: None,
            ledger: None,
            bitmap: Vec::new(),
            digest: String::new(),
            folded: 0,
            capturing:None,
            archive_facts:None,
        })))
    }
    pub(crate) fn retired(&self) -> AgentResult<HashMap<String, u64>> {
        let state = self
            .0
            .lock()
            .map_err(|_| failure("legacy_reader_poisoned"))?;
        // Incumbent retirement is explicitly fail-open: rejected records hide no runs.
        Ok(state.retired().unwrap_or_default())
    }
    pub(crate) fn restore(&self, run_id: &str, live: &[Value]) -> AgentResult<(Vec<Value>, bool)> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| failure("legacy_reader_poisoned"))?;
        state.restore(run_id, live)
    }
    pub(crate) fn shadows(
        &self,
    ) -> AgentResult<Arc<crate::projection_legacy_strings::ShadowStrings>> {
        Ok(self
            .0
            .lock()
            .map_err(|_| failure("legacy_reader_poisoned"))?
            .strings
            .snapshot())
    }
    pub(crate) fn decode_raw(&self, raw: &str) -> AgentResult<Value> {
        #[cfg(test)]
        RAW_DECODES.with(|count| count.set(count.get() + 1));
        self.0
            .lock()
            .map_err(|_| failure("legacy_reader_poisoned"))?
            .strings
            .decode(raw)
    }
}
#[cfg(test)]
thread_local! {
    pub(crate) static RAW_DECODES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
impl LegacyJournalReader for LegacyReader {
    fn decode_event(&mut self, raw: &str) -> Result<Value, String> {
        let mut s=self.0.lock().map_err(|_|"legacy_reader_poisoned")?;
        let event=s.strings.decode(raw).map_err(|e|e.message)?;
        if let Some(facts)=s.capturing.as_ref() {
            let line=facts.walked.count;
            let rewritten=s.bitmap.get((line/8) as usize).is_some_and(|b|b & (1<<(line%8))!=0);
            s.capturing.as_mut().unwrap().walked.replay_fact(raw,&event,rewritten);
        }
        Ok(event)
    }
    fn recover(
        &mut self,
        root: &Path,
        anchor: &Path,
        authority: &RecordVerifier,
    ) -> Result<(), String> {
        recover(root, anchor, authority).map_err(|e| e.message)
    }
    fn begin(&mut self, root: &Path, authority: &RecordVerifier) -> Result<(), String> {
        let mut s = self.0.lock().map_err(|_| "legacy_reader_poisoned")?;
        s.root = root.to_owned();
        s.authority = Some(authority.clone());
        s.folded = 0;
        s.digest = hash(b"codevalanche-agent-durable-event-log-archive-ledger-digest-v1");
        s.bitmap.clear();
        s.ledger = read_ledger(root, authority).map_err(|e| e.message)?;
        s.capturing=None;
        if let Some(digest)=s.ledger.as_ref().and_then(|l|l["digest"].as_str()).map(str::to_owned) {
            if crate::journal_compaction::has_live_debit(root) {
                if let Some(stamp)=crate::journal_compaction::debit_stamp(root) {
                    s.capturing=Some(crate::journal_compaction::walk::ArchiveFacts{stamp,digest,walked:Default::default()});
                }
            }
        }
        if let Some(l) = &s.ledger {
            let expected = number(&l["lineCount"]).map_err(|e| e.message)?.div_ceil(8);
            let compressed = base64::engine::general_purpose::STANDARD
                .decode(text(&l["bitmap"]))
                .map_err(|_| "codevalanche_agent_event_log_archive_ledger_bitmap_size")?;
            let mut raw = Vec::new();
            flate2::read::DeflateDecoder::new(compressed.as_slice())
                .take(expected.max(1) + 1)
                .read_to_end(&mut raw)
                .map_err(|e| e.to_string())?;
            if raw.len() as u64 != expected {
                return Err("codevalanche_agent_event_log_archive_ledger_bitmap_size".into());
            }
            s.bitmap = raw;
        }
        Ok(())
    }
    fn adopt(&mut self, root: &Path, authority: &RecordVerifier) -> Result<(), String> {
        self.begin(root, authority)?;
        self.0.lock().map_err(|_| "legacy_reader_poisoned")?.capturing = None;
        Ok(())
    }
    fn rewritten(&mut self, line: u64, original: &str, live: &str) -> Result<bool, String> {
        let mut s = self.0.lock().map_err(|_| "legacy_reader_poisoned")?;
        let rewritten = s
            .ledger
            .as_ref()
            .is_some_and(|l| line <= l["lineCount"].as_u64().unwrap_or(0))
            && line > 0
            && s.bitmap
                .get(((line - 1) / 8) as usize)
                .is_some_and(|b| b & (1 << ((line - 1) % 8)) != 0);
        if rewritten {
            s.digest = hash(format!("{}\n{line}\n{original}\n{live}", s.digest));
            s.folded += 1;
        }
        Ok(rewritten)
    }
    fn finish(&mut self, lines: u64) -> Result<(), String> {
        let mut s = self.0.lock().map_err(|_| "legacy_reader_poisoned")?;
        if let Some(l) = &s.ledger {
            if lines < l["lineCount"].as_u64().unwrap_or(u64::MAX) {
                return Err(format!(
                    "codevalanche_agent_event_log_archive_ledger_coverage_mismatch:{}:{lines}",
                    l["lineCount"]
                ));
            }
            if s.folded != l["rewrittenCount"].as_u64().unwrap_or(u64::MAX) {
                return Err(format!(
                    "codevalanche_agent_event_log_archive_ledger_count_mismatch:{}:{}",
                    l["rewrittenCount"], s.folded
                ));
            }
            if s.digest != text(&l["digest"]) {
                return Err("codevalanche_agent_event_log_archive_ledger_digest_mismatch".into());
            }
        }
        if let Some(mut facts)=s.capturing.take() {
            if facts.walked.count==lines && crate::journal_compaction::debit_stamp(&s.root).as_ref()==Some(&facts.stamp) {
                facts.walked=facts.walked.archive_facts();
                s.archive_facts=Some(facts);
            }
        }
        Ok(())
    }
}
impl LegacyState {
    fn retired(&self) -> AgentResult<HashMap<String, u64>> {
        let mut out = HashMap::new();
        let Some(authority) = &self.authority else {
            return Ok(out);
        };
        let Some(parsed) = optional_json(&self.root, "retired-runs.json", MAX_LEDGER)? else {
            return Ok(out);
        };
        if parsed["schema"] != RETIRED_DOMAIN
            || parsed["logId"] != authority.manifest()["audit"]["logId"]
            || !parsed["entries"].is_array()
        {
            return Ok(out);
        }
        let mut entries = Vec::new();
        for e in array(&parsed["entries"]) {
            if !e.is_object()
                || !e["runId"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 200)
                || number(&e["lastSeq"]).is_err()
                || e["lastSeq"] == 0
                || !e["lastTs"].is_string()
                || !e["retiredAt"].is_string()
                || e["reason"] != "unreadable_abandoned"
            {
                return Ok(out);
            }
            entries.push(json!({"runId":e["runId"],"lastSeq":e["lastSeq"],"lastTs":e["lastTs"],"retiredAt":e["retiredAt"],"reason":"unreadable_abandoned"}));
        }
        let payload = json!({"schema":RETIRED_DOMAIN,"logId":parsed["logId"],"entries":entries});
        if !authority.verify(RETIRED_DOMAIN, &payload, text(&parsed["mac"])) {
            return Ok(out);
        }
        for e in entries {
            out.insert(text(&e["runId"]).into(), e["lastSeq"].as_u64().unwrap());
        }
        Ok(out)
    }
    fn restore(&mut self, run_id: &str, live: &[Value]) -> AgentResult<(Vec<Value>, bool)> {
        let Some(authority) = self.authority.clone() else {
            return Ok((live.to_vec(), false));
        };
        // Re-authenticate mutable auxiliary files at the read boundary.
        let Some(ledger) = read_ledger(&self.root, &authority)? else {
            return Ok((live.to_vec(), false));
        };
        let mut originals = HashMap::new();
        let mut expired = HashSet::new();
        for pass in array(&ledger["passes"]) {
            let id = text(&pass["id"]);
            if !valid_id(id) {
                return Err(failure("codevalanche_agent_journal_archive_path_mismatch"));
            }
            let relative = format!("archive/{id}.jsonl.gz");
            if pass["archive"] != relative {
                return Err(failure("codevalanche_agent_journal_archive_path_mismatch"));
            }
            let index_bytes = read_bytes(&self.root, &format!("archive/{id}.index.json"), MAX_LEDGER)?;
            if let Some(markers) = pass.get("expiredDetails") {
                if pass["indexSha256"] != hash(&index_bytes) {
                    return Err(failure("codevalanche_agent_journal_archive_index_mismatch"));
                }
                let by_run = markers.as_object().ok_or_else(expiry_invalid)?;
                if let Some(sequences) = by_run.get(run_id) {
                    for seq in sequences.as_array().ok_or_else(expiry_invalid)? {
                        let seq = number(seq).map_err(|_| expiry_invalid())?;
                        if seq == 0 || !expired.insert(seq) {
                            return Err(expiry_invalid());
                        }
                    }
                }
            }
            let index: Value = serde_json::from_slice(&index_bytes)
                .map_err(|_| failure("legacy_record_invalid_json"))?;
            if index["format"] != "codevalanche.journal-archive-index.v1"
                || index["passId"] != id
                || index["sha256"] != pass["archiveSha256"]
                || index["archive"] != pass["archive"]
                || index["records"] != pass["records"]
                || index["bytes"] != pass["archiveBytes"]
                || !members_whole(&index)
            {
                return Err(failure("codevalanche_agent_journal_archive_index_mismatch"));
            }
            let archive_path = checked(&self.root, &relative, false)?;
            let mut file = codevalanche_fs_journal::io_scope::File::open(archive_path)?;
            // The signed ledger names the compressed bytes, including masked records.
            let mut digest = Sha256::new();
            let mut block = [0u8; 65536];
            let mut bytes = 0u64;
            loop {
                // Retain every short read until the buffer fills. Larger
                // archives can reuse the block without retaining their bytes.
                let target = if bytes < block.len() as u64 {
                    &mut block[bytes as usize..]
                } else {
                    &mut block[..]
                };
                let n = file.read(target)?;
                if n == 0 {
                    break;
                }
                digest.update(&target[..n]);
                bytes += n as u64;
            }
            if format!("{:x}", digest.finalize()) != text(&pass["archiveSha256"])
                || bytes != number(&pass["archiveBytes"])?
            {
                return Err(failure("codevalanche_agent_journal_archive_index_mismatch"));
            }
            for member in array(&index["members"]) {
                if !array(&member["runIds"]).iter().any(|id| id == run_id) {
                    continue;
                }
                let offset = number(&member["offset"])?;
                let size = number(&member["bytes"])?;
                if offset.checked_add(size).is_none_or(|end| end > bytes) {
                    return Err(failure("codevalanche_agent_journal_archive_truncated"));
                }
                let compressed = if bytes < block.len() as u64 {
                    Cow::Borrowed(&block[offset as usize..(offset + size) as usize])
                } else {
                    file.seek(SeekFrom::Start(offset))?;
                    let mut compressed = Vec::new();
                    (&mut file).take(size).read_to_end(&mut compressed)?;
                    Cow::Owned(compressed)
                };
                let mut inflated = Vec::new();
                flate2::read::MultiGzDecoder::new(compressed.as_ref())
                    .take(MAX_INFLATED + 1)
                    .read_to_end(&mut inflated)?;
                if inflated.len() as u64 > MAX_INFLATED {
                    return Err(failure("codevalanche_agent_journal_archive_inflate_limit"));
                }
                let text = String::from_utf8(inflated)
                    .map_err(|_| failure("codevalanche_agent_journal_archive_record_invalid"))?;
                for record in text.split('\n').filter(|s| !s.is_empty()) {
                    let marker = record.find(",\"event\":").ok_or_else(|| {
                        failure("codevalanche_agent_journal_archive_record_invalid")
                    })?;
                    if !record.ends_with('}') {
                        return Err(failure("codevalanche_agent_journal_archive_record_invalid"));
                    }
                    let header: Value = serde_json::from_str(&format!("{}}}", &record[..marker]))
                        .map_err(|_| {
                        failure("codevalanche_agent_journal_archive_record_invalid")
                    })?;
                    if !header["r"].is_string()
                        || number(&header["n"]).is_err()
                        || number(&header["s"]).is_err()
                        || !header["h"].is_string()
                    {
                        return Err(failure("codevalanche_agent_journal_archive_record_invalid"));
                    }
                    if header["r"] != run_id {
                        continue;
                    }
                    let line = &record[marker + ",\"event\":".len()..record.len() - 1];
                    if header["m"] != 1 && format!("sha256:{}", hash(line)) != header["h"] {
                        return Err(failure(&format!(
                            "codevalanche_agent_journal_archive_record_hash_mismatch:{}",
                            header["n"]
                        )));
                    }
                    let event: Value = self.strings.decode(line).map_err(|_| {
                        failure("codevalanche_agent_journal_archive_record_invalid")
                    })?;
                    if event["runId"] != header["r"] || event["seq"] != header["s"] {
                        return Err(failure("codevalanche_agent_journal_archive_record_invalid"));
                    }
                    originals.insert(number(&header["s"])?, event);
                }
            }
        }
        let details_expired = !expired.is_empty();
        // A deleted chat's run (journal_compaction::forget): every archived
        // line of it left on purpose, whatever its kind.
        let forgotten = details_expired
            && crate::journal_compaction::forget::read(&self.root, &authority).runs.contains(run_id);
        let mut restored = Vec::with_capacity(live.len());
        for event in live {
            let seq = event["seq"].as_u64().unwrap_or(0);
            if expired.remove(&seq) {
                let technical = match event["kind"].as_str() {
                    Some("tool.stdout" | "tool.stderr") => true,
                    Some("evidence.added") => event["payload"]["kind"] == "stream_json",
                    _ => false,
                };
                if !forgotten && (!technical || originals.contains_key(&seq)) {
                    return Err(expiry_invalid());
                }
            }
            restored.push(
                originals.get(&seq)
                    .filter(|original| original["kind"] == event["kind"])
                    .cloned()
                    .unwrap_or_else(|| event.clone()),
            );
        }
        if !expired.is_empty() {
            return Err(expiry_invalid());
        }
        Ok((restored, details_expired))
    }
}
/// Every part of the archive follows the one before it and names its runs, and
/// together they are all of it. A part with no usable names would hide its lines.
fn members_whole(index: &Value) -> bool {
    let Some(members) = index["members"].as_array() else { return false };
    let (mut bytes, mut records, mut last_line) = (0u64, 0u64, 0u64);
    for member in members {
        let field = |name: &str| number(&member[name]).ok().filter(|n| *n > 0);
        let (Some(size), Some(count), Some(first), Some(last), Some(runs)) =
            (field("bytes"), field("records"), field("firstLine"), field("lastLine"), member["runIds"].as_array())
        else {
            return false;
        };
        let names: HashSet<&str> = runs.iter().filter_map(Value::as_str).filter(|run| !run.is_empty()).collect();
        if member["offset"] != bytes
            || first <= last_line
            || last < first
            || count > last - first + 1
            || runs.is_empty()
            || names.len() != runs.len()
            || runs.len() as u64 > count
        {
            return false;
        }
        bytes = bytes.saturating_add(size);
        records = records.saturating_add(count);
        last_line = last;
    }
    index["bytes"] == bytes && index["records"] == records
}
fn expiry_invalid() -> AgentError {
    failure("codevalanche_agent_journal_archive_expiry_invalid")
}
fn read_ledger(root: &Path, authority: &RecordVerifier) -> AgentResult<Option<Value>> {
    let Some(l) = optional_json(root, LEDGER, MAX_LEDGER)? else {
        return Ok(None);
    };
    let keys = [
        "v",
        "logId",
        "keyId",
        "lineCount",
        "rewrittenCount",
        "bitmap",
        "digest",
        "passes",
        "mac",
    ];
    if !l
        .as_object()
        .is_some_and(|m| m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)))
    {
        return Err(failure(
            "codevalanche_agent_event_log_archive_ledger_invalid_shape",
        ));
    }
    if l["v"] != 1
        || l["logId"] != authority.manifest()["audit"]["logId"]
        || l["keyId"] != authority.manifest()["audit"]["keyId"]
    {
        return Err(failure(
            "codevalanche_agent_event_log_archive_ledger_identity_mismatch",
        ));
    }
    if number(&l["lineCount"]).is_err()
        || number(&l["rewrittenCount"]).is_err()
        || l["rewrittenCount"].as_u64() > l["lineCount"].as_u64()
        || !l["bitmap"].is_string()
        || !hex64(text(&l["digest"]))
        || !hex64(text(&l["mac"]))
        || !l["passes"].is_array()
    {
        return Err(failure(
            "codevalanche_agent_event_log_archive_ledger_invalid_shape",
        ));
    }
    let mut unsigned = l.clone();
    unsigned.as_object_mut().unwrap().shift_remove("mac");
    if !authority.verify(LEDGER_DOMAIN, &unsigned, text(&l["mac"])) {
        return Err(failure(
            "codevalanche_agent_event_log_archive_ledger_mac_mismatch",
        ));
    }
    Ok(Some(l))
}
/// L3b: the same recovery, for a native compaction whose swap failed midway.
pub(crate) fn recover_swap(root: &Path, anchor: &Path, authority: &RecordVerifier) -> AgentResult<()> {
    recover(root, anchor, authority)
}
fn recover(root: &Path, anchor: &Path, authority: &RecordVerifier) -> AgentResult<()> {
    if !checked(root, SWAP, false)?.try_exists()? {
        return Ok(());
    }
    let mut tx = read_json(root, SWAP, MAX_LEDGER).unwrap_or(Value::Null);
    let mac = tx.as_object_mut().and_then(|m| m.shift_remove("mac"));
    let valid = tx["v"] == 1
        && regex::Regex::new(r"^events\.jsonl\.(?:compacting|restoring)-[A-Za-z0-9-]+$")
            .unwrap()
            .is_match(text(&tx["tempEvents"]))
        && mac
            .as_ref()
            .is_some_and(|m| hex64(text(m)) && authority.verify(SWAP_DOMAIN, &tx, text(m)));
    if !valid {
        let path = checked(root, SWAP, false)?;
        let quarantine = checked(
            root,
            &format!(
                "{SWAP}.unverified-{}",
                chrono::Utc::now().timestamp_millis()
            ),
            true,
        )?;
        codevalanche_fs_journal::io_scope::rename(path, quarantine)?;
        // An unauthenticated transaction cannot establish ownership or
        // coverage of ANY compacting file, even one it names. Leave those
        // files untouched. Restore temps still follow backup retirement.
        remove_restore_temps(root)?;
        return Ok(());
    }
    let temporary = checked(root, text(&tx["tempEvents"]), false)?;
    if temporary.exists() {
        fs::remove_file(temporary)?;
        fs::remove_file(checked(root, SWAP, false)?)?;
        return Ok(());
    }
    let active = read_bytes(root, "events.jsonl", u64::MAX)?;
    let matches = active.len() as u64 == number(&tx["eventsBytes"])?
        && hash(&active) == text(&tx["eventsSha256"]);
    let (head, ledger, whole) = if matches {
        (
            text(&tx["nextHead"]).to_owned(),
            tx["nextLedger"].as_str().map(str::to_owned),
            true,
        )
    } else {
        let backup = text(&tx["backupDir"]);
        if backup.is_empty() {
            return Err(failure(
                "codevalanche_agent_event_log_swap_recovery_unverified",
            ));
        }
        let label = read_json(root, &format!("{backup}/backup.json"), MAX_LEDGER)?;
        if label["format"] != "codevalanche.journal-compaction-backup.v1"
            || label["logId"] != authority.manifest()["audit"]["logId"]
        {
            return Err(failure("codevalanche_agent_journal_restore_log_mismatch"));
        }
        let old = read_bytes(root, &format!("{backup}/events.jsonl"), u64::MAX)?;
        if hash(&old) != text(&label["eventsSha256"]) {
            return Err(failure("codevalanche_agent_journal_restore_backup_corrupt"));
        }
        let head = String::from_utf8(read_bytes(
            root,
            &format!("{backup}/events.head.json"),
            MAX_LEDGER,
        )?)
        .map_err(|_| failure("codevalanche_agent_journal_restore_backup_corrupt"))?;
        let prev: Value = serde_json::from_str(text(&tx["previousHead"]))
            .map_err(|_| failure("codevalanche_agent_journal_restore_backup_corrupt"))?;
        let candidate: Value = serde_json::from_str(&head)
            .map_err(|_| failure("codevalanche_agent_journal_restore_backup_corrupt"))?;
        if prev != candidate {
            return Err(failure("codevalanche_agent_journal_restore_backup_corrupt"));
        }
        write(root, "events.jsonl", &old)?;
        let whole = read_bytes(root, "events.jsonl", u64::MAX)? == old;
        let ledger = if label["hadLedger"] == true {
            Some(
                String::from_utf8(read_bytes(root, &format!("{backup}/{LEDGER}"), MAX_LEDGER)?)
                    .map_err(|_| failure("codevalanche_agent_journal_restore_backup_corrupt"))?,
            )
        } else {
            None
        };
        (head, ledger, whole)
    };
    if let Some(ledger) = ledger {
        write(root, LEDGER, ledger.as_bytes())?;
    } else {
        let p = checked(root, LEDGER, false)?;
        if p.exists() {
            fs::remove_file(p)?;
        }
    }
    write(root, "events.head.json", head.as_bytes())?;
    // Anchor path is derived by the canonical writer while its locks are held.
    codevalanche_projects::fs::write_atomic(anchor, head.as_bytes())?;
    // Finished or put back, the journal no longer needs the copy, which is not
    // masked: labelled so, it goes at the next start.
    if whole && tx["kind"] == "compaction" && !text(&tx["backupDir"]).is_empty() {
        let relative = format!("{}/backup.json", text(&tx["backupDir"]));
        if let Ok(mut label) = read_json(root, &relative, MAX_LEDGER) {
            label["state"] = json!("committed");
            label["updatedAt"] =
                json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            let raw = format!(
                "{}\n",
                codevalanche_projects::fs::json_stringify(&label, true)
            );
            let _ = write(root, &relative, raw.as_bytes());
        }
    }
    fs::remove_file(checked(root, SWAP, false)?)?;
    Ok(())
}
fn remove_restore_temps(root: &Path) -> AgentResult<()> {
    let pattern =
        regex::Regex::new(r"^events\.jsonl\.restoring-[A-Za-z0-9-]+$").unwrap();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|s| pattern.is_match(s))
        {
            let name = entry.file_name();
            let path = checked(
                root,
                name.to_str()
                    .ok_or_else(|| failure("legacy_path_invalid"))?,
                false,
            )?;
            if !fs::metadata(&path)?.is_file() {
                return Err(failure("legacy_temp_file_invalid"));
            }
            fs::remove_file(path)?;
        }
    }
    Ok(())
}
fn checked(root: &Path, relative: &str, write: bool) -> AgentResult<PathBuf> {
    Ok(codevalanche_projects::fs::checked_path(
        root, relative, write,
    )?)
}
fn read_bytes(root: &Path, relative: &str, max: u64) -> AgentResult<Vec<u8>> {
    let path = checked(root, relative, false)?;
    let metadata = fs::metadata(&path)?;
    if !metadata.is_file() || metadata.len() > max {
        return Err(failure("legacy_file_size_invalid"));
    }
    Ok(codevalanche_fs_journal::io_scope::read(path)?)
}
fn read_json(root: &Path, relative: &str, max: u64) -> AgentResult<Value> {
    serde_json::from_slice(&read_bytes(root, relative, max)?)
        .map_err(|_| failure("legacy_record_invalid_json"))
}
fn optional_json(root: &Path, relative: &str, max: u64) -> AgentResult<Option<Value>> {
    if !checked(root, relative, false)?.try_exists()? {
        return Ok(None);
    }
    read_json(root, relative, max).map(Some)
}
fn write(root: &Path, relative: &str, bytes: &[u8]) -> AgentResult<()> {
    let path = checked(root, relative, true)?;
    Ok(codevalanche_projects::fs::write_atomic(&path, bytes)?)
}
fn number(v: &Value) -> AgentResult<u64> {
    v.as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(|| failure("legacy_integer_invalid"))
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
fn hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn failure(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
