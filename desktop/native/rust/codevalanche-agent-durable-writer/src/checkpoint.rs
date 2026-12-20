//! Authenticated calculated-state cache. Prefix contents remain provisional
//! until the incumbent full verifier has walked the exact opening head.
use super::*;
use std::io::{Seek, SeekFrom};
const DOMAIN: &str = "codevalanche.calculated-state-snapshot.v1";

/// What a calculated-state snapshot is bound to, taken while the caller still
/// holds its index/admission fence: the exact durable head, the run cursors at
/// that head and the auxiliary digests. Sealing it later, after the caller has
/// released the fence and the journal has moved on, gives the envelope signing
/// at this head would have given; the newer events are the restore's tail.
///
/// Speed audit item 7 (2026-11-08): it lets the runtime compress and write a
/// 195 MB state without every agent waiting on its store for the whole time.
pub struct StateSnapshotTicket {
    proof: Value,
}

/// n10 H2: the payload hash [`Journal::seal_state_snapshot`] computes, for a
/// payload whose one large string field is streamed in pieces that need no
/// JSON escaping (base64): the other fields are given whole, the large one
/// piece by piece. Equal to `hash(stringify(payload, true))` of the whole.
pub struct PayloadHasher {
    hasher: sha2::Sha256,
    suffix: String,
}

impl PayloadHasher {
    /// `fields`: the payload without `field`; `field` is the streamed one.
    pub fn new(fields: &Value, field: &str) -> Result<Self> {
        use sha2::Digest;
        const MARK: &str = "\u{0}codevalanche-stream-mark\u{0}";
        let mut whole = fields.clone();
        let object = whole.as_object_mut().ok_or("journal_snapshot_payload_invalid")?;
        object.insert(field.into(), json!(MARK));
        let text = stringify(&whole, true);
        let mark = serde_json::to_string(MARK).map_err(|_| "journal_snapshot_payload_invalid")?;
        let (prefix, suffix) = text.split_once(&mark).ok_or("journal_snapshot_payload_invalid")?;
        if suffix.contains(&mark) { return Err("journal_snapshot_payload_invalid".into()) }
        let mut hasher = sha2::Sha256::new();
        hasher.update(prefix.as_bytes());
        hasher.update(b"\"");
        Ok(Self { hasher, suffix: format!("\"{suffix}") })
    }
    pub fn update(&mut self, piece: &[u8]) {
        use sha2::Digest;
        self.hasher.update(piece);
    }
    pub fn finish(mut self) -> String {
        use sha2::Digest;
        self.hasher.update(self.suffix.as_bytes());
        format!("{:x}", self.hasher.finalize())
    }
}

// Reuse the writer's exact canonical framing when the large field needs
// no escaping. Hash the original UTF-8 bytes directly. Unknown shapes,
// escapes and marker collisions always use the general canonical encoder.
fn snapshot_hash(payload: &Value) -> String {
    let fast = || {
        let data = payload.get("data")?.as_str()?;
        if data.len() < 4096 || data.as_bytes().iter().fold(0u8, |bad, &b| {
            bad | u8::from(b < b' ' || b == b'"' || b == b'\\')
        }) != 0 {
            return None;
        }
        let fields = Value::Object(payload.as_object()?.iter()
            .filter(|(k,_)| k.as_str() != "data")
            .map(|(k,v)| (k.clone(),v.clone())).collect());
        let mut hasher = PayloadHasher::new(&fields, "data").ok()?;
        hasher.update(data.as_bytes());
        Some(hasher.finish())
    };
    fast().unwrap_or_else(|| hash(stringify(payload, true)))
}

#[test]
fn streamed_authentication_keeps_the_canonical_digest_for_escapes_and_markers() {
    for data in ["AB+/", "\"", "\\", "\n", "π", "🙂", "\u{0}", ""] {
        for field in ["ordinary", "\u{0}codevalanche-stream-mark\u{0}"] {
            let payload = json!({"data":data.repeat(5000), "eventCount":4, "a":field, "v":3});
            assert_eq!(snapshot_hash(&payload), hash(stringify(&payload,true)));
        }
    }
}

