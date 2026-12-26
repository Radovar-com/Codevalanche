use super::*;

/// The complete verification of a journal up to a signed head: every line
/// against its audit entry, the entries' chain, the head. It changes nothing.
pub(crate) struct ChainWalk<'a> {
    pub root: &'a Path,
    pub secret: &'a str,
    pub manifest: &'a Value,
    pub legacy: &'a mut Option<Box<dyn LegacyJournalReader>>,
    pub cancel: Option<&'a std::sync::atomic::AtomicBool>,
}
pub(crate) struct ChainWalked {
    pub runs: HashMap<String, (u64, String)>,
    pub lines: LineIndex,
}
impl ChainWalk<'_> {
    /// `prefix`: the files may hold more than `h`. `expected`: the digest the
    /// events up to `h` must have.
    pub fn run(
        self,
        h: &Value,
        prefix: bool,
        mut sink: Option<&mut dyn FnMut(Value) -> Result<()>>,
        expected: Option<[u8; 32]>,
    ) -> Result<ChainWalked> {
        use sha2::{Digest, Sha256};
        let mut digest = expected.map(|_| Sha256::new());
        if let Some(legacy) = self.legacy {
            legacy.begin(self.root, &verifier(self.root, self.secret, self.manifest))?;
        }
        signed(h, self.secret)?;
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
        let ef = codevalanche_fs_atomic::io_scope::File::open(&epath).map_err(err)?;
        let af = codevalanche_fs_atomic::io_scope::File::open(&apath).map_err(err)?;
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
        let mut count = 0;
        let mut last = Value::Null;
        let mut runs = HashMap::new();
        let mut offset = 0u64;
        let mut lines_of = HashMap::<String, Vec<(u64, u32)>>::new();
        let (mut el, mut al) = (String::new(), String::new());
        loop {
            if self.cancel.is_some_and(|cancel|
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
            let event: Value = if let Some(legacy) = &mut *self.legacy {
                legacy.decode_event(&el)?
            } else {
                serde_json::from_str(&el).map_err(err)?
            };
            let audit: Value = serde_json::from_str(&al).map_err(err)?;
            signed(&audit, self.secret)?;
            count += 1;
            let live_hash = format!(
                "sha256:{}",
                hash(el.trim_end_matches('\n').trim_end_matches('\r'))
            );
            let rewritten = if let Some(legacy) = &mut *self.legacy {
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
        if let Some(legacy) = &mut *self.legacy {
            legacy.finish(count)?;
        }
        if digest.map(|hash| <[u8; 32]>::from(hash.finalize())) != expected {
            return Err("journal_staged_replay_mismatch".into());
        }
        Ok(ChainWalked { runs, lines: LineIndex { lines: count, runs: lines_of } })
    }
}
