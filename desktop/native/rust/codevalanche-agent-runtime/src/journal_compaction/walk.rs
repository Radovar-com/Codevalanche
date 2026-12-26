//! A streaming verified walk of a journal file against its audit chain and a
//! head (`verifyCodevalancheAgentDurableEventLogAuditStreaming`), accepting the
//! lines a ledger names as rewritten. It builds what the plan needs: each run's
//! summary, its line numbers, and the id counters.
use codevalanche_fs_journal::io_scope;
use super::{ledger::Ledger, sha256_hex, CResult};
use codevalanche_agent_durable_writer::RecordVerifier;
use serde_json::Value;
use sha2::{Digest,Sha256};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read},
    path::Path,
};

#[cfg(test)]
thread_local! {
    pub(super) static WALK_BYTES: std::cell::Cell<(u64, u64)> = const { std::cell::Cell::new((0, 0)) };
}
const MAX_STORED_EVENT: usize = 8 * 1024 * 1024;

#[derive(Default, Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct RunSummary {
    pub event_count: u64,
    pub last_ts: String,
    pub terminal: bool,
    pub last_is_terminal: bool,
    pub pending_approvals: Vec<String>,
    pub pending_questions: Vec<String>,
    pub lines: Vec<u64>,
}

/// Facts from the original authenticated stream. A bounded RAM copy can feed
/// later planning and encoding. Neither raw events nor audit hashes are stored
/// in an archive progress checkpoint.
#[derive(Default)]
pub(crate) struct VerifiedSource {
    pub text: Option<String>,
    pub events_version:Option<super::source_version::Version>,
    pub audit_version:Option<super::source_version::Version>,
    pub audit_text:Option<Vec<u8>>,
    pub audit_hashes: Vec<u8>,
    pub events_digest: String,
    /// `events_digest` before its end, to go on from.
    pub events_hash: Sha256,
    pub audit_digest: String,
    pub estimates: Option<HashMap<String, super::plan::Estimate>>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct Walked {
    /// Runs in the order they first appear.
    pub order: Vec<String>,
    pub runs: HashMap<String, RunSummary>,
    pub ids: HashMap<String, u64>,
    pub(super) expiry: super::expiry_policy::LiveEvidence,
    pub count: u64,
    #[serde(skip)]
    pub source:Option<VerifiedSource>,
}

/// Eligibility, exact stub hashes and line-to-run identities from an already
/// authenticated replay. No raw event or audit payload is retained.
pub(crate) struct ArchiveFacts {
    pub stamp:String,
    pub digest:String,
    pub walked:Walked,
}
impl Walked {
    pub(crate) fn replay_fact(&mut self,text:&str,event:&Value,rewritten:bool) {
        self.count+=1;
        let Some(run)=event["runId"].as_str() else {return};
        let text=text.trim_end_matches(['\r','\n']);
        let hash=rewritten.then(||sha256_hex(text.as_bytes()));
        self.expiry.observe(self.count,text,event,hash.as_deref());
        let number=self.count;
        summarize(self,run,event,number);
    }
    pub(crate) fn archive_facts(&self)->Self {
        let order:Vec<_>=self.order.iter().filter(|id|
            self.runs[*id].lines.iter().any(|line|self.expiry.has_stub(*line))).cloned().collect();
        let runs=order.iter().map(|id|(id.clone(),self.runs[id].clone())).collect();
        Self{order,runs,expiry:self.expiry.clone(),count:self.count,..Default::default()}
    }
}

/// `prefix`: the files may hold more than `head` (appends after it).
pub(crate) fn walk(
    events: &Path,
    audit: &Path,
    head: &Value,
    verifier: &RecordVerifier,
    ledger: Option<&Ledger>,
    prefix: bool,
    decode: &dyn Fn(&str) -> CResult<Value>,
    capture_source:bool,
) -> CResult<Walked> {
    walk_with_audit(events,audit,head,verifier,ledger,prefix,decode,capture_source,None,None)
}

pub(super) fn walk_with_audit(
    events:&Path,audit:&Path,head:&Value,verifier:&RecordVerifier,ledger:Option<&Ledger>,prefix:bool,
    decode:&dyn Fn(&str)->CResult<Value>,capture_source:bool,cached_audit:Option<&[u8]>,
    mut staged: Option<&mut crate::store::StagedReplay>,
) -> CResult<Walked> {
    let manifest = verifier.manifest();
    if !verifier.entry_signed(head)
        || head["v"] != 1
        || head["logId"] != manifest["audit"]["logId"]
        || head["keyId"] != manifest["audit"]["keyId"]
        || head["algorithm"] != "hmac-sha256"
    {
        return Err("journal_head_invalid".into());
    }
    let integer = |v: &Value| v.as_u64().filter(|n| *n <= 9_007_199_254_740_991).ok_or("journal_integer_invalid".to_owned());
    let (events_bytes, audit_bytes, expected) =
        (integer(&head["eventsBytes"])?, integer(&head["auditBytes"])?, integer(&head["eventCount"])?);
    let events_version=capture_source.then(||super::source_version::read(events)).flatten();
    let audit_version=capture_source.then(||super::source_version::read(audit)).flatten();
    let ef = io_scope::File::open(events).map_err(|e| e.to_string())?;
    let af = io_scope::File::open(audit).map_err(|e| e.to_string())?;
    for (actual, wanted) in [(ef.metadata().map_err(|e| e.to_string())?.len(), events_bytes), (af.metadata().map_err(|e| e.to_string())?.len(), audit_bytes)] {
        if actual < wanted || !prefix && actual != wanted {
            return Err("journal_size_mismatch".into());
        }
    }
    let mut event_lines = BufReader::with_capacity(1 << 20, ef.take(events_bytes));
    let audit_reader:Box<dyn Read + '_>=match cached_audit {
        Some(raw) if raw.len() as u64==audit_bytes=>Box::new(raw),
        _=>Box::new(af.take(audit_bytes)),
    };
    let audit_block = audit_bytes.clamp(8192, 128 * 1024) as usize;
    let mut audit_lines = BufReader::with_capacity(audit_block, audit_reader);
    let mut out = Walked::default();
    let mut hashes=(Sha256::new(),Sha256::new());
    if capture_source {
        out.source=Some(VerifiedSource {
            events_version,audit_version,
            estimates: (events_bytes > 4 * 1024 * 1024).then(HashMap::new),
            audit_text:(audit_version.is_some() && audit_bytes<=4*1024*1024).then(||Vec::with_capacity(audit_bytes as usize)),
            text:(events_bytes<=4*1024*1024).then(||String::with_capacity(events_bytes as usize)),
            ..Default::default()
        });
    }
    let mut planning = super::line::LineContext::default();
    let mut last = Value::Null;
    let mut digest = super::ledger::digest_seed();
    let mut folded = 0u64;
    let (mut el, mut al) = (String::new(), String::new());
    loop {
        el.clear();
        al.clear();
        let en = (&mut event_lines).take((MAX_STORED_EVENT + 2) as u64).read_line(&mut el).map_err(|e| e.to_string())?;
        let an = (&mut audit_lines).take(8193).read_line(&mut al).map_err(|e| e.to_string())?;
        #[cfg(test)]
        WALK_BYTES.with(|b| { let (e, a) = b.get(); b.set((e + en as u64, a + if cached_audit.is_some() {0} else {an as u64})); });
        if en == 0 && an == 0 {
            break;
        }
        if en == 0 || an == 0 || !el.ends_with('\n') || !al.ends_with('\n') || el.len() > MAX_STORED_EVENT + 1 || al.len() > 8192 {
            return Err("journal_line_invalid".into());
        }
        let text = &el[..el.len() - 1];
        let entry: Value = serde_json::from_str(&al).map_err(|_| "journal_line_invalid".to_owned())?;
        if !verifier.entry_signed(&entry) {
            return Err("journal_signature_invalid".into());
        }
        out.count += 1;
        let number = out.count;
        let event = decode(text)?;
        let original_hash = entry["eventHash"].as_str().ok_or("journal_chain_mismatch")?;
        let live_hash = format!("sha256:{}", sha256_hex(text.as_bytes()));
        let rewritten = ledger.is_some_and(|l| l.is_rewritten(number));
        if rewritten {
            digest = super::ledger::fold(&digest, number, original_hash, &live_hash);
            folded += 1;
        }
        if entry["line"] != number
            || entry["previousMac"] != last
            || entry["runId"] != event["runId"]
            || entry["seq"] != event["seq"]
            || entry["keyId"] != manifest["audit"]["keyId"]
            || entry["algorithm"] != "hmac-sha256"
            || entry["v"] != 1
            || !rewritten && original_hash != live_hash
        {
            return Err(format!("journal_chain_mismatch:{number}"));
        }
        let run = event["runId"].as_str().filter(|s| !s.is_empty()).ok_or("journal_event_invalid")?.to_owned();
        if let Some(source)=&mut out.source {
            hashes.0.update(el.as_bytes());
            hashes.1.update(al.as_bytes());
            if let Some(cache)=&mut source.audit_text {cache.extend_from_slice(al.as_bytes());}
            let hex=original_hash.strip_prefix("sha256:").filter(|v|v.len()==64&&v.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)))
                .ok_or_else(||format!("codevalanche_agent_journal_compaction_audit_unreadable:{number}"))?;
            source.audit_hashes.extend_from_slice(hex.as_bytes());
            if let Some(cache)=&mut source.text {cache.push_str(&el);}
            else if !rewritten {
                // Replan in eligible order if another run interacts with
                // outstanding file tool calls. Plain output can interleave.
                if let Some(estimates) = &mut source.estimates {
                    if estimates.entry(run.clone()).or_default().observe(text, verifier, &mut planning).is_err()
                        || !planning.independent_estimate(&run) {
                        source.estimates = None;
                    }
                }
            }
        }
        if ledger.is_some() && prefix {
            out.expiry.observe(number, text, &event, rewritten.then(|| &live_hash["sha256:".len()..]));
        }
        summarize(&mut out, &run, &event, number);
        if let Some(replacement) = staged.as_mut() {
            replacement.push(el.as_bytes(), event).map_err(|e| e.message)?;
        }
        last = entry["mac"].clone();
    }
    if expected != out.count || head["lastMac"] != last {
        return Err("journal_head_mismatch".into());
    }
    if let Some(l) = ledger {
        if out.count < l.line_count {
            return Err(format!("codevalanche_agent_event_log_archive_ledger_coverage_mismatch:{}:{}", l.line_count, out.count));
        }
        if folded != l.rewritten_count {
            return Err(format!("codevalanche_agent_event_log_archive_ledger_count_mismatch:{}:{folded}", l.rewritten_count));
        }
        if digest != l.digest {
            return Err("codevalanche_agent_event_log_archive_ledger_digest_mismatch".into());
        }
    }
    if let Some(source)=&mut out.source {
        if !super::source_version::unchanged(events,events_version) {source.events_version=None;}
        if !super::source_version::unchanged(audit,audit_version) {source.audit_version=None;source.audit_text=None;}
        source.events_hash=hashes.0.clone();
        source.events_digest=format!("{:x}",hashes.0.finalize());
        source.audit_digest=format!("{:x}",hashes.1.finalize());
    }
    Ok(out)
}


