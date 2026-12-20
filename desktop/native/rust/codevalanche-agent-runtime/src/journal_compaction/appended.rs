//! Proof that a journal head is an earlier head plus appended records, reading
//! only the appended bytes. A signed archive plan covers the runs eligible
//! when it was made; the person keeps chatting meanwhile. Every append moved
//! the head and aborted the plan, so for anyone using the app a review could
//! never finish (1.1.85.2 archive probe). The appended records are checked as
//! the full walk checks them (`walk.rs`): signed audit entries chained from the
//! earlier head's last MAC, each event's hash, line, run and sequence, and the
//! newer head's count and last MAC. Nothing before the earlier head is read.
use codevalanche_fs_journal::io_scope;
use super::{sha256_hex, CResult};
use codevalanche_agent_durable_writer::RecordVerifier;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
};

const MAX_LINE: u64 = 8 * 1024 * 1024 + 2;

/// What the appended records say about each run they touch.
#[derive(Default, Debug)]
pub(super) struct Tail {
    pub records: u64,
    /// run id -> (last timestamp, ended)
    pub runs: HashMap<String, (String, bool)>,
}

impl Tail {
    /// The first time an appended run reaches an archive line after `now`.
    pub(super) fn next_due(&self, retain_ms: i64, now: i64) -> Option<i64> {
        self.runs.values().filter(|(_, ended)| *ended)
            .filter_map(|(ts, _)| super::parse_iso(ts))
            .flat_map(|ts| [retain_ms, retain_ms.max(7 * super::DAY_MS)].map(|ms| ts.saturating_add(ms)))
            .filter(|due| *due > now).min()
    }
}

fn number(head: &Value, field: &str) -> CResult<u64> {
    head[field].as_u64().filter(|n| *n <= 9_007_199_254_740_991).ok_or_else(|| "journal_integer_invalid".to_owned())
}