impl Journal {
    /// The caller holds its index/admission fence so calculated state belongs
    /// to this exact durable head. This envelope is a cache, never a grant.
    pub fn sign_state_snapshot(&mut self, payload: Value) -> Result<Value> {
        let ticket = self.state_snapshot_ticket(&payload["eventCount"])?;
        self.seal_state_snapshot(ticket, payload)
    }
    /// The binding half of [`Journal::sign_state_snapshot`], under the same
    /// checks; `event_count` is the calculated state's own count.
    pub fn state_snapshot_ticket(&mut self, event_count: &Value) -> Result<StateSnapshotTicket> {
        self.snapshot_state_is_head(event_count, &self.head["eventCount"])?;
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.verify_secret()?;
        if self.head != disk::json(&self.root.join("events.head.json"))?
            || self.head != disk::json(&self.anchor)?
        {
            return Err("journal_snapshot_head_changed".into());
        }
        self.no_pending_recovery()?;
        Ok(StateSnapshotTicket {
            proof: json!({"domain":DOMAIN,"head":self.head,"runs":self.runs,
                "payloadHash":Value::Null,"auxiliary":self.snapshot_auxiliary()?}),
        })
    }
    /// The authenticating half: the payload must be the state the ticket was
    /// taken for, and the key must still be the journal's.
    pub fn seal_state_snapshot(
        &mut self,
        ticket: StateSnapshotTicket,
        payload: Value,
    ) -> Result<Value> {
        let payload_hash = hash(&stringify(&payload, true));
        let proof = self.seal_state_snapshot_hash(ticket, &payload["eventCount"], payload_hash)?;
        Ok(json!({"payload":payload,"proof":proof}))
    }
    /// n10 H2: [`Journal::seal_state_snapshot`] for a payload the caller
    /// writes as a stream: it gives the payload's count and its hash (see
    /// [`PayloadHasher`]) and gets the proof that envelope would carry, under
    /// the same checks. The caller writes `{"payload":…,"proof":…}`.
    pub fn seal_state_snapshot_hash(
        &mut self,
        ticket: StateSnapshotTicket,
        event_count: &Value,
        payload_hash: String,
    ) -> Result<Value> {
        let mut proof = ticket.proof;
        self.snapshot_state_is_head(event_count, &proof["head"]["eventCount"])?;
        self.verify_secret()?;
        // A compaction between the ticket and the seal rewrote what the head's
        // cursors point into: such an envelope would only ever be refused at
        // restore, so it is refused here and never replaces a good file.
        self.no_pending_recovery()?;
        if proof["auxiliary"] != self.snapshot_auxiliary()? {
            return Err("journal_snapshot_auxiliary_changed".into());
        }
        proof["payloadHash"] = json!(payload_hash);
        proof["mac"] = json!(mac(&self.secret, &proof));
        Ok(proof)
    }
    /// Only a fully verified journal signs, and only the state of its head.
    fn snapshot_state_is_head(&self, state_count: &Value, head_count: &Value) -> Result<()> {
        if self.provisional {
            return Err("journal_verification_pending".into());
        }
        if state_count != head_count {
            return Err("journal_snapshot_state_count_mismatch".into());
        }
        Ok(())
    }
    fn no_pending_recovery(&self) -> Result<()> {
        for file in ["events.transaction.json", "events.compaction.json"] {
            if self.root.join(file).try_exists().map_err(err)? {
                return Err("journal_snapshot_recovery_required".into());
            }
        }
        Ok(())
    }
    fn snapshot_auxiliary(&self) -> Result<Value> {
        let mut out = serde_json::Map::new();
        // The ledger can rewrite a prefix without changing the audit chain.
        // Its exact bytes therefore participate in the authenticated cursor.
        for name in [
            "manifest.json",
            "events.archive-ledger.json",
            "retired-runs.json",
        ] {
            let path = self.root.join(name);
            let digest = if path.try_exists().map_err(err)? {
                let bytes = disk::read(&path)?;
                if bytes.len() > 64 * 1024 * 1024 {
                    return Err("journal_snapshot_auxiliary_too_large".into());
                }
                // hash takes UTF-8 strings; use the existing byte SHA-256 for opaque auxiliary files.
                use sha2::{Digest, Sha256};
                json!(encoding::hex(&Sha256::digest(&bytes)))
            } else {
                Value::Null
            };
            out.insert(name.into(), digest);
        }
        Ok(Value::Object(out))
    }
    fn authenticate_state_snapshot<'a>(&self, envelope: &'a Value) -> Result<&'a Value> {
        let proof = &envelope["proof"];
        signed(proof, &self.secret)?;
        let payload = envelope
            .get("payload")
            .ok_or("journal_snapshot_payload_missing")?;
        if proof["domain"] != DOMAIN || proof["payloadHash"] != snapshot_hash(payload) {
            return Err("journal_snapshot_invalid".into());
        }
        Ok(payload)
    }

    /// Confirm that a snapshot still belongs to the fully verified head.
    /// The caller may retain the file, while keeping the state built by replay.
    pub fn verify_current_state_snapshot(&mut self, envelope: &Value) -> Result<()> {
        let proof = &envelope["proof"];
        if proof["head"] != self.head {
            return Err("journal_snapshot_head_changed".into());
        }
        let payload = self.authenticate_state_snapshot(envelope)?;
        let current = self.state_snapshot_ticket(&payload["eventCount"])?;
        if proof["runs"] != current.proof["runs"] || proof["auxiliary"] != current.proof["auxiliary"] {
            return Err("journal_snapshot_invalid".into());
        }
        Ok(())
    }

    pub(crate) fn restore_state_snapshot(
        &mut self,
        mut envelope: Value,
    ) -> Result<(Vec<Value>, Value)> {
        self.no_pending_recovery()?;
        let payload = self.authenticate_state_snapshot(&envelope)?;
        let proof = &envelope["proof"];
        if proof["auxiliary"] != self.snapshot_auxiliary()? {
            return Err("journal_snapshot_invalid".into());
        }
        let checkpoint = &proof["head"];
        if payload["eventCount"] != checkpoint["eventCount"] {
            return Err("journal_snapshot_state_count_mismatch".into());
        }
        let current = disk::json(&self.root.join("events.head.json"))?;
        signed(checkpoint, &self.secret)?;
        signed(&current, &self.secret)?;
        for h in [checkpoint, &current] {
            if h["v"] != 1
                || h["algorithm"] != "hmac-sha256"
                || h["logId"] != self.manifest["audit"]["logId"]
                || h["keyId"] != self.manifest["audit"]["keyId"]
            {
                return Err("journal_snapshot_identity_mismatch".into());
            }
        }
        if current != disk::json(&self.anchor)? {
            return Err("journal_anchor_mismatch".into());
        }
        let count = integer(&checkpoint["eventCount"])?;
        let total = integer(&current["eventCount"])?;
        if count > total {
            return Err("journal_snapshot_ahead".into());
        }
        let mut runs: HashMap<String, (u64, String)> =
            serde_json::from_value(proof["runs"].clone()).map_err(err)?;
        for (run, (seq, kind)) in &runs {
            if !valid_stream(run) || *seq == 0 || *seq > 9_007_199_254_740_991 || kind.is_empty() {
                return Err("journal_snapshot_runs_invalid".into());
            }
        }
        let open_reader = |name: &str, field: &str| -> Result<_> {
            let path = self.root.join(name);
            disk::plain(&path)?;
            let mut file = codevalanche_fs_journal::io_scope::File::open(path).map_err(err)?;
            let from = integer(&checkpoint[field])?;
            let end = integer(&current[field])?;
            if from > end || file.metadata().map_err(err)?.len() != end {
                return Err("journal_size_mismatch".into());
            }
            // Cursor must end at a complete persisted line, including an empty prefix.
            if from > 0 {
                file.seek(SeekFrom::Start(from - 1)).map_err(err)?;
                let mut byte = [0];
                file.read_exact(&mut byte).map_err(err)?;
                if byte[0] != b'\n' {
                    return Err("journal_snapshot_cursor_invalid".into());
                }
            }
            file.seek(SeekFrom::Start(from)).map_err(err)?;
            Ok(BufReader::new(file.take(end - from)))
        };
        let mut events = open_reader("events.jsonl", "eventsBytes")?;
        let mut audits = open_reader("events.audit.jsonl", "auditBytes")?;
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
        let mut line = count;
        let mut last = checkpoint["lastMac"].clone();
        let mut tail = Vec::new();
        loop {
            let (mut el, mut al) = (String::new(), String::new());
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
            let event: Value = if let Some(legacy) = &mut self.legacy {
                legacy.decode_event(&el)?
            } else {
                serde_json::from_str(&el).map_err(err)?
            };
            let audit: Value = serde_json::from_str(&al).map_err(err)?;
            signed(&audit, &self.secret)?;
            line += 1;
            let live = format!(
                "sha256:{}",
                hash(el.trim_end_matches('\n').trim_end_matches('\r'))
            );
            // Rewritten tails need the complete ledger fold, so fall back to full replay.
            if let Some(legacy) = &mut self.legacy {
                if legacy.rewritten(
                    line,
                    audit["eventHash"]
                        .as_str()
                        .ok_or("journal_chain_mismatch")?,
                    &live,
                )? {
                    return Err("journal_snapshot_rewritten_tail".into());
                }
            }
            if audit["line"] != line
                || audit["previousMac"] != last
                || audit["runId"] != event["runId"]
                || audit["seq"] != event["seq"]
                || audit["keyId"] != self.manifest["audit"]["keyId"]
                || audit["algorithm"] != "hmac-sha256"
                || audit["v"] != 1
                || audit["eventHash"] != live
            {
                return Err("journal_chain_mismatch".into());
            }
            let run = event["runId"]
                .as_str()
                .filter(|s| valid_stream(s))
                .ok_or("journal_event_invalid")?;
            let seq = integer(&event["seq"])?;
            let kind = event["kind"].as_str().ok_or("journal_event_invalid")?;
            if seq != runs.get(run).map(|r| r.0 + 1).unwrap_or(1) {
                return Err("journal_sequence_mismatch".into());
            }
            runs.insert(run.into(), (seq, kind.into()));
            last = audit["mac"].clone();
            tail.push(event);
        }
        if line != total || last != current["lastMac"] {
            return Err("journal_head_mismatch".into());
        }
        if current != disk::json(&self.root.join("events.head.json"))?
            || current != disk::json(&self.anchor)?
        {
            return Err("journal_snapshot_head_changed".into());
        }
        self.runs = runs;
        self.head = current;
        self.snapshot_auxiliary_at_open = Some(proof["auxiliary"].clone());
        Ok((tail, envelope["payload"].take()))
    }
    pub(crate) fn complete_background_verification(&mut self) -> Result<()> {
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        let opening = self.head.clone();
        self.verify_secret()?;
        self.no_pending_recovery()?;
        if self.snapshot_auxiliary_at_open.as_ref() != Some(&self.snapshot_auxiliary()?) {
            return Err("journal_snapshot_auxiliary_changed".into());
        }
        self.verify()?;
        self.verify_secret()?;
        if self.snapshot_auxiliary_at_open.as_ref() != Some(&self.snapshot_auxiliary()?) {
            return Err("journal_snapshot_auxiliary_changed".into());
        }
        if self.head != opening
            || disk::json(&self.root.join("events.head.json"))? != opening
            || disk::json(&self.anchor)? != opening
        {
            return Err("journal_snapshot_head_changed".into());
        }
        self.provisional = false;
        Ok(())
    }
}

