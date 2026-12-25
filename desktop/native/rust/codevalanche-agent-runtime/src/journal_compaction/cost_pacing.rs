//! A full rollback copy plus the protected portion can exceed the write cap
//! before staging begins. Recheck this signed proof cheaply after reopening.
use super::{compact::take_snapshot, expiry_pacing::policy, journal_locks, ledger, now_ms, plan, sha256_hex, swap, walk::Walked, write_durably, CResult, CompactionOptions};
use crate::RuntimeStore;
use codevalanche_agent_durable_writer::{persisted_json_line, RecordVerifier};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

const FILE: &str = "events.compaction-cost.json";
const DOMAIN: &str = "codevalanche.journal-cost-infeasible.v1";

pub(super) fn remember(
    root: &Path, signer: &RecordVerifier, snapshot: &swap::Snapshot, walked: &Walked, held: &HashSet<String>,
    now: i64, options: &CompactionOptions, minimum: u64, inventory: u64,denominator:u64,limit:u64,written:u64,
) -> CResult<()> {
    if root.join(ledger::LEDGER).exists() || root.join(swap::BACKUPS_DIR).exists() { return Ok(()); }
    let due = walked.runs.values().filter(|r| r.terminal && r.pending_approvals.is_empty() && r.pending_questions.is_empty())
        .filter_map(|r| super::parse_iso(&r.last_ts)).map(|ts| ts.saturating_add(options.retain_ms)).filter(|t| *t > now).min();
    let mut held: Vec<_> = held.iter().collect();
    held.sort();
    let mut record=json!({"logId":signer.manifest()["audit"]["logId"],"head":sha256_hex(snapshot.head_raw.as_bytes()),
        "manifest":sha256_hex(snapshot.manifest_raw.as_bytes()),"held":held,"at":now,"nextDue":due,"policy":policy(options),
        "minimumWrites":minimum,"inventoryUpperBound":inventory,"confirmedInputBytes":denominator,"writeLimit":limit,"alreadyWritten":written});
    record["mac"]=json!(signer.sign(DOMAIN,&record));
    write_durably(root,&root.join(FILE),persisted_json_line(&record).as_bytes())
}

pub(super) fn unchanged(store:&RuntimeStore, now:i64, options:&CompactionOptions) -> CResult<bool> {
    let root=store.journal_root();
    let file=root.join(FILE);
    if !file.try_exists().map_err(|e|e.to_string())? || [ledger::LEDGER,swap::BACKUPS_DIR,swap::TRANSACTION,super::expiry::RECEIPT,"events.transaction.json"]
        .iter().any(|name|root.join(name).exists()) { return Ok(false); }
    let directory=root.to_owned();
    let policy=json!(policy(options));
    store.compaction_exclusive(move |journal| -> CResult<bool> {
        let _locks=journal_locks(&directory)?;
        let signer=journal.record_verifier();
        if codevalanche_fs_journal::io_scope::symlink_metadata(&file).map_err(|e|e.to_string())?.len()>ledger::MAX_LEDGER_BYTES { return Ok(false); }
        let bytes=codevalanche_fs_journal::io_scope::read(&file).map_err(|e|e.to_string())?;
        let Ok(mut c)=serde_json::from_slice::<Value>(&bytes) else { return Ok(false); };
        let Some(mac)=c.as_object_mut().and_then(|v|v.shift_remove("mac")) else { return Ok(false); };
        if !signer.verify(DOMAIN,&c,mac.as_str().unwrap_or("")) || c["logId"]!=signer.manifest()["audit"]["logId"]
            || c["policy"]!=policy || c["at"].as_i64().is_none_or(|at|now<at) || c["nextDue"].as_i64().is_some_and(|due|now>=due) { return Ok(false); }
        let snap=take_snapshot(&directory,journal.anchor_path())?;
        let mut held:Vec<_>=plan::held_run_ids(&directory,now_ms())?.into_iter().collect();
        held.sort();
        Ok(snap.head_raw==snap.anchor_raw && c["head"]==sha256_hex(snap.head_raw.as_bytes()) &&
            c["manifest"]==sha256_hex(snap.manifest_raw.as_bytes()) && c["held"]==json!(held))
    })?
}

const READ_DOMAIN:&str="codevalanche.journal-read-admission.v1";
const READ_HOLD:&str="events.compaction-read-hold.";
const ROUTE:&str="authenticated-source-v2";