/// `Ok(None)`: `current` is not `base` plus appends (another generation, a
/// rewrite, a shorter file). An error is an unreadable or invalid record.
pub(super) fn appended(
    root: &Path,
    base: &Value,
    current: &Value,
    verifier: &RecordVerifier,
    decode: &dyn Fn(&str) -> CResult<Value>,
) -> CResult<Option<Tail>> {
    let manifest = verifier.manifest();
    for head in [base, current] {
        if !verifier.entry_signed(head) || head["v"] != 1 || head["logId"] != manifest["audit"]["logId"]
            || head["keyId"] != manifest["audit"]["keyId"] || head["algorithm"] != "hmac-sha256" {
            return Ok(None);
        }
    }
    let (from_events, from_audit, from_count) = (number(base, "eventsBytes")?, number(base, "auditBytes")?, number(base, "eventCount")?);
    let (to_events, to_audit, to_count) = (number(current, "eventsBytes")?, number(current, "auditBytes")?, number(current, "eventCount")?);
    if to_count < from_count || to_events < from_events || to_audit < from_audit {
        return Ok(None);
    }
    if to_count == from_count {
        let same = to_events == from_events && to_audit == from_audit && current["lastMac"] == base["lastMac"];
        return Ok(same.then(Tail::default));
    }
    let open = |name: &str, from: u64, to: u64| -> CResult<Option<BufReader<std::io::Take<io_scope::File>>>> {
        let mut file = io_scope::File::open(root.join(name)).map_err(|e| e.to_string())?;
        if file.metadata().map_err(|e| e.to_string())?.len() < to {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(from)).map_err(|e| e.to_string())?;
        Ok(Some(BufReader::with_capacity(64 * 1024, file.take(to - from))))
    };
    let (Some(mut events), Some(mut audit)) = (open("events.jsonl", from_events, to_events)?, open("events.audit.jsonl", from_audit, to_audit)?) else {
        return Ok(None);
    };
    let mut tail = Tail::default();
    let mut last = base["lastMac"].clone();
    let (mut el, mut al) = (String::new(), String::new());
    loop {
        el.clear();
        al.clear();
        let en = (&mut events).take(MAX_LINE).read_line(&mut el).map_err(|e| e.to_string())?;
        let an = (&mut audit).take(8193).read_line(&mut al).map_err(|e| e.to_string())?;
        if en == 0 && an == 0 {
            break;
        }
        if en == 0 || an == 0 || !el.ends_with('\n') || !al.ends_with('\n') || al.len() > 8192 {
            return Ok(None);
        }
        let text = &el[..el.len() - 1];
        let Ok(entry) = serde_json::from_str::<Value>(&al) else { return Ok(None) };
        if !verifier.entry_signed(&entry) {
            return Ok(None);
        }
        tail.records += 1;
        let line = from_count + tail.records;
        let event = decode(text)?;
        if entry["line"] != line || entry["previousMac"] != last
            || entry["runId"] != event["runId"] || entry["seq"] != event["seq"]
            || entry["keyId"] != manifest["audit"]["keyId"] || entry["algorithm"] != "hmac-sha256" || entry["v"] != 1
            || entry["eventHash"].as_str() != Some(format!("sha256:{}", sha256_hex(text.as_bytes())).as_str()) {
            return Ok(None);
        }
        let Some(run) = event["runId"].as_str().filter(|s| !s.is_empty()) else { return Ok(None) };
        let ended = crate::kernel::EventKind::of(&event).is_some_and(crate::kernel::EventKind::ends_run);
        let ts = event["ts"].as_str().unwrap_or("").to_owned();
        let slot = tail.runs.entry(run.to_owned()).or_default();
        *slot = (ts, ended);
        last = entry["mac"].clone();
    }
    Ok((tail.records == to_count - from_count && current["lastMac"] == last).then_some(tail))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{JournalConfig, RuntimeStore};
    use serde_json::json;

    fn store() -> (tempfile::TempDir, std::sync::Arc<RuntimeStore>) {
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let store = RuntimeStore::open(JournalConfig {
            root_dir: dir.path().join("journal"), owner_id: "fixture".into(), external_key: None,
            created_at: "2026-01-01T00:00:00Z".into(),
        }).unwrap();
        (dir, store)
    }
    fn turn(store: &RuntimeStore, id: &str, at: &str) {
        store.append(id, "run.started", &json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}), at).unwrap();
        store.append(id, "run.finished", &json!({"summary":"finished"}), at).unwrap();
    }
    fn head(store: &RuntimeStore) -> Value {
        serde_json::from_slice(&std::fs::read(store.journal_root().join("events.head.json")).unwrap()).unwrap()
    }

    #[test]
    fn appended_records_are_proved_from_the_earlier_head_alone() {
        let (_dir, store) = store();
        turn(&store, "old", "2026-01-01T00:00:00Z");
        let base = head(&store);
        let verifier = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
        let decode = |line: &str| store.decode_journal_line(line);
        let same = appended(store.journal_root(), &base, &base, &verifier, &decode).unwrap().unwrap();
        assert_eq!(same.records, 0);
        turn(&store, "new", "2026-01-05T00:00:00Z");
        store.append("old2", "run.started", &json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}), "2026-01-05T01:00:00Z").unwrap();
        let current = head(&store);
        let tail = appended(store.journal_root(), &base, &current, &verifier, &decode).unwrap().unwrap();
        assert_eq!(tail.records, 3);
        assert_eq!(tail.runs["new"], ("2026-01-05T00:00:00Z".to_owned(), true));
        assert_eq!(tail.runs["old2"].1, false);
        assert!(!tail.runs.contains_key("old"));
        assert_eq!(tail.next_due(7 * super::super::DAY_MS, 0), super::super::parse_iso("2026-01-12T00:00:00Z"));
        // Not an extension: the earlier head is not a prefix of itself reversed.
        assert!(appended(store.journal_root(), &current, &base, &verifier, &decode).unwrap().is_none());
        // A forged head (unsigned) never proves anything.
        let mut forged = current.clone();
        forged["eventCount"] = json!(current["eventCount"].as_u64().unwrap() + 1);
        assert!(appended(store.journal_root(), &base, &forged, &verifier, &decode).unwrap().is_none());
    }

    #[test]
    fn a_changed_appended_byte_is_not_an_extension() {
        let (_dir, store) = store();
        turn(&store, "old", "2026-01-01T00:00:00Z");
        let base = head(&store);
        turn(&store, "new", "2026-01-05T00:00:00Z");
        let current = head(&store);
        let verifier = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
        let root = store.journal_root().to_owned();
        drop(store);
        let path = root.join("events.jsonl");
        let mut bytes = std::fs::read(&path).unwrap();
        let at = base["eventsBytes"].as_u64().unwrap() as usize;
        let position = at + bytes[at..].windows(3).position(|w| w == b"new").unwrap();
        bytes[position] = b'N';
        std::fs::write(&path, bytes).unwrap();
        let decode = |line: &str| serde_json::from_str::<Value>(line).map_err(|e| e.to_string());
        assert!(appended(&root, &base, &current, &verifier, &decode).unwrap().is_none());
    }
}