const HISTORY_ROWS_DOMAIN: &str = "codevalanche.run-history-rows.v1";

/// The run-history rows kept between starts (28 Nov 2026).
///
/// Maintainer's installed app read all 485 MB of the journal at the first history request of every
/// start (10 to 26 s, up to +887 MB) to rebuild a few facts per run that it had already worked
/// out before closing. Those facts may now be kept in a file. This is the only place that says
/// whether such a file can be believed, and it is a cache, never a grant.
///
/// A kept row of a run is believed only while all of these hold:
///   - the file carries this journal's signature over its exact text;
///   - the head it was written at is a point of the chain this journal has verified
///     (the same head, or an audit line of this log that carries that head's signature);
///   - the manifest, the archive ledger and the retired runs are byte for byte what they were;
///   - the run has not moved since: same sequence, same last kind.
/// Anything else and the caller reads the run from the journal, as before.
impl Journal {
    /// Signs `payload` for the runs of `counts` that are still at that count.
    pub fn seal_history_rows(&mut self, counts: &HashMap<String, u64>, payload: &str) -> Result<Value> {
        if self.provisional {
            return Err("journal_verification_pending".into());
        }
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.history_rows_head_is_this_journals()?;
        if integer(&self.head["eventCount"])? == 0 {
            return Err("journal_history_rows_empty".into());
        }
        let mut runs = serde_json::Map::new();
        for (run, count) in counts {
            if let Some((seq, kind)) = self.runs.get(run) {
                if seq == count {
                    runs.insert(run.clone(), json!([seq, kind]));
                }
            }
        }
        let mut proof = json!({"domain":HISTORY_ROWS_DOMAIN,"head":self.head,"runs":runs,
            "payloadHash":hash(payload),"auxiliary":self.snapshot_auxiliary()?});
        proof["mac"] = json!(mac(&self.secret, &proof));
        Ok(proof)
    }