fn backup_dirs(root:&Path)->CResult<Vec<std::path::PathBuf>> {
    let path=super::contained(root,&root.join(swap::BACKUPS_DIR))?;
    if !path.exists() {return Ok(Vec::new());}
    let mut dirs=Vec::new();
    for entry in codevalanche_fs_journal::io_scope::read_dir(&path).map_err(|e|e.to_string())? {
        let entry=entry.map_err(|e|e.to_string())?;
        if entry.file_name().to_str().is_some_and(|s|s.starts_with("journal-")) {
            dirs.push(super::contained(root,&entry.path())?);
        }
    }
    dirs.sort();
    Ok(dirs)
}

pub(super) fn prepared_at_head(root:&Path,snapshot:&swap::Snapshot)->CResult<Option<String>> {
    for dir in backup_dirs(root)? {
        let path=super::contained(root,&dir.join("events.head.json"))?;
        if super::file_size(&path)!=snapshot.head_raw.len() as u64 {continue;}
        if codevalanche_fs_journal::io_scope::read(&path).map_err(|e|e.to_string())? != snapshot.head_raw.as_bytes() {continue;}
        let label=super::contained(root,&dir.join(swap::BACKUP_MANIFEST))?;
        if !label.exists() || super::file_size(&label)>16_384 {continue;}
        let value=swap::read_backup(&dir)?;
        if value["state"]=="prepared" && value["logId"]==snapshot.head["logId"]
            && value["eventsBytes"]==snapshot.head["eventsBytes"] {
            return Ok(dir.file_name().and_then(|s|s.to_str()).map(str::to_owned));
        }
    }
    Ok(None)
}

// The signed filename is a zero-content witness. An idle owner need not read
// or rewrite its predecessor's already exhausted input. All payload costs for
// the explanatory signed record are paid once, on the originating attempt.
fn route_identity(root:&Path,anchor:&Path,head:&Value,options:&CompactionOptions,due:i64)->CResult<Value> {
    route_identity_of(root,anchor,head,options,due,false)
}

/// `appendable`: the journal's append-only files are left out and bound
/// through the signed head instead, so records appended after it can be
/// proved separately (`appended.rs`).
fn route_identity_of(root:&Path,anchor:&Path,head:&Value,options:&CompactionOptions,due:i64,appendable:bool)->CResult<Value> {
    let mut keys=Vec::new();
    let mut paths=vec![root.join("manifest.json"),root.join(ledger::LEDGER)];
    if !appendable {
        paths.extend([root.join("events.jsonl"),root.join("events.audit.jsonl"),root.join("events.head.json"),anchor.to_owned()]);
    }
    for dir in backup_dirs(root)? {
        for name in [swap::BACKUP_MANIFEST,"events.head.json","events.jsonl"] {paths.push(super::contained(root,&dir.join(name))?);}
    }
    for name in ["leases","worker-leases"] {
        let dir=super::contained(root,&root.join(name))?;
        if dir.exists() {
            for e in codevalanche_fs_journal::io_scope::read_dir(&dir).map_err(|e|e.to_string())? {
                paths.push(super::contained(root,&e.map_err(|e|e.to_string())?.path())?);
            }
        }
    }
    for path in paths {
        let id=path.strip_prefix(root).ok().and_then(Path::to_str).unwrap_or("anchor");
        let stamp=if let Some(v)=super::source_version::read(&path) {format!("{v:?}")} else {
            match codevalanche_fs_journal::io_scope::symlink_metadata(&path) {
                Ok(m)=>format!("{}:{:?}",m.len(),m.modified().ok()),
                Err(e) if e.kind()==std::io::ErrorKind::NotFound=>"absent".into(),Err(e)=>return Err(e.to_string()),
            }
        };
        keys.push((id.to_owned(),stamp));
    }
    keys.sort();
    let mut identity=json!({"route":ROUTE,"head":head["mac"],"policy":policy(options),"nextDue":due,"files":keys});
    if appendable {identity["appendable"]=json!(true);}
    Ok(identity)
}

fn hold_name(name:&str)->Option<(i64,i64,bool,&str)> {
    let (due,rest)=name.strip_prefix(READ_HOLD)?.split_once('.')?;
    let (wall,tag)=rest.split_once('.').map_or((Some(i64::MAX),rest),|(wall,tag)|(wall.parse::<i64>().ok(),tag));
    let settled=due.starts_with("all-");
    let due=due.strip_prefix("all-").unwrap_or(due);
    (tag.len()==64 && tag.bytes().all(|c|c.is_ascii_hexdigit())).then_some((due.parse().ok()?,wall?,settled,tag))
}