/// `recordCodevalancheAgentDurableRunSummaryEvent` and its attention fold, and
/// the id counters (`foldCodevalancheAgentDurableIdCounters`).
fn summarize(out: &mut Walked, run: &str, event: &Value, line: u64) {
    if !out.runs.contains_key(run) {
        out.order.push(run.to_owned());
    }
    let summary = out.runs.entry(run.to_owned()).or_default();
    summary.event_count += 1;
    summary.last_ts = event["ts"].as_str().unwrap_or("").to_owned();
    let kind = event["kind"].as_str().unwrap_or("");
    summary.last_is_terminal =
        crate::kernel::EventKind::of(event).is_some_and(crate::kernel::EventKind::ends_run);
    if summary.last_is_terminal {
        summary.terminal = true;
    }
    summary.lines.push(line);
    let trimmed = |field: &str| {
        event["payload"][field]
            .as_str()
            .map(|s| s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}').to_owned())
            .unwrap_or_default()
    };
    if ["approval.requested", "approval.granted", "approval.rejected", "approval.batched"].contains(&kind) {
        let id = trimmed("approvalId");
        if !id.is_empty() {
            if kind == "approval.requested" {
                if !summary.pending_approvals.contains(&id) {
                    summary.pending_approvals.push(id);
                }
            } else {
                summary.pending_approvals.retain(|p| *p != id);
            }
        }
    } else if [
        "user_question.requested",
        "user_question.answered",
        "user_question.resume_started",
        "user_question.cancelled",
        "user_question.timed_out",
    ]
    .contains(&kind)
    {
        let id = trimmed("requestId");
        if !id.is_empty() {
            if kind == "user_question.requested" {
                summary.pending_questions.push(id);
            } else {
                summary.pending_questions.retain(|q| *q != id);
            }
        }
    }
    crate::store::fold_ids(&mut out.ids, event);
}