    /// The runs of a kept file whose rows are still true, with the count each was kept at.
    pub fn current_history_rows(&mut self, proof: &Value, payload: &str) -> Result<HashMap<String, u64>> {
        if self.provisional {
            return Err("journal_verification_pending".into());
        }
        signed(proof, &self.secret)?;
        if proof["domain"] != HISTORY_ROWS_DOMAIN || proof["payloadHash"] != hash(payload) {
            return Err("journal_history_rows_invalid".into());
        }
        let _append = Lock::take(self.root.join("events.append.lock"))?;
        self.history_rows_head_is_this_journals()?;
        if proof["auxiliary"] != self.snapshot_auxiliary()? {
            return Err("journal_history_rows_auxiliary_changed".into());
        }
        let sealed = &proof["head"];
        signed(sealed, &self.secret)?;
        if sealed["v"] != 1
            || sealed["algorithm"] != "hmac-sha256"
            || sealed["logId"] != self.manifest["audit"]["logId"]
            || sealed["keyId"] != self.manifest["audit"]["keyId"]
        {
            return Err("journal_history_rows_identity_mismatch".into());
        }
        if *sealed != self.head {
            self.history_rows_head_is_in_chain(sealed)?;
        }
        let kept: HashMap<String, (u64, String)> = serde_json::from_value(proof["runs"].clone()).map_err(err)?;
        Ok(kept
            .into_iter()
            .filter(|(run, cursor)| self.runs.get(run) == Some(cursor))
            .map(|(run, (seq, _))| (run, seq))
            .collect())
    }