// One current hold per journal. The caller holds the compaction lock.
// Publish its successor before unlinking any superseded decision.
pub(super) fn retire_holds(root:&Path,keep:Option<&str>)->CResult<()> {
    for e in codevalanche_fs_journal::io_scope::read_dir(root).map_err(|e|e.to_string())? {
        let e=e.map_err(|e|e.to_string())?;
        let name=e.file_name();
        if name.to_str().is_some_and(|n|Some(n)!=keep && hold_name(n).is_some()) {
            codevalanche_fs_journal::io_scope::remove_file(super::contained(root,&e.path())?).map_err(|e|e.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn read_hold(
    store: &RuntimeStore, now: i64, options: &CompactionOptions, mut candidates: Vec<Hold>,
) -> CResult<Option<bool>> {
    let root = store.journal_root();
    candidates.retain(|(due, wall, _, _)| now < *due && now_ms() < *wall);
    if candidates.is_empty() || root.join(swap::TRANSACTION).exists() || root.join("events.transaction.json").exists() {return Ok(None);}
    let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
    let (signer,anchor)=store.compaction_exclusive(|j|(j.record_verifier(),j.anchor_path().to_owned()))?;
    let mut key=route_identity(root,&anchor,&head,options,0)?;
    for (due,wall,settled,tag) in candidates {
        key["leaseDeadline"]=json!(wall);
        key["nextDue"]=json!(due);
        #[cfg(test)]
        println!("m12_live_hold_probe signed_match={} key={}",signer.verify(READ_DOMAIN,&key,&tag),key);
        if settled {key["archiveSettled"]=json!(true);} else {key.as_object_mut().unwrap().shift_remove("archiveSettled");}
        if signer.verify(READ_DOMAIN,&key,&tag) {return Ok(Some(settled));}
    }
    Ok(None)
}

pub(super) fn hold_read(root:&Path,anchor:&Path,signer:&RecordVerifier,snapshot:&swap::Snapshot,options:&CompactionOptions,
    due:i64,basis:Value)->CResult<()> {
    write_debit(root,signer,&snapshot.head,true,basis["name"]=="prior_prepared_generation")?;
    let (d,read,written,held)=super::cost::live_debit()?;
    let wall=plan::lease_state(root,now_ms())?.1.unwrap_or(i64::MAX);
    let mut key=route_identity(root,anchor,&snapshot.head,options,due)?;
    key["leaseDeadline"]=json!(wall);
    #[cfg(test)]
    println!("m12_live_hold_saved key={key}");
    let tag=signer.sign(READ_DOMAIN,&key);
    let mut evidence=json!({"route":ROUTE,"reason":"read_budget_infeasible","generation":snapshot.head["mac"],
        "currentConfirmedInput":d,"currentRead":read,"currentWritten":written,"heldLockRead":held,"basis":basis,"decision":tag});
    evidence["mac"]=json!(signer.sign(READ_DOMAIN,&evidence));
    // Publish the authenticated admission decision first: losing the
    // explanatory JSON cannot cause a cold owner to repeat the payload walk.
    let name=format!("{READ_HOLD}{due}.{wall}.{tag}");
    if !root.join(&name).exists() {write_durably(root,&root.join(&name),&[])?;}
    super::Fault::new(options.fault.clone()).at("live-refusal-marker-durable")?;
    write_durably(root,&root.join(FILE),persisted_json_line(&evidence).as_bytes())?;
    retire_holds(root,Some(&name))
}

// The active source was held and expiry has actually settled this signed
// archive generation. Bind the decision to the newly published ledger.
pub(super) fn settle_archive(store:&RuntimeStore,now:i64,options:&CompactionOptions,due:i64)->CResult<()> {
    if due<=now {return Ok(());}
    let root=store.journal_root();
    let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
    let (signer,anchor)=store.compaction_exclusive(|j|(j.record_verifier(),j.anchor_path().to_owned()))?;
    let mut key=route_identity(root,&anchor,&head,options,due)?;
    let wall=plan::lease_state(root,now_ms())?.1.unwrap_or(i64::MAX);
    key["leaseDeadline"]=json!(wall);
    key["archiveSettled"]=json!(true);
    let tag=signer.sign(READ_DOMAIN,&key);
    let name=format!("{READ_HOLD}all-{due}.{wall}.{tag}");
    if !root.join(&name).exists() {write_durably(root,&root.join(&name),&[])?;}
    retire_holds(root,Some(&name))
}

const DEBIT_PREFIX:&str="events.compaction-live-debit.";
const DEBIT_DOMAIN:&str="codevalanche.journal-live-debit.v1";

pub(crate) fn debit_stamp(root:&Path)->Option<String> {
    let mut ids=Vec::new();
    for name in ["events.jsonl","events.audit.jsonl","events.head.json","manifest.json"] {
        ids.push(format!("{:?}",super::source_version::read(&root.join(name))?));
    }
    let anchor=codevalanche_agent_durable_writer::Journal::anchor_for_root(root).ok()?;
    ids.push(format!("{:?}",super::source_version::read(&anchor)?));
    Some(sha256_hex(ids.join("|").as_bytes()))
}

fn debit_ledger(root:&Path)->Option<String> {
    let path=root.join(super::ledger::LEDGER);
    if !path.try_exists().ok()? {return Some("absent".to_owned());}
    let stamp=super::source_version::read(&path)?;
    Some(sha256_hex(format!("{stamp:?}").as_bytes())[..32].to_owned())
}

pub(super) fn own_live(root:&Path)->CResult<std::fs::File> {
    let file=codevalanche_fs_journal::atomic::open_lock_file(&super::contained(root,&root.join("events.compaction-live.gate"))?).map_err(|e|e.to_string())?;
    match file.try_lock() {
        Ok(())=>Ok(file),
        Err(std::fs::TryLockError::WouldBlock)=>Err("already_running".into()),
        Err(std::fs::TryLockError::Error(e))=>Err(e.to_string()),
    }
}

fn debit_head(head:&Value,fields:&str)->Value {
    json!({"head":head["mac"],"log":head["logId"],"fields":fields})
}

pub(crate) fn has_live_debit(root:&Path)->bool {
    debit_files(root).is_ok_and(|files|!files.is_empty())
}

pub(super) type Hold = (i64, i64, bool, String);

#[derive(Default)]
pub(super) struct LiveMarkers {
    pub debits: Vec<String>,
    pub reviews: Vec<String>,
    pub holds: Vec<Hold>,
}

// Only names, only for this admission under the live gate. Check the
// signatures, current head, clocks and file versions when using each hint.
// Publication and cleanup must still enumerate their own current files.
pub(super) fn live_markers(root: &Path) -> CResult<LiveMarkers> {
    let mut markers = LiveMarkers::default();
    visit_names(root, |name| {
        if name.starts_with(DEBIT_PREFIX) {
            markers.debits.push(name.to_owned());
        } else if name.starts_with(ARCHIVE_REVIEW) {
            markers.reviews.push(name.to_owned());
        } else if let Some((due, wall, settled, tag)) = hold_name(name) {
            markers.holds.push((due, wall, settled, tag.to_owned()));
        }
    })?;
    Ok(markers)
}

fn visit_names(root: &Path, mut visit: impl FnMut(&str)) -> CResult<()> {
    for entry in codevalanche_fs_journal::io_scope::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if let Some(name) = entry.file_name().to_str() {
            visit(name);
        }
    }
    Ok(())
}

pub(super) fn debit_files(root: &Path) -> CResult<Vec<String>> {
    names_with_prefix(root, DEBIT_PREFIX)
}

fn names_with_prefix(root: &Path, prefix: &str) -> CResult<Vec<String>> {
    let mut names = Vec::new();
    visit_names(root, |n| {
        if n.starts_with(prefix) { names.push(n.to_owned()); }
    })?;
    Ok(names)
}

pub(super) fn write_debit(root:&Path,signer:&RecordVerifier,head:&Value,open:bool,legacy:bool)->CResult<std::path::PathBuf> {
    let (d,r,w,unknown)=super::cost::live_checkpoint(legacy)?;
    let conservative=open||unknown;
    persist_debit(root,signer,head,d,r,w,u64::from(conservative))
}

pub(super) fn reserve_first_walk(store:&RuntimeStore)->CResult<std::path::PathBuf> {
    let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
    let signer=store.compaction_exclusive(|j|j.record_verifier())?;
    persist_debit(store.journal_root(),&signer,&head,super::cost::planned_live_bytes()?,0,0,1)
}

// 0 = measured, 1 = full reservation. An older reader safely treats the
// bounded reservation as exhausted because it rejects every nonzero mode.
pub(super) const RESERVED_REPLAY: u64 = 2;

pub(super) fn reserve_replay(root: &Path, signer: &RecordVerifier, head: &Value) -> CResult<Option<std::path::PathBuf>> {
    let Some((d, r, w)) = super::cost::reserve_replay()? else { return Ok(None) };
    persist_debit(root, signer, head, d, r, w, RESERVED_REPLAY).map(Some)
}

pub(super) fn persist_debit(root:&Path,signer:&RecordVerifier,head:&Value,d:u64,r:u64,w:u64,mode:u64)->CResult<std::path::PathBuf> {
    let (r,w)=if mode == 1 {super::cost::live_caps(d)}else{(r,w)};
    let stamp=debit_stamp(root).unwrap_or_else(||"unknown".into());
    let ledger=debit_ledger(root).unwrap_or_else(||"unknown".into());
    let mut source=format!("{stamp}_{ledger}");
    for prior in debit_files(root)? {
        let Some((fields,tag))=prior.strip_prefix(DEBIT_PREFIX).and_then(|n|n.split_once('.')) else {continue};
        if signer.verify(DEBIT_DOMAIN,&debit_head(head,fields),tag) {
            if let Some((_,original))=fields.rsplit_once('-') {source=original.to_owned();break;}
        }
    }
    let fields=format!("{d:x}-{r:x}-{w:x}-{}-{source}",mode);
    let tag=signer.sign(DEBIT_DOMAIN,&debit_head(head,&fields));
    let name=format!("{DEBIT_PREFIX}{fields}.{tag}");
    // The signed name is the whole record. Staging this empty file under a
    // copy of its basename plus a UUID can exceed the NTFS component limit.
    let dest=super::contained(root,&root.join(&name))?;
    let old=debit_files(root)?;
    if !dest.try_exists().map_err(|e|e.to_string())? {
        if let Some(prior)=old.first() {
            codevalanche_fs_journal::io_scope::rename(super::contained(root,&root.join(prior))?,&dest).map_err(|e|e.to_string())?;
        } else {
            codevalanche_fs_journal::atomic::create_new_file(&dest,b"").map_err(|e|e.to_string())?;
        }
    }
    for prior in old {
        let path=super::contained(root,&root.join(&prior))?;
        if prior!=name && path.exists() {codevalanche_fs_journal::io_scope::remove_file(path).map_err(|e|e.to_string())?;}
    }
    codevalanche_fs_journal::atomic::sync_dir(root).map_err(|e|e.to_string())?;
    Ok(dest)
}

pub(super) fn inherit_debit(store: &RuntimeStore, names: Vec<String>) -> CResult<Option<bool>> {
    if names.is_empty(){return Ok(None);}
    let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
    let signer=store.compaction_exclusive(|j|j.record_verifier())?;
    let mut high=None;
    for name in names {
        let Some((fields,tag))=name.strip_prefix(DEBIT_PREFIX).and_then(|n|n.split_once('.')) else {continue};
        if !signer.verify(DEBIT_DOMAIN,&debit_head(&head,fields),tag){continue;}
        let Some((numbers,stamp))=fields.rsplit_once('-') else {continue};
        let Some(v)=numbers.split('-').map(|v|u64::from_str_radix(v,16).ok()).collect::<Option<Vec<_>>>() else {continue};
        if let [d,r,w,uncertain]=v.as_slice() {
            let Some((payload,ledger))=stamp.split_once('_') else {continue};
            let row=(*uncertain!=0,*r,*w,*d,*uncertain,debit_stamp(store.journal_root()).as_deref()==Some(payload),
                debit_ledger(store.journal_root()).as_deref()==Some(ledger));
            high=Some(high.map_or(row,|old:(bool,u64,u64,u64,u64,bool,bool)|old.max(row)));
        }
    }
    high.map(|(_,r,w,d,mode,stable,ledger)|super::cost::restore_live_debit(d,r,w,mode,stable,ledger)).transpose()
}

const ARCHIVE_REVIEW:&str="events.archive-reviewed.";
const ARCHIVE_REVIEW_DOMAIN:&str="codevalanche.archive-reviewed.v1";

fn review_files(root: &Path) -> CResult<Vec<String>> {
    names_with_prefix(root, ARCHIVE_REVIEW)
}

fn reviewed_identity(root:&Path,anchor:&Path,head:&Value,options:&CompactionOptions,due:i64,wall:i64)->CResult<Option<Value>> {
    reviewed_identity_of(root,anchor,head,options,due,wall,false)
}

fn reviewed_identity_of(root:&Path,anchor:&Path,head:&Value,options:&CompactionOptions,due:i64,wall:i64,appendable:bool)->CResult<Option<Value>> {
    let mut identity=route_identity_of(root,anchor,head,options,due,appendable)?;
    let dir=super::contained(root,&root.join("archive"))?;
    if !dir.is_dir(){return Ok(None);}
    let mut stamps=Vec::new();
    for e in codevalanche_fs_journal::io_scope::read_dir(&dir).map_err(|e|e.to_string())? {
        let e=e.map_err(|e|e.to_string())?;
        let name=e.file_name().to_string_lossy().into_owned();
        if name.ends_with(".jsonl.gz") || name.ends_with(".index.json") {
            let Some(stamp)=super::source_version::read(&super::contained(root,&e.path())?) else{return Ok(None)};
            stamps.push((name,format!("{stamp:?}")));
        }
    }
    stamps.sort();
    identity["reviewedArchives"]=json!(stamps);
    identity["leaseDeadline"]=json!(wall);
    Ok(Some(identity))
}

pub(super) fn reviewed(
    store: &RuntimeStore, options: &CompactionOptions, now: i64, names: Vec<String>,
) -> CResult<bool> {
    let root=store.journal_root();
    if names.is_empty() || root.join(swap::TRANSACTION).exists() || root.join("events.transaction.json").exists(){return Ok(false);}
    let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
    let (signer,anchor)=store.compaction_exclusive(|j|(j.record_verifier(),j.anchor_path().to_owned()))?;
    let mut kept=Vec::new();
    for name in names {
        let Some((fields,tag))=name.strip_prefix(ARCHIVE_REVIEW).and_then(|s|s.rsplit_once('.')) else {continue};
        // A partial review produced by the older writer is never terminal.
        if fields.starts_with("prefix-") {continue;}
        let Some((due,wall))=fields.split_once('.') else {continue};
        let (Ok(due),Ok(wall))=(due.parse::<i64>(),wall.parse::<i64>()) else {continue};
        if now>=due || now_ms()>=wall {continue;}
        // A file that keeps its reviewed head is the fallback below.
        let path=super::contained(root,&root.join(&name))?;
        if codevalanche_fs_journal::io_scope::metadata(&path).is_ok_and(|m|m.len()>0) {
            kept.push((path,due,wall,tag.to_owned()));
            continue;
        }
        if let Some(mut key)=reviewed_identity(root,&anchor,&head,options,due,wall)? {
            key["partial"]=json!(false);
            if signer.verify(ARCHIVE_REVIEW_DOMAIN,&key,tag) {return Ok(true);}
        }
    }
    // The exact review no longer matches: often only because the person kept
    // chatting. The review that kept its head stays valid when the records
    // after it are proved from their own bytes and none of their runs has
    // reached its archive line. Whatever cannot be read or proved (also a
    // spent I/O allowance) means a fresh review, as before.
    for (path,due,wall,tag) in kept {
        let Ok(raw)=codevalanche_fs_journal::io_scope::read_to_string(&path) else {continue};
        let Ok(reviewed_head)=serde_json::from_str::<Value>(&raw) else {continue};
        let Ok(Some(mut key))=reviewed_identity_of(root,&anchor,&reviewed_head,options,due,wall,true) else {continue};
        key["partial"]=json!(false);
        if signer.verify(ARCHIVE_REVIEW_DOMAIN,&key,&tag) && still_reviewed(store,&signer,&anchor,&reviewed_head,&head,options,now) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn still_reviewed(store:&RuntimeStore,signer:&RecordVerifier,anchor:&Path,reviewed:&Value,current:&Value,options:&CompactionOptions,now:i64)->bool {
    let root=store.journal_root();
    let on_disk=|path:&Path|codevalanche_fs_journal::io_scope::read_to_string(path).ok()
        .and_then(|raw|serde_json::from_str::<Value>(&raw).ok()).is_some_and(|head|head==*current);
    if !on_disk(&root.join("events.head.json")) || !on_disk(anchor) {return false;}
    if reviewed==current {return true;}
    let Ok(Some(tail))=super::appended::appended(root,reviewed,current,signer,&|line|store.decode_journal_line(line)) else {return false};
    tail.runs.values().all(|(ts,ended)| !*ended
        || super::parse_iso(ts).is_some_and(|ts|ts.saturating_add(options.retain_ms)>now))
}

pub(super) fn finish_review(store:&RuntimeStore,options:&CompactionOptions,due:i64,
    expected_head:&Value,expected_ledger:&str,expected_held:&HashSet<String>,expected_archives:std::collections::BTreeMap<String,String>)->CResult<()> {
    let root=store.journal_root().to_owned();
    let (head,ledger,held,options)=(expected_head.clone(),expected_ledger.to_owned(),expected_held.clone(),options.clone());
    store.compaction_exclusive(move|journal|->CResult<()> {
        let _locks=journal_locks(&root)?;
        let current=take_snapshot(&root,journal.anchor_path())?;
        let signer=journal.record_verifier();
        if current.head_raw!=current.anchor_raw {return Ok(());}
        // Turns written while this pass ran do not undo what it reviewed.
        // Each later read checks those turns against their own archive line.
        if current.head!=head && super::appended::appended(&root,&head,&current.head,&signer,
            &|line|serde_json::from_str::<Value>(line).map_err(|e|e.to_string())).ok().flatten().is_none() {
            return Ok(());
        }
        let Some(raw)=super::ledger::read_raw(&root)? else{return Ok(())};
        if super::ledger::parse(&raw,&signer)?.document["mac"].as_str()!=Some(ledger.as_str()){return Ok(());}
        let (current_held,wall)=plan::lease_state(&root,now_ms())?;
        if current_held!=held{return Ok(());}
        let wall=wall.unwrap_or(i64::MAX);
        for (id,expected) in &expected_archives {
            if super::expiry::versions(&root,id).is_none_or(|v|format!("{v:?}")!=*expected) {return Ok(());}
        }
        let mut names=Vec::new();
        // The exact review, checked later without reading a byte, as before;
        // only when nothing was appended during this pass.
        if current.head==head {
            let Some(mut key)=reviewed_identity(&root,journal.anchor_path(),&head,&options,due,wall)? else{return Ok(())};
            key["partial"]=json!(false);
            let name=format!("{ARCHIVE_REVIEW}{due}.{wall}.{}",signer.sign(ARCHIVE_REVIEW_DOMAIN,&key));
            if !root.join(&name).exists(){write_durably(&root,&root.join(&name),&[])?;}
            names.push(name);
        }
        // And the review that keeps its head, for when the person goes on
        // chatting. It is an extra: if it cannot be written (a spent write
        // allowance) the exact review alone stands. An older reader finds it
        // does not match its own identity and ignores it.
        if let Ok(Some(mut key))=reviewed_identity_of(&root,journal.anchor_path(),&head,&options,due,wall,true) {
            key["partial"]=json!(false);
            let name=format!("{ARCHIVE_REVIEW}{due}.{wall}.{}",signer.sign(ARCHIVE_REVIEW_DOMAIN,&key));
            let kept=serde_json::to_string(&head).map_err(|e|e.to_string())?;
            if root.join(&name).exists() || write_durably(&root,&root.join(&name),kept.as_bytes()).is_ok() {names.push(name);}
        }
        if names.is_empty() {return Ok(());}
        for prior in review_files(&root)? {
            if !names.contains(&prior) {codevalanche_fs_journal::io_scope::remove_file(super::contained(&root,&root.join(prior))?).map_err(|e|e.to_string())?;}
        }
        Ok(())
    })?
}

#[cfg(test)]
#[test]
fn tipar17_reopens_a_legacy_review_and_reduces_the_total_below_the_cap() {
    let (_dir, store) = super::expiry_pacing_tests::paced_store();
    let root = store.journal_root().to_owned();
    let old = "2026-01-01T00:00:00Z";
    let now = super::parse_iso("2026-02-01T00:00:00Z").unwrap();
    let append = |kind, payload| store.append("cleanup", kind, &payload, old).unwrap();
    append("run.started", json!({"actor":{"id":"u","kind":"local_user"},
        "workspace":{"id":"w"},"goal":"Keep the signed prompt","permissionSnapshot":[]}));
    let tool = json!({"toolCallId":"agent","capabilityId":"external_agent.run","providerId":"claude-cli"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"Keep the signed prompt"});
    request["cancelPolicy"] = json!("reversible");
    append("tool.requested", request);
    append("tool.started", tool.clone());
    for n in 0..256 {
        let mut frame = tool.clone();
        frame["kind"] = json!("stream_json");
        frame["content"] = json!(json!({"type":"system","subtype":"status","status":"requesting",
            "session_id":"11111111-1111-4111-8111-111111111111",
            "uuid":uuid::Uuid::from_u128(n + 1).to_string()}).to_string());
        append("evidence.added", frame);
    }
    let mut message = tool.clone();
    message["chunk"] = json!(r#"{"type":"assistant","text":"Keep unique streamed text"}"#);
    append("tool.stdout", message);
    let mut result = tool;
    result["output"] = json!({"assistantMessage":"Keep the signed result"});
    append("tool.resolved", result);
    append("run.finished", json!({"summary":"finished"}));
    let expected = store.read_run_full("cleanup").unwrap();
    super::archive_fixture_at_cutoff(&store, now, now - 7 * super::DAY_MS);

    let before = super::journal_bytes(&root).unwrap();
    let threshold = before - 128;
    let active = super::file_size(&root.join("events.jsonl"));
    assert!(active < threshold, "the archived footprint supplies the pressure");
    let options = CompactionOptions { threshold_bytes: threshold, now_ms:Some(now), ..Default::default() };
    assert_eq!(super::schedule::SCHEDULE.threshold_bytes, 200 * 1024 * 1024);
    let head = store.last_committed_head().unwrap().document().clone();
    let (signer, anchor) = store.compaction_exclusive(|j| (j.record_verifier(), j.anchor_path().to_owned())).unwrap();
    let mut legacy = reviewed_identity(&root, &anchor, &head, &options, i64::MAX, i64::MAX).unwrap().unwrap();
    legacy["policy"].as_array_mut().unwrap().truncate(5);
    legacy["partial"] = json!(false);
    let legacy_name = format!("{ARCHIVE_REVIEW}{}.{}.{}", i64::MAX, i64::MAX, signer.sign(ARCHIVE_REVIEW_DOMAIN,&legacy));
    write_durably(&root, &root.join(&legacy_name), &[]).unwrap();
    let audit = std::fs::read(root.join("events.audit.jsonl")).unwrap();
    let config = crate::JournalConfig { root_dir:root.clone(), owner_id:"fixture".into(), external_key:None, created_at:old.into() };
    store.drain_for_shutdown().unwrap();
    drop(store);

    let reopened = RuntimeStore::open(config.clone()).unwrap();
    let scheduled = super::schedule::Schedule { threshold_bytes:threshold, ..super::schedule::SCHEDULE };
    let evidence = std::sync::Mutex::new(Value::Null);
    super::schedule::run_attempt(&reopened, &scheduled, options.clone(), false, 1, false,
        &|_,_,line| { *evidence.lock().unwrap() = line; });
    let evidence = evidence.into_inner().unwrap();
    assert_eq!(evidence["reason"], "archive_details_expired", "{evidence}");
    assert_eq!(evidence["overBudgetBytes"], 0, "{evidence}");
    assert!(evidence["totalBeforeBytes"].as_u64().unwrap() > threshold);
    assert!(evidence["totalAfterBytes"].as_u64().unwrap() <= threshold);
    assert!(!root.join(legacy_name).exists() || !reviewed(&reopened, &options, now, review_files(&root).unwrap()).unwrap());
    let after = super::journal_bytes(&root).unwrap();
    println!("tipar17 active={active} before={before} cap={threshold} after={after} archived_counters=256 audit={}", audit.len());
    reopened.drain_for_shutdown().unwrap();
    drop(reopened);

    let final_owner = RuntimeStore::open(config).unwrap();
    assert!(super::journal_bytes(&root).unwrap() <= threshold);
    assert_eq!(std::fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
    let mut expected = expected;
    for entry in expected.iter_mut().filter(|e| e["kind"] == "evidence.added") {
        entry["payload"]["content"] = json!("");
    }
    assert_eq!(final_owner.read_run_full("cleanup").unwrap(), expected);
}