    /// The checks a state snapshot's ticket makes: the key, the head on disk, the anchor, and
    /// no transaction or compaction left half done.
    fn history_rows_head_is_this_journals(&self) -> Result<()> {
        self.verify_secret()?;
        if self.head != disk::json(&self.root.join("events.head.json"))? || self.head != disk::json(&self.anchor)? {
            return Err("journal_history_rows_head_changed".into());
        }
        self.no_pending_recovery()
    }

    /// An earlier head belongs to this history when the audit line that ends at its cursor is
    /// this log's (signed with its key) and carries that head's count and signature. Every later
    /// line was chained to it by the verification this journal already passed.
    fn history_rows_head_is_in_chain(&self, sealed: &Value) -> Result<()> {
        let end = integer(&sealed["auditBytes"])?;
        if end == 0
            || end > integer(&self.head["auditBytes"])?
            || integer(&sealed["eventCount"])? > integer(&self.head["eventCount"])?
        {
            return Err("journal_history_rows_head_unknown".into());
        }
        let path = self.root.join("events.audit.jsonl");
        disk::plain(&path)?;
        let mut file = codevalanche_fs_journal::io_scope::File::open(path).map_err(err)?;
        if file.metadata().map_err(err)?.len() < end {
            return Err("journal_size_mismatch".into());
        }
        // One audit line is at most 8192 bytes with its newline; one byte more shows the
        // newline that ends the line before it.
        let from = end.saturating_sub(8193);
        file.seek(SeekFrom::Start(from)).map_err(err)?;
        let mut bytes = vec![0u8; (end - from) as usize];
        file.read_exact(&mut bytes).map_err(err)?;
        let Some((b'\n', body)) = bytes.split_last().map(|(last, body)| (*last, body)) else {
            return Err("journal_history_rows_head_unknown".into());
        };
        let line = match body.iter().rposition(|byte| *byte == b'\n') {
            Some(at) => &body[at + 1..],
            None if from == 0 => body,
            None => return Err("journal_history_rows_head_unknown".into()),
        };
        let audit: Value = serde_json::from_slice(line).map_err(err)?;
        signed(&audit, &self.secret)?;
        if audit["line"] != sealed["eventCount"] || audit["mac"] != sealed["lastMac"] {
            return Err("journal_history_rows_head_unknown".into());
        }
        Ok(())
    }
}
