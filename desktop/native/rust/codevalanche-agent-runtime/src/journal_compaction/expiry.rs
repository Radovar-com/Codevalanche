use codevalanche_fs_journal::io_scope;
use super::{
    archive, compact::take_snapshot, contained, expiry_pacing::ExpiryCheck, expiry_policy, journal_locks, ledger, now_ms,
    plan, swap, take_lock, walk, write_durably, CResult, CompactionOptions, Fault,
};
use crate::store::RuntimeStore;
use codevalanche_agent_durable_writer::persisted_json_line;
use serde_json::{json, Value};
use sha2::Digest;
#[cfg(test)]
use super::sha256_hex;
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::fs;
use std::{collections::HashSet, path::Path, time::Duration};

pub(super) const RECEIPT: &str = "events.archive-expiry.json";
const DOMAIN: &str = "codevalanche.journal-archive-expiry.v1";

fn can_retire_archives(root: &Path) -> CResult<bool> {
    for name in [swap::TRANSACTION, swap::BACKUPS_DIR] {
        if root.join(name).try_exists().map_err(|e| e.to_string())? {
            return Ok(false);
        }
    }
    Ok(true)
}

// The signed intent precedes creation of either new file. Only the atomic
// ledger replacement changes which generation can be opened after a restart.
pub(super) fn recover(store: &RuntimeStore) -> CResult<()> {
    recover_verified(store,None)
}

type VerifiedVersions = std::collections::BTreeMap<String,[super::source_version::Version;2]>;

pub(super) fn versions(root:&Path,id:&str)->Option<[super::source_version::Version;2]> {
    let paths=archive::paths(root,id);
    Some([super::source_version::read(&paths.archive)?,super::source_version::read(&paths.index)?])
}

#[path = "expiry_recovery.rs"]
mod recovery;
pub(super) use recovery::backup_directory;
use recovery::recover_verified;

/// Under the journal locks at publication: the records appended after this
/// pass's own head, read with a publication reservation. Anything that cannot
/// be proved (or paid for) is treated as a changed journal, as before.
fn appended_during_pass(root:&Path,head:&str,current:&Value,verifier:&codevalanche_agent_durable_writer::RecordVerifier,
    admission:&super::cost::Cost)->Option<super::appended::Tail> {
    let base:Value=serde_json::from_str(head).ok()?;
    let grown=|field:&str|current[field].as_u64()?.checked_sub(base[field].as_u64()?);
    admission.cover_publication(grown("eventsBytes")?.saturating_add(grown("auditBytes")?),0).ok()?;
    let decode=|line:&str|serde_json::from_str::<Value>(line).map_err(|e|e.to_string());
    super::appended::appended(root,&base,current,verifier,&decode).ok().flatten()
}

/// The records appended since the signed plan's own head, if the current head
/// is exactly that head plus appends. `None` for a plan written before it kept
/// its head, or for any other change.
fn appended_since(store:&RuntimeStore,plan:&Value,current:&Value)->CResult<Option<super::appended::Tail>> {
    let Some(base)=plan["headRaw"].as_str().filter(|raw|super::sha256_hex(raw.as_bytes())==plan["head"])
        .and_then(|raw|serde_json::from_str::<Value>(raw).ok()) else {return Ok(None)};
    let authority=store.compaction_exclusive(|journal|journal.record_verifier())?;
    match super::appended::appended(store.journal_root(),&base,current,&authority,&|line|store.decode_journal_line(line)) {
        Ok(tail)=>Ok(tail),
        Err(e) if e.contains("compaction_io_budget_exhausted")=>Err(e),
        Err(_)=>Ok(None),
    }
}

fn verify_destination(root: &Path, pass: &Value) -> CResult<()> {
    let id=pass["id"].as_str().filter(|id|crate::projection::valid_id(id)).ok_or("archive_generation_invalid")?;
    let files=archive::paths(root,id);
    for path in [files.archive,files.index] {
        if !contained(root,&path)?.try_exists().map_err(|e|e.to_string())? {return Err("expiry_destination_missing".into());}
    }
    let (path, index, _) = expiry_policy::source_index(root, pass)?;
    // The authenticated source walk already verified the decoded records.
    // Check the exact staged bytes read back from the filesystem.
    let expected = index["bytes"].as_u64().ok_or("archive_size_invalid")?;
    let mut file = io_scope::File::open(&path).map_err(|e| e.to_string())?;
    let mut hash = sha2::Sha256::new();
    let actual = std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    #[cfg(test)]
    expiry_policy::metrics::record(pass["id"].as_str().unwrap(), actual, 0, 0);
    if actual != expected || index["sha256"] != format!("{:x}", hash.finalize()) {
        return Err("expiry_destination_digest_mismatch".into());
    }
    Ok(())
}

pub(super) fn footprint(root: &Path) -> CResult<u64> {
    Ok(super::journal_bytes(root)
        .map_err(|e| e.to_string())?
        .saturating_sub(super::file_size(&root.join(swap::COMPACTION_LOCK))))
}

pub(super) fn available(root: &Path, options: &CompactionOptions) -> Option<u64> {
    match &options.free_bytes {
        Some(read) => read(root),
        None => codevalanche_projects::onboarding::available_bytes(root).ok().map(|n| n.clamp(0, u64::MAX as i128) as u64),
    }
}

// One verification of the staged bytes, the signed controls used to
// finish the transaction, and lock ownership transfers at publication.
fn publication_budget(destination:u64, controls:u64, ledger:u64) -> (u64,u64) {
    const LOCKS:u64=1024;
    (destination.saturating_add(controls).saturating_add(ledger).saturating_add(LOCKS),
     ledger.saturating_add(LOCKS))
}

type Status = Option<(&'static str, &'static str)>;

pub(super) fn expire(
    store: &RuntimeStore,
    options: &CompactionOptions,
    now: i64,
    settled_live: Option<super::compact::SettledLive>,
    independent:Option<walk::ArchiveFacts>,
    resuming: bool,
) -> CResult<Status> {
    let root = store.journal_root();
    if !can_retire_archives(root)? {
        return Ok(resuming.then_some(("deferred","archive_backup_pending")));
    }
    let forgetting = super::forget::pending_hint(root);
    if !resuming && !forgetting && footprint(root)? <= options.threshold_bytes {return Ok(None);}
    let Some(raw) = ledger::read_raw(root)? else {
        return Ok(None);
    };
    let directory = root.to_owned();
    let (authority, snapshot) = store.compaction_exclusive(move |journal| -> CResult<_> {
        let _locks = journal_locks(&directory)?;
        Ok((journal.record_verifier(), take_snapshot(&directory, journal.anchor_path())?))
    })??;
    if snapshot.head_raw != snapshot.anchor_raw {
        return Err("journal_anchor_mismatch".into());
    }
    let mut old = ledger::parse(&raw, &authority)?;
    use super::expiry_checkpoint as checkpoint;
    let mut appended_tail:Option<super::appended::Tail>=None;
    let (mut saved_plan, mut cursor) = if resuming {
        let controls=(||->CResult<_>{
            let cursor=checkpoint::read(root,checkpoint::CURSOR,&authority)?;
            super::cost::check_intent(&cursor["intent"]).map_err(|_|"archive_checkpoint_invalid")?;
            super::cost::restore(&cursor)?;
            match checkpoint::ticket(root,&authority)? {
                Some(ticket) => super::cost::recover_ticket(&ticket,&cursor)?,
                None if cursor["budget"]["tick"] == 0 && cursor["budget"]["checkpoint"]["status"] == "ready"
                    && cursor["budget"]["checkpoint"]["sourceOffset"] == 0 && cursor["budget"]["checkpoint"]["stagedBytes"] == 0
                    && cursor["member"]["cursor"]["offset"] == 0 && cursor["member"]["cursor"]["member"] == 0 => {
                    // The signed opening cursor precedes the first ticket. restore() has
                    // already applied the durable balance, including interrupted I/O.
                }
                None => return Err("archive_work_ticket_invalid".into()),
            }
            let plan=checkpoint::read(root,checkpoint::PLAN,&authority)?;
            Ok((plan,cursor))
        })();
        let (plan,cursor)=match controls {
            Ok(pair)=>pair,
            Err(e) if matches!(e.as_str(),"archive_checkpoint_invalid"|"archive_checkpoint_cost_invalid"|
                "archive_checkpoint_size_limit"|"archive_work_ticket_invalid")=>{
                io_scope::Scope::phase("recovery",||recover(store))?;
                return Ok(Some(("aborted","archive_checkpoint_recovered")));
            }
            Err(e)=>return Err(e),
        };
        Fault::new(options.fault.clone()).at("expiry-bootstrap-controls")?;
        if plan["ledger"]!=old.document["mac"] {
            // This includes a crash between ledger publication and intent removal.
            // Recovery authenticates the observed generation before retiring either copy.
            io_scope::Scope::phase("recovery",||recover(store))?;
            return Ok(Some(("committed","archive_generation_recovered")));
        }
        // The person may have kept chatting since the plan was signed. Records
        // appended after the plan's head leave everything it covers as it was:
        // prove that from the appended bytes alone, then go on. Any other
        // change of the head (or a plan without its head) still aborts.
        let tail=if plan["head"]==super::sha256_hex(snapshot.head_raw.as_bytes()) {Some(super::appended::Tail::default())}
            else {appended_since(store,&plan,&snapshot.head)?};
        if plan["intent"]!=cursor["intent"] || tail.is_none()
            || plan["manifest"]!=super::sha256_hex(snapshot.manifest_raw.as_bytes())
            || plan["policy"]!=json!(super::expiry_pacing::policy(options)) {
            recover(store)?;
            return Ok(Some(("aborted","archive_checkpoint_source_changed")));
        }
        appended_tail=tail;
        let cp=&cursor["budget"]["checkpoint"];
        let required=plan["sources"].as_array().and_then(|sources|cursor["source"].as_u64().and_then(|i|sources.get(i as usize)))
            .and_then(|row|row[2]["bytes"].as_u64()).ok_or("archive_checkpoint_invalid")?.saturating_add(options.margin_bytes);
        if available(root,options).is_some_and(|n|n<required) {
            let mut idle=cursor.clone();
            idle.as_object_mut().ok_or("archive_checkpoint_invalid")?.shift_remove("confirmed");
            idle["budget"]=super::cost::frontier(cp["sourceGeneration"].as_str().ok_or("archive_checkpoint_invalid")?,
                cp["sourceFileId"].as_str().ok_or("archive_checkpoint_invalid")?,cp["sourceOffset"].as_u64().ok_or("archive_checkpoint_invalid")?,
                cp["stagedGeneration"].as_str().ok_or("archive_checkpoint_invalid")?,cp["stagedBytes"].as_u64().ok_or("archive_checkpoint_invalid")?,
                "waiting_for_space")?;
            super::cost::prepare_cursor(idle,&authority)?;
            return Ok(Some(("deferred","archive_checkpoint_waiting_for_space")));
        }
        (Some(plan),cursor)
    } else { (None,Value::Null) };
    let held = plan::held_run_ids(root, now_ms())?;
    let reusable = settled_live.filter(|prior| {
        prior.snapshot.head_raw == snapshot.head_raw && prior.snapshot.anchor_raw == snapshot.anchor_raw
            && prior.snapshot.manifest_raw == snapshot.manifest_raw && old.document["mac"] == prior.ledger_mac
    });
    let independent=if saved_plan.as_ref().is_some_and(|p|p["replayArchive"]==true) {
        let stamp=super::cost_pacing::debit_stamp(root);
        if stamp.as_deref()!=saved_plan.as_ref().and_then(|p|p["replayStamp"].as_str()) || stamp.is_none() {
            recover(store)?;
            return Ok(Some(("aborted","archive_replay_identity_changed")));
        }
        let Some(facts)=stamp.and_then(|s|store.archive_facts(&s)) else {
            return Ok(Some(("deferred","archive_replay_evidence_unavailable")));
        };
        Some(facts)
    } else {independent};
    let proof_stamp=independent.as_ref().map(|facts|facts.stamp.clone());
    let (mut walked, live) = if let Some(facts)=independent {
        if facts.digest!=old.digest || facts.walked.count!=snapshot.head["eventCount"].as_u64().unwrap_or(u64::MAX)
            || super::cost_pacing::debit_stamp(root).as_ref()!=Some(&facts.stamp) {
            return Ok(Some(("aborted","journal_changed")));
        }
        (facts.walked,Some(super::expiry_pacing::LiveCheck::CostInfeasible))
    } else if let Some(plan)=&mut saved_plan {
        (serde_json::from_value(plan["walked"].take()).map_err(|e|e.to_string())?,None)
    } else if let Some(prior) = reusable {
        (prior.walked, (prior.held == held).then_some(prior.live))
    } else {
        (walk::walk(
            &root.join("events.jsonl"),
            &root.join("events.audit.jsonl"),
            &snapshot.head,
            &authority,
            Some(&old),
            true,
            &|line| store.decode_journal_line(line),
            false,
        )?, None)
    };
    // A signed plan keeps the age cut of the pass that made it. A run that
    // crosses the line while the plan is still being worked on belongs to the
    // next review: comparing against the current clock aborted the plan and
    // restarted it from its first source whenever any run aged past the line,
    // so a review could take days or never finish (1.1.85.2 archive probe).
    // Only runs eligible when the plan was signed can be archived by it; the
    // later ones are left to the review that follows this one's due time.
    let planned_at=saved_plan.as_ref().and_then(|plan|plan["plannedAt"].as_i64()).unwrap_or(now);
    let cutoff = planned_at.saturating_sub(options.retain_ms.max(7 * super::DAY_MS));
    let (mut eligible, _) = plan::select_runs(&walked, cutoff, &held);
    // Delete chat (forget.rs): an ended, unheld run of a deleted chat leaves every archive.
    let forget = super::forget::read(root, &authority);
    let forgotten: HashSet<String> = forget.runs.iter()
        .filter(|run| !forget.archive_done.contains(*run) && walked.runs.get(*run).is_some_and(|s| s.terminal) && !held.contains(*run))
        .cloned().collect();
    eligible.extend(forgotten.iter().cloned());
    if let Some(plan)=&saved_plan {
        let original:HashSet<String>=serde_json::from_value(plan["eligible"].clone()).map_err(|e|e.to_string())?;
        if original!=eligible || walked.expiry.forgotten!=forgotten {recover(store)?;return Ok(Some(("aborted","archive_checkpoint_eligibility_changed")));}
        // A planned run that received new records is no longer what was judged.
        if appended_tail.as_ref().is_some_and(|tail|tail.runs.keys().any(|run|original.contains(run)||forgotten.contains(run))) {
            recover(store)?;
            return Ok(Some(("aborted","archive_checkpoint_planned_run_appended")));
        }
    }
    walked.expiry.forgotten = forgotten.clone();
    // With no eligible run, an archive scan cannot retire any details.
    // Keep the live outcome and re-evaluate eligibility on the next attempt.
    if !resuming && eligible.is_empty() {
        return Ok(None);
    }
    // The next due time stays the first crossing after this pass, as before:
    // a run that crossed while the plan was worked on is reviewed with the
    // next one (the same rule already applied to the live archive's line).
    let mut check = ExpiryCheck::new(
        snapshot.head_raw.clone(),
        old.document["mac"].as_str(),
        &walked,
        held,
        now,
        options,
    );
    // Runs appended after the plan's head are not in its walk: their own
    // archive lines still end this review's validity.
    if let Some(due)=appended_tail.as_ref().and_then(|tail|tail.next_due(options.retain_ms,now)) {
        check.next_due=Some(check.next_due.map_or(due,|known|known.min(due)));
    }
    // 1.1.85.2 archive probe (Defect 4): the live pass settles `Savings` only when it
    // judged the saving zero or below its minimum (`compact.rs`, `!worth_it`), as the
    // in-memory pacing (`expiry_pacing::unchanged`) counts it. Only Savings(0) did here,
    // so such a journal never signed its completed review and restarted the whole
    // archive plan after every restart. The live pass's judgment is kept as it was.
    let live_settled=if let Some(saved)=&saved_plan {saved["liveSettled"]==true} else {
        matches!(&live,Some(super::expiry_pacing::LiveCheck::CostInfeasible|super::expiry_pacing::LiveCheck::Savings(_)))
    };
    check.live = live;
    {
        let mut previous = store.expiry_check.lock().map_err(|_| "expiry_pacing_poisoned")?;
        if let Some(cached) = previous
            .as_mut()
            .filter(|p| !resuming && !options.force && p.same_archive_inputs(&check, &walked, &eligible))
        {
            check.runs = std::mem::take(&mut cached.runs);
            *previous = Some(check);
            return Ok(None);
        }
    }
    let mut archived_runs:HashSet<String>=if resuming {serde_json::from_value(cursor["runs"].take()).map_err(|e|e.to_string())?} else {HashSet::new()};
    let passes = old.passes();
    if passes.is_empty() { return Ok(None); }
    let mut sources = Vec::new();
    if let Some(saved)=&mut saved_plan {
        let listed:Vec<(i64,usize,Value,u64,String)>=serde_json::from_value(saved["sources"].take()).map_err(|e|e.to_string())?;
        for (age,slot,index,len,id) in listed {
            let pass=passes.get(slot).ok_or("archive_checkpoint_invalid")?;
            let source_id=pass["id"].as_str().filter(|s|crate::projection::valid_id(s)).ok_or("archive_checkpoint_invalid")?;
            if !crate::projection::valid_id(&id) || index["passId"]!=source_id || index["sha256"]!=pass["archiveSha256"] {return Err("archive_checkpoint_invalid".into());}
            let path=contained(root,&archive::paths(root,source_id).archive)?;
            sources.push((age,slot,(path,index,len),id));
        }
    } else { for (slot, pass) in passes.iter().enumerate() {
        let source = expiry_policy::source_index(root, pass)?;
        let age = source.1["members"].as_array().ok_or("archive_members_invalid")?.iter()
            .filter_map(|m| m["runIds"].as_array()).flatten().filter_map(Value::as_str)
            .filter(|id| eligible.contains(*id)).filter_map(|id| walked.runs.get(id))
            .filter_map(|r| super::parse_iso(&r.last_ts)).min().unwrap_or(i64::MAX);
        let id = format!("{}Z-{}", swap::stamp(now), super::uuid8());
        let target = archive::paths(root, &id);
        if target.archive.try_exists().map_err(|e| e.to_string())? || target.index.try_exists().map_err(|e| e.to_string())? {
            return Err("archive_generation_exists".into());
        }
        sources.push((age, slot, source, id));
    } }
    sources.sort_by_key(|(age, slot, _, _)| (*age, *slot));
    let requested=if let Some(saved)=&saved_plan {saved["requested"].as_u64().ok_or("archive_checkpoint_invalid")?}
        else if forgotten.is_empty() {footprint(root)?.saturating_sub(options.threshold_bytes)}
        // Every removable line, a deleted chat's first: more than all archives hold.
        else {footprint(root)?.saturating_add(1)};
    if requested == 0 { return Ok(None); }
    // A v1 index does not encode the marginal gzip saving of each run.
    // Use the direct member route for oversized/sliced sources and whenever
    // there is only one eligible run. Existing small ambiguous v1 generations
    // can keep their exact chronological selection within bounded RAM.
    let gzip_total=sources.iter().fold(0u64,|sum,(_,_,(_,index,_),_)|sum.saturating_add(index["bytes"].as_u64().unwrap_or(0)));
    let direct=if let Some(saved)=&saved_plan {saved["singlePass"]==true} else {
        gzip_total>4*1024*1024 || eligible.len()<=1 ||
            sources.iter().any(|(_,_,(_,index,_),_)|index["bytes"].as_u64().is_some_and(|n|n>options.archive_slice_bytes))
    };
    check.direct_archive=direct;
    let source_versions=if direct && live_settled {
        sources.iter().map(|(_,slot,_,_)|{
            let id=passes[*slot]["id"].as_str()?;
            Some((id.to_owned(),format!("{:?}",versions(root,id)?)))
        }).collect::<Option<std::collections::BTreeMap<_,_>>>()
    } else {None};
    if let Some(plan)=saved_plan.as_ref().filter(|p|p.get("inputVersions").is_some_and(|v|!v.is_null())) {
        if plan["inputVersions"]!=json!(source_versions) {
            recover(store)?;
            return Ok(Some(("aborted","archive_checkpoint_source_changed")));
        }
    }
    let continuation=cursor.get("remainingRuns").is_some_and(Value::is_array);
    let scope:HashSet<String>=if let Some(remaining)=cursor.get("remainingRuns").filter(|v|v.is_array()) {
        let ids:HashSet<String>=serde_json::from_value(remaining.clone()).map_err(|_|"archive_checkpoint_invalid")?;
        if ids.is_empty() || !ids.is_subset(&eligible) {return Err("archive_checkpoint_invalid".into());}
        ids
    } else {eligible.clone()};
    let mut skipped:HashSet<String>=cursor.get("skippedRuns").map(|v|serde_json::from_value(v.clone()))
        .transpose().map_err(|_|"archive_checkpoint_invalid")?.unwrap_or_default();
    if !skipped.is_subset(&scope) {return Err("archive_checkpoint_invalid".into());}
    let order=super::expiry_stream::single_pass::Order::new(&walked,&scope,&sources,&passes,requested,direct)?;
    let direct_allowed=if !direct {HashSet::new()} else if let Some(saved)=saved_plan.as_ref().filter(|_|!continuation) {
        serde_json::from_value(saved["allowed"].clone()).map_err(|_|"archive_checkpoint_invalid")?
    } else {order.allowed.clone()};
    let selective=direct && !order.indexed.is_subset(&direct_allowed);
    // Older signed cursors tracked only a boolean. Preserve all still-possible
    // younger groups until their exact identities have been seen by this owner.
    if direct && cursor["unselected"]==true && cursor.get("skippedRuns").is_none() {
        skipped.extend(scope.difference(&direct_allowed).cloned());
    }
    let mut pairs = sources.iter().map(|(_, slot, _, id)| json!({"old":passes[*slot]["id"],"new":id}));
    let mut tx = pairs.next().ok_or("archive_generation_invalid")?;
    tx["ioBalance"] = json!(1);
    tx["priorLedger"] = json!(raw);
    tx["additional"] = json!(pairs.collect::<Vec<_>>());
    tx["logId"] = authority.manifest()["audit"]["logId"].clone();
    tx["mac"] = json!(authority.sign(DOMAIN, &tx));
    super::cost::archive_input(&sources,old.document["mac"].as_str().ok_or("archive_ledger_mac_invalid")?,!forgotten.is_empty())?;
    // Reserve exactly the bytes whose signed representation we persist.
    let receipt_line = persisted_json_line(&tx);
    let control_bytes = receipt_line.len() as u64;
    let rollback_reads = control_bytes + raw.len() as u64;
    super::cost::reserve_close(rollback_reads,0)?;
    if !resuming {
        super::cost::begin_expiry(root,&authority,&tx["mac"])?;
        write_durably(root, &root.join(RECEIPT), receipt_line.as_bytes())?;
    }
    else {
        let raw_tx=io_scope::read(&root.join(RECEIPT)).map_err(|e|e.to_string())?;
        if serde_json::from_slice::<Value>(&raw_tx).ok().as_ref()!=Some(&tx) {return Err("archive_checkpoint_intent_mismatch".into());}
    }
    drop(receipt_line);
    let fault = Fault::new(options.fault.clone());
    let mut durable_start=if resuming {Some(cursor.clone())} else {None};
    // One physical generation may straddle an older run in a different one.
    // Choose across the complete set of authenticated menus in that case.
    let mut prior_max = None;
    let overlap = !direct && sources.iter().any(|(_, _, (_, index, _), _)| {
        let mut high = prior_max;
        for id in index["members"].as_array().into_iter().flatten()
            .flat_map(|m| m["runIds"].as_array().into_iter().flatten())
            .filter_map(Value::as_str).filter(|id| eligible.contains(*id)) {
            let Some(ts) = walked.runs.get(id).and_then(|r| super::parse_iso(&r.last_ts)) else {continue};
            let age = (ts, id);
            if prior_max.is_some_and(|old| old >= age) {return true;}
            high = high.max(Some(age));
        }
        prior_max = high;
        false
    });
    let mut profiles=if overlap {
        let mut p:super::expiry_stream::Profiles=if resuming && !cursor["profiles"].is_null() {
            serde_json::from_value(cursor["profiles"].take()).map_err(|e|e.to_string())?
        } else {Default::default()};
        p.durable=sources.iter().any(|(_,_,(_,index,_),_)|index["bytes"].as_u64().is_some_and(|n|n>options.archive_slice_bytes)
            && index["members"].as_array().is_some_and(|ms|ms.len()>1));
        Some(p)
    } else {None};
    let verified=std::sync::Arc::new(std::sync::Mutex::new(VerifiedVersions::new()));
    let mut partial_space = false;
    let prepared = (|| -> CResult<_> {
        let mut seen:HashSet<u64>=if resuming {serde_json::from_value(cursor["seen"].take()).map_err(|e|e.to_string())?} else {HashSet::new()};
        let mut next_passes:Vec<Value>=if resuming {serde_json::from_value(cursor["passes"].take()).map_err(|e|e.to_string())?} else {passes.clone()};
        let mut affected:std::collections::BTreeSet<String>=if resuming {serde_json::from_value(cursor["affected"].take()).map_err(|e|e.to_string())?} else {Default::default()};
        let mut remaining=if resuming {cursor["remaining"].as_u64().ok_or("archive_checkpoint_invalid")?} else {requested};
        let first=if resuming {cursor["source"].as_u64().ok_or("archive_checkpoint_invalid")? as usize} else {0};
        if first>=sources.len() {return Err("archive_checkpoint_invalid".into());}
        for (i,(_, slot, source, id)) in sources.iter().enumerate().skip(first) {
            let pass = &passes[*slot];
            let required = pass["archiveBytes"].as_u64().ok_or("archive_generation_invalid")?.saturating_add(options.margin_bytes);
            let writable = resuming && i==first || available(root, options).is_none_or(|n| n>=required);
            let profile_in_ram=profiles.as_ref().is_some_and(|p|p.can_buffer(pass["archiveBytes"].as_u64().unwrap_or(u64::MAX)));
            if profiles.is_some() && !writable && !profile_in_ram {return Ok(Some(("refused","insufficient_space")));}
            if resuming && !(direct && i==first && cursor["member"]["cursor"]["member"].as_u64().unwrap_or(0)>0) {
                // Recreate only candidates of this signed intent which cannot be
                // referenced by the still-current original ledger.
                let target=archive::paths(root,id);
                for path in [target.archive,target.index] {
                    match io_scope::remove_file(contained(root,&path)?) {
                        Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(e)=>return Err(e.to_string()),
                    }
                }
            }
            let member=(resuming && i==first).then(||cursor["member"].take());
            let file=pass["archive"].as_str().ok_or("archive_generation_invalid")?;
            let intent=&tx["mac"];
            let from=member.as_ref().and_then(|m|m["cursor"]["member"].as_u64()).unwrap_or(0) as usize;
            let offset=member.as_ref().and_then(|m|m["cursor"]["offset"].as_u64()).unwrap_or(0);
            let bytes=source.1["bytes"].as_u64().ok_or("archive_size_invalid")?;
            let members=source.1["members"].as_array().ok_or("archive_members_invalid")?;
            let sliced=writable && remaining>0 && (member.is_some() || selective && (order.may_revisit || proof_stamp.is_some()) || bytes>options.archive_slice_bytes && members.len()>1);
            let mut original_prefix=Vec::new();
            if sliced {
                if direct && proof_stamp.is_some() && durable_start.is_none() && from==0 {
                    // These bytes are the beginning of the member about to be
                    // decoded. Use them once and pay the opening controls from
                    // genuine compressed input, without another live walk.
                    use std::io::Read;
                    let length=members.first().and_then(|m|m["bytes"].as_u64()).unwrap_or(0).min(64*1024);
                    io_scope::File::open(&source.0).map_err(|e|e.to_string())?.take(length)
                        .read_to_end(&mut original_prefix).map_err(|e|e.to_string())?;
                    if original_prefix.len() as u64!=length {return Err("archive_source_cursor_invalid".into());}
                }
                if durable_start.is_none() {
                    let saved:Vec<_>=sources.iter().map(|(age,slot,(_,index,len),id)|(age,slot,index,len,id)).collect();
                    checkpoint::write(root,checkpoint::PLAN,&json!({"intent":intent,"head":super::sha256_hex(snapshot.head_raw.as_bytes()),
                        "headRaw":snapshot.head_raw,
                        "manifest":super::sha256_hex(snapshot.manifest_raw.as_bytes()),"ledger":old.document["mac"],"policy":super::expiry_pacing::policy(options),
                        "eligible":eligible,"walked":if proof_stamp.is_some(){Value::Null}else{serde_json::to_value(&walked).map_err(|e|e.to_string())?},
                        "replayArchive":proof_stamp.is_some(),"replayStamp":proof_stamp.as_deref(),"sources":saved,"requested":requested,"plannedAt":planned_at,
                        "singlePass":direct,"allowed":direct_allowed,"liveSettled":live_settled,"inputVersions":source_versions}),&authority)?;
                    let mut budget=super::cost::frontier(old.document["mac"].as_str().unwrap(),file,0,id,0,"ready")?;
                    budget["tick"]=json!(0);
                    let initial=json!({"intent":intent,"source":i,"member":{"cursor":{"member":0,"offset":0,"records":0,"hash":null},
                        "scratch_bytes":0,"menus":[]},"profiles":profiles,"skippedRuns":skipped,"remainingRuns":continuation.then_some(&scope),"seen":seen,"runs":archived_runs,"passes":next_passes,"remaining":remaining,"affected":affected,"budget":budget});
                    super::cost::prepare_cursor(initial.clone(),&authority)?;
                    super::cost::seal(root,&Fault::default())?;
                    durable_start=Some(initial);
                    fault.at("expiry-initial-cursor")?;
                }
                if resuming && offset==0 {
                    let tmp=archive::paths(root,id).archive.with_extension("order.tmp");
                    if tmp.try_exists().map_err(|e|e.to_string())? {io_scope::remove_file(contained(root,&tmp)?).map_err(|e|e.to_string())?;}
                }
                let mut slice=0u64;
                let mut records=0u64;
                for m in members.iter().skip(from) {
                    let len=m["bytes"].as_u64().ok_or("archive_size_invalid")?;
                    if slice>0 && slice.saturating_add(len)>options.archive_slice_bytes {break;}
                    slice=slice.saturating_add(len);
                    records=records.saturating_add(m["records"].as_u64().ok_or("archive_size_invalid")?);
                }
                let cursor_len=super::file_size(&root.join(checkpoint::CURSOR));
                let mut rr=slice.saturating_add(rollback_reads).saturating_add(2048);
                if let Some(member) = member.as_ref().filter(|_| direct) {
                    rr = rr.saturating_add(super::expiry_stream::single_pass::readback_bytes(root, id, member)?);
                }
                let mut ww=slice.saturating_add(cursor_len.saturating_mul(2)).saturating_add(records.saturating_mul(1024)).saturating_add(2048);
                if offset.saturating_add(slice) == bytes && direct && i + 1 < sources.len() {
                    // This quantum closes only the current destination and
                    // saves the next source's cursor. It cannot publish yet.
                    ww = ww.saturating_add(source.2);
                } else if offset.saturating_add(slice) == bytes {
                    // Publication verifies every replacement, including ones
                    // completed in earlier quanta. Their sizes are already
                    // known. Bound the unfinished replacements by their sources.
                    let mut destination = 0u64;
                    for (_, slot, _, id) in &sources[..i] {
                        let pass = &next_passes[*slot];
                        if pass["id"].as_str() == Some(id.as_str()) {
                            let staged = archive::paths(root, id);
                            destination = destination
                                .saturating_add(super::file_size(&staged.archive))
                                .saturating_add(super::file_size(&staged.index));
                        }
                    }
                    for (_,_,(_,index,index_bytes),_) in &sources[i..] {
                        let n=index["bytes"].as_u64().ok_or("archive_size_invalid")?.saturating_add(*index_bytes);
                        destination=destination.saturating_add(n);
                        if !direct {
                            rr=rr.saturating_add(n.saturating_mul(2));
                            ww=ww.saturating_add(n);
                        }
                        // This window may finish staging another source.
                        rr=rr.saturating_add(n);
                        ww=ww.saturating_add(n);
                    }
                    let (r,w)=publication_budget(destination,rollback_reads,raw.len() as u64);
                    rr=rr.saturating_add(r);
                    ww=ww.saturating_add(w);
                }
                // A direct scan keeps a compact member frontier. Reserving a
                // kilobyte for every input row can consume the quantum before
                // the work ticket is written, even with ample room for the
                // actual checkpoint. Keep room for the current cursor here.
                // prepare_cursor reserves the exact signed successor before
                // seal can write it. The quantum and total caps still apply.
                let reopen_reserve = if offset.saturating_add(slice) < bytes {
                    cursor_len.saturating_add(records.saturating_mul(1024)).saturating_add(1024)
                } else {
                    cursor_len
                };
                let cursor_reserve = if direct { cursor_len } else { reopen_reserve };
                super::cost::reserve_close(rollback_reads, cursor_reserve)?;
                super::cost::start_quantum(
                    root, &authority, intent, file, offset, slice, rr, ww, reopen_reserve,
                )?;
            }
            let mut paused=None;
            let candidate=if direct {
                super::expiry_stream::single_pass::prepare(root,pass,id,planned_at,source,&walked,&scope,&direct_allowed,
                    &order,i,remaining,selective,&mut skipped,&mut archived_runs,&mut seen,writable && remaining>0,options.archive_slice_bytes,&original_prefix,member,&mut paused,&fault)?
            } else {
                super::expiry_stream::prepare(root, pass, id, planned_at, source, &walked, &eligible,
                    &mut archived_runs, &mut seen, remaining, writable || profile_in_ram, options.archive_slice_bytes, member, &mut paused, &fault, profiles.as_mut())?
            };
            if let Some(member)=paused {
                let offset=member["cursor"]["offset"].as_u64().ok_or("archive_checkpoint_invalid")?;
                let receipt=super::cost::frontier(old.document["mac"].as_str().unwrap(),file,offset,id,
                    member["scratch_bytes"].as_u64().unwrap_or(0),"prepared")?;
                super::cost::prepare_cursor(json!({"intent":intent,"source":i,"member":member,"profiles":profiles,"skippedRuns":skipped,"remainingRuns":continuation.then_some(&scope),"seen":seen,"runs":archived_runs,
                    "passes":next_passes,"remaining":remaining,"affected":affected,"budget":receipt}),&authority)?;
                return Ok(Some(("deferred","archive_checkpoint_saved")));
            }
            if let Some(candidate)=candidate {
                if !writable {
                    check.required_space = Some(required);
                    if affected.is_empty() { return Ok(Some(("refused", "insufficient_space"))); }
                    // Publish the already verified prefix. Remaining sources still go
                    // through identity verification, without staging younger groups.
                    partial_space = true;
                    remaining = 0;
                    continue;
                }
                #[cfg(test)]
                {
                    SELECTIONS.with_borrow_mut(|trace| {
                        if let Some(trace) = trace { trace.push((pass["id"].as_str().unwrap().into(), candidate.affected.clone())); }
                    });
                }
                affected.extend(candidate.affected.into_iter().map(|(run, _)| run));
                remaining = remaining.saturating_sub(candidate.saved);
                next_passes[*slot] = candidate.pass;
            }
            if durable_start.is_some() && i+1<sources.len() {
                let (_,slot,_,staged)=&sources[i+1];
                let source=passes[*slot]["archive"].as_str().ok_or("archive_generation_invalid")?;
                let budget=super::cost::frontier(old.document["mac"].as_str().unwrap(),source,0,staged,0,"prepared")?;
                super::cost::prepare_cursor(json!({"intent":intent,"source":i+1,"member":{"cursor":{"member":0,"offset":0,"records":0,"hash":null},
                    "scratch_bytes":0,"menus":[]},"profiles":profiles,"skippedRuns":skipped,"remainingRuns":continuation.then_some(&scope),"seen":seen,"runs":archived_runs,"passes":next_passes,"remaining":remaining,"affected":affected,"budget":budget}),&authority)?;
                return Ok(Some(("deferred","archive_checkpoint_saved")));
            }
        }
        if let Some(profiles)=profiles.take() {
            let (prepared,blocked)=profiles.publish_choices(root,&passes,&sources,planned_at,remaining,|pass|{
                let required=pass["archiveBytes"].as_u64().ok_or("archive_size_invalid")?.saturating_add(options.margin_bytes);
                Ok(available(root,options).is_none_or(|n|n>=required))
            })?;
            if blocked && prepared.is_empty() {return Ok(Some(("refused","insufficient_space")));}
            partial_space=blocked;
            for (slot,candidate) in prepared {
                #[cfg(test)]
                SELECTIONS.with_borrow_mut(|trace|if let Some(trace)=trace {
                    trace.push((passes[slot]["id"].as_str().unwrap().into(),candidate.affected.clone()));
                });
                affected.extend(candidate.affected.into_iter().map(|(run,_)|run));
                next_passes[slot]=candidate.pass;
            }
        }
        if affected.is_empty() {
            if direct && !skipped.is_empty() {
                if durable_start.is_none() {return Ok(Some(("refused","insufficient_space")));}
                if skipped.len()>=scope.len() || !skipped.is_subset(&scope) {return Err("archive_rank_frontier_invalid".into());}
                // The source, ledger, original coverage, I/O already issued and
                // any uncertainty remain in this signed job. Only the ranks
                // still carrying untried authenticated rows cross this boundary.
                let (_,slot,_,id)=&sources[0];
                let file=passes[*slot]["archive"].as_str().ok_or("archive_generation_invalid")?;
                let budget=super::cost::frontier(old.document["mac"].as_str().unwrap(),file,0,id,0,"next_age_prefix")?;
                super::cost::prepare_cursor(json!({"intent":tx["mac"],"source":0,"member":{"cursor":{"member":0,"offset":0,"records":0,"hash":null}},
                    "profiles":null,"remainingRuns":skipped,"skippedRuns":[],"seen":[],"runs":[],"passes":passes,
                    "remaining":requested,"affected":[],"budget":budget}),&authority)?;
                return Ok(Some(("deferred","archive_checkpoint_saved")));
            }
            return Ok(None);
        }
        let next = ledger::sign(&authority, old.line_count, old.rewritten_count, &old.bitmap, &old.digest, next_passes)?;
        let publish = ledger::serialize(&next);
        let changed_passes: Vec<_> = sources.iter().filter_map(|(_,slot,_,id)| {
            let pass = &next.document["passes"][*slot];
            (pass["id"].as_str() == Some(id.as_str())).then(|| pass.clone())
        }).collect();
        fault.at("expiry-prepared")?;
        let directory = root.to_owned();
        let head = snapshot.head_raw.clone();
        let manifest = snapshot.manifest_raw.clone();
        let expected = raw;
        let verified_bytes:u64=changed_passes.iter().map(|p|{
            let target=archive::paths(root,p["id"].as_str().unwrap());
            super::file_size(&target.archive)+super::file_size(&target.index)
        }).sum();
        let ledger_bytes=publish.len() as u64;
        let (close_read,close_write)=publication_budget(verified_bytes,control_bytes,ledger_bytes);
        let admission=super::cost::handle()?;
        admission.cover_publication(close_read,close_write)?;
        // A cold rollback authenticates all passes of the signed predecessor
        // before restoring its ledger. Count each predecessor pair once.
        let mut recovery_input=verified_bytes.saturating_add(control_bytes).saturating_add(ledger_bytes);
        for prior in &passes {
            let id=prior["id"].as_str().ok_or("archive_generation_invalid")?;
            let paths=archive::paths(root,id);
            recovery_input=recovery_input.saturating_add(prior["archiveBytes"].as_u64().ok_or("archive_size_invalid")?)
                .saturating_add(super::file_size(&paths.index));
        }
        #[cfg(test)]
        let admission_hook=options.fault.clone();
        let published_verified=verified.clone();
        let reason = io_scope::Scope::phase("publication",||store.compaction_exclusive(move |journal| -> CResult<_> {
            let _locks = journal_locks(&directory)?;
            let current = take_snapshot(&directory, journal.anchor_path())?;
            // Records the person added while this pass ran sit after `head`:
            // re-verify only them (never the covered range's bytes, which the
            // ledger and the archives already bind) and publish anyway.
            let extended = current.head_raw == head || current.anchor_raw == current.head_raw
                && appended_during_pass(&directory, &head, &current.head, &journal.record_verifier(), &admission)
                    .is_some_and(|tail| tail.runs.keys().all(|run| !affected.contains(run)));
            if proof_stamp.as_ref().is_some_and(|stamp|super::cost_pacing::debit_stamp(&directory).as_ref()!=Some(stamp))
                || !extended
                || current.anchor_raw != current.head_raw
                || current.manifest_raw != manifest
                || ledger::read_raw(&directory)?.as_ref() != Some(&expected)
                || directory
                    .join("events.transaction.json")
                    .try_exists()
                    .map_err(|e| e.to_string())?
                || !can_retire_archives(&directory)?
            {
                return Ok(Some("journal_changed"));
            }
            let mut guards = Vec::new();
            for run in &affected {
                for (dir, suffix) in [("leases", "lease"), ("worker-leases", "worker")] {
                    let path = contained(&directory, &directory.join(dir).join(format!("{run}.{suffix}.json.lock")))?;
                    match take_lock(path, Duration::ZERO, "run_held") {
                        Ok(lock) => guards.push(lock),
                        Err(e) if e == "run_held" => return Ok(Some("run_held")),
                        Err(e) => return Err(e),
                    }
                }
            }
            let held = plan::held_run_ids(&directory, now_ms())?;
            if affected.iter().any(|id| held.contains(id)) {
                return Ok(Some("run_held"));
            }
            for pass in &changed_passes {
                let id=pass["id"].as_str().ok_or("archive_generation_invalid")?;
                let before=versions(&directory,id);
                verify_destination(&directory,pass)?;
                if let Some(prior)=before.filter(|v|versions(&directory,id).as_ref()==Some(v)) {
                    published_verified.lock().map_err(|_|"archive_verification_poisoned")?.insert(id.to_owned(),prior);
                }
            }
            #[cfg(test)]
            if let Some(hook)=admission_hook {hook("expiry-destination-verified");}
            let (read,write)=publication_budget(0,control_bytes,ledger_bytes);
            admission.cover_publication(read,write)?;
            admission.arm_expiry_publication(recovery_input)?;
            write_durably(&directory, &directory.join(ledger::LEDGER), publish.as_bytes())?;
            Ok(None)
        }))??;
        if let Some(reason) = reason { return Ok(Some(("aborted", reason))); }
        #[cfg(test)]
        expiry_policy::metrics::record("ledger", 0, ledger_bytes, 1);
        fault.at("expiry-published")?;
        if resuming {
            let (_,slot,(_,index,_),id)=sources.iter().rev().find(|(_,slot,_,id)|next.document["passes"][*slot]["id"].as_str()==Some(id.as_str()))
                .ok_or("archive_checkpoint_invalid")?;
            super::cost::frontier(old.document["mac"].as_str().unwrap(),passes[*slot]["archive"].as_str().ok_or("archive_generation_invalid")?,
                index["bytes"].as_u64().ok_or("archive_size_invalid")?,id,next.document["passes"][*slot]["archiveBytes"].as_u64().unwrap_or(0),"published")?;
        }
        old = next;
        Ok(Some(("committed", "archive_details_expired")))
    })();
    if prepared.as_ref().is_ok_and(|p|*p==Some(("deferred","archive_checkpoint_saved"))) {return prepared;}
    if prepared.as_ref().is_err_and(|e|e.contains("compaction_io_budget_exhausted")) && durable_start.is_some() {
        // Preserve the last signed boundary and its reservation. The next
        // owner can settle interrupted I/O without accepting a partial member.
        return Ok(Some(("deferred","archive_checkpoint_budget_exhausted")));
    }
    // For a completed no-saving scan install the decision before retiring the
    // signed intent. Interrupted recovery then only settles that same intent.
    let reviewable=direct && live_settled && source_versions.is_some() && !partial_space && check.required_space.is_none();
    let fully_reviewed=reviewable && skipped.is_empty();
    if fully_reviewed && matches!(&prepared,Ok(None)) {
        super::cost_pacing::finish_review(store,options,check.next_due.unwrap_or(i64::MAX),
            &snapshot.head,old.document["mac"].as_str().ok_or("archive_ledger_mac_invalid")?,&check.held,source_versions.as_ref().unwrap().clone())?;
    }
    if !fault.killed() {
        let verified=verified.lock().map_err(|_|"archive_verification_poisoned")?;
        io_scope::Scope::phase("recovery", || recover_verified(store,Some(&verified)))?;
    }
    let status = prepared?;
    if partial_space {
        *store.expiry_check.lock().map_err(|_| "expiry_pacing_poisoned")? = None;
        return Ok(status);
    }
    if fully_reviewed && status==Some(("committed","archive_details_expired")) && footprint(root)?>options.threshold_bytes {
        let known=verified.lock().map_err(|_|"archive_verification_poisoned")?;
        let expected=old.document["passes"].as_array().ok_or("archive_generation_invalid")?.iter().map(|p| {
            let id=p["id"].as_str()?;
            let stamp=known.get(id).map(|v|format!("{v:?}"))
                .or_else(||source_versions.as_ref()?.get(id).cloned())?;
            Some((id.to_owned(),stamp))
        }).collect::<Option<std::collections::BTreeMap<_,_>>>();
        if let Some(expected)=expected {
            super::cost_pacing::finish_review(store,options,check.next_due.unwrap_or(i64::MAX),
                &snapshot.head,old.document["mac"].as_str().ok_or("archive_ledger_mac_invalid")?,&check.held,expected)?;
        }
    }
    if direct && !skipped.is_empty() && status.is_some() {
        *store.expiry_check.lock().map_err(|_|"expiry_pacing_poisoned")?=None;
        return Ok(status);
    }
    check.remember(old.document["mac"].as_str().unwrap(), archived_runs, &walked, &eligible);
    *store.expiry_check.lock().map_err(|_| "expiry_pacing_poisoned")? = Some(check);
    Ok(status)
}

#[cfg(test)]
thread_local! { pub(super) static REWRITES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) }; }

#[cfg(test)]
thread_local! { static SELECTIONS: std::cell::RefCell<Option<Vec<(String, Vec<(String, Vec<u64>)>)>>> = const { std::cell::RefCell::new(None) }; }

#[cfg(test)]
fn replace(root: &Path, previous: &Value, id: &str, groups: &[(String, Vec<u64>)], now: i64) -> CResult<Value> {
    let paths = archive::paths(root, id);
    let mut writer = archive::ArchiveWriter::create(root, &paths.archive, id, &paths.relative)?;
    #[cfg(test)]
    {
        REWRITES.with(|n| n.set(n.get() + 1));
        SELECTIONS.with_borrow_mut(|trace| {
            if let Some(trace) = trace { trace.push((previous["id"].as_str().unwrap().to_owned(), groups.to_vec())); }
        });
    }
    let mut remove: HashMap<&str, HashSet<u64>> = groups.iter()
        .map(|(run, seqs)| (run.as_str(), seqs.iter().copied().collect())).collect();
    expiry_policy::visit(root, previous, |h, raw| {
        if remove.get_mut(h["r"].as_str().unwrap()).is_some_and(|seqs| seqs.remove(&h["s"].as_u64().unwrap())) {
            return Ok(());
        }
        writer.add(archive::ArchiveRecord {
            line: h["n"].as_u64().unwrap(),
            run_id: h["r"].as_str().unwrap(),
            seq: &h["s"],
            original_hash: h["h"].as_str().unwrap(),
            masked: h["m"] == 1,
            text: raw,
        })
    })?;
    if remove.values().any(|seqs| !seqs.is_empty()) {
        return Err("expiry_record_missing".into());
    }
    let index = writer.finish()?;
    let raw = format!("{}\n", persisted_json_line(&index));
    if raw.len() as u64 > ledger::MAX_LEDGER_BYTES {
        return Err("archive_index_size_limit".into());
    }
    write_durably(root, &paths.index, raw.as_bytes())?;
    #[cfg(test)]
    expiry_policy::metrics::record(id, 0, index["bytes"].as_u64().unwrap() + raw.len() as u64, 0);
    let mut markers = previous.get("expiredDetails").cloned().unwrap_or_else(|| json!({}));
    let by_run = markers.as_object_mut().ok_or("expiry_markers_invalid")?;
    for (run, seqs) in groups {
        let list = by_run.entry(run.as_str()).or_insert_with(|| json!([]));
        list.as_array_mut().ok_or("expiry_markers_invalid")?.extend(seqs.iter().map(|seq| json!(seq)));
    }
    let pass = json!({"id":id,"createdAt":super::iso(now),"archive":paths.relative,"archiveSha256":index["sha256"],
        "archiveBytes":index["bytes"],"records":index["records"],"indexSha256":sha256_hex(raw.as_bytes()),"expiredDetails":markers});
    expiry_policy::visit(root, &pass, |_, _| Ok(()))?;
    Ok(pass)
}

#[test]
fn m10_rewriting_mixed_v1_members_preserves_legacy_wire_bytes() {
    use crate::projection_legacy_strings::{StringTable, WireEvent};
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = dir.path();
    let paths = archive::paths(root, "legacy");
    let mut writer = archive::ArchiveWriter::create(root, &paths.archive, "legacy", &paths.relative).unwrap();
    let legacy = r#"{"runId":"r","seq":2,"kind":"tool.stdout","payload":{"chunk":"before\ud800after"}}"#;
    for (seq, raw) in [(1, r#"{"runId":"r","seq":1,"kind":"tool.stderr","payload":{"chunk":"duplicate"}}"#), (2, legacy)] {
        writer.add(archive::ArchiveRecord {
            line: seq, run_id: "r", seq: &json!(seq),
            original_hash: &format!("sha256:{}", sha256_hex(raw.as_bytes())), masked: false, text: raw,
        }).unwrap();
    }
    let index = writer.finish().unwrap();
    fs::write(paths.index, serde_json::to_vec(&index).unwrap()).unwrap();
    let pass = json!({"id":"legacy","archive":paths.relative,"archiveBytes":index["bytes"],"archiveSha256":index["sha256"],"records":2});
    let replacement = replace(root, &pass, "replacement", &[("r".into(), vec![1])], 0).unwrap();
    assert_eq!(replacement["records"], 1);
    expiry_policy::visit(root, &replacement, |_, raw| {
        assert_eq!(raw.as_bytes(), legacy.as_bytes());
        let mut table = StringTable::default();
        let value = table.decode(raw).unwrap();
        assert_eq!(WireEvent::new(value, table.snapshot()).json_stringify(), legacy);
        Ok(())
    }).unwrap();
}

#[test]
fn m12_authenticating_an_archive_reads_its_index_and_gzip_once() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = dir.path();
    let id = "single-visit";
    let paths = archive::paths(root, id);
    let mut writer = archive::ArchiveWriter::create(root, &paths.archive, id, &paths.relative).unwrap();
    let raw = r#"{"runId":"r","seq":1,"kind":"tool.stdout","payload":{"chunk":"preserve me"}}"#;
    writer.add(archive::ArchiveRecord {
        line: 1, run_id: "r", seq: &json!(1), original_hash: &format!("sha256:{}", sha256_hex(raw.as_bytes())),
        masked: false, text: raw,
    }).unwrap();
    let index = writer.finish().unwrap();
    let index_bytes = serde_json::to_vec(&index).unwrap();
    fs::write(&paths.index, &index_bytes).unwrap();
    let pass = json!({"id":id,"archive":paths.relative,"archiveBytes":index["bytes"],"archiveSha256":index["sha256"],"records":1});
    expiry_policy::metrics::GENERATIONS.with_borrow_mut(|g| g.clear());
    expiry_policy::visit(root, &pass, |_, line| { assert_eq!(line, raw); Ok(()) }).unwrap();
    let measured = expiry_policy::metrics::GENERATIONS.with_borrow(|g| g[id].read);
    let unique = super::file_size(&paths.archive) + index_bytes.len() as u64;
    println!("m12_verified_visit unique={unique} read={measured}");
    assert_eq!(measured, unique, "authenticate the bytes being decoded, in one source read");
    // gzip mtime is outside the deflated payload: the records still decode, but the signed digest must fail.
    let mut different = fs::read(&paths.archive).unwrap();
    different[4] ^= 1;
    fs::write(&paths.archive, different).unwrap();
    assert!(expiry_policy::visit(root, &pass, |_, _| Ok(())).is_err());
}

#[test]
fn m10_unprofitable_batch_cannot_hide_a_profitable_older_prefix() {
    exercise_prefixes(&[("many_identical_details", 1, 32, 3), ("two_groups", 1, 1, 1), ("six_groups", 5, 1, 2)]);
}

#[test]
fn m10_later_profitable_group_and_small_deficit() {
    exercise_prefixes(&[("inverse_small", 1, 1, 3), ("inverse_large", 1, 1, 3)]);
}

#[test]
fn m10_small_deficit_publishes_a_sufficient_prefix_once() {
    exercise_prefixes(&[("small_first_suffices", 1, 1, 8), ("small_extension_loses", 1, 1, 3), ("small_two_profitable", 1, 1, 8)]);
}

#[cfg(test)]
pub(super) fn seed_command(store: &RuntimeStore, id: &str, at: &str, copies: u64, body: &str) {
    seed_command_text(store,id,at,copies,body,"keep this","unique message","kept result");
}

#[cfg(test)]
fn seed_command_text(store:&RuntimeStore,id:&str,at:&str,copies:u64,body:&str,prompt:&str,message:&str,result_text:&str) {
    let tool = json!({"toolCallId":"t","capabilityId":"shell.run","providerId":"fixture"});
    let mut req = tool.clone();
    req["input"]=json!({"prompt":prompt}); req["cancelPolicy"]=json!("reversible");
    let append = |kind, payload| { store.append(id, kind, &payload, at).unwrap(); };
    append("run.started",json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}));
    append("tool.requested",req); append("tool.started",tool.clone());
    let mut out = tool.clone(); out["chunk"]=json!(body);
    for _ in 0..copies { append("tool.stderr",out.clone()); }
    let mut retained = tool.clone(); retained["chunk"]=json!(format!(r#"{{"type":"assistant","text":{}}}"#,json!(message)));
    append("tool.stdout",retained);
    let mut result = tool; result["output"]=json!({"stderr":body,"assistantMessage":result_text});
    append("tool.resolved",result);
    append("run.finished",json!({"summary":"finished"}));
}

#[cfg(test)]
fn exercise_prefixes(cases: &[(&str, usize, u64, usize)]) {
    use super::expiry_pacing_tests::{attempt_at_budget, paced_store};
    let now = super::parse_iso("2026-01-10T00:00:00Z").unwrap();
    let mut missed = 0;
    for &(label, tails, repeated, noise) in cases {
        let inverse = label.starts_with("inverse_");
        let small_two = matches!(label, "small_two_profitable" | "small_first_suffices");
        let (dir, store) = paced_store();
        let root = store.journal_root();
        let mut groups = Vec::new();
        let mut histories = Vec::new();
        for n in 0..=tails {
            let (id, at, copies, body) = if n == 0 {
                let body: String = (0..noise).map(|k| sha256_hex(format!("noise-{k}").as_bytes())).collect();
                ("oldest".to_owned(), if inverse { "2026-01-02T00:00:00Z" } else { "2026-01-01T00:00:00Z" }, 1, body)
            } else if small_two {
                let body: String = (0..noise).map(|k| sha256_hex(format!("second-noise-{k}").as_bytes())).collect();
                ("later".to_owned(), "2026-01-02T00:00:00Z", 1, body)
            } else {
                (format!("{}-{}", "z".repeat(155), n), if inverse { "2026-01-01T00:00:00Z" } else { "2026-01-02T00:00:00Z" }, repeated, "x".repeat(64))
            };
            seed_command(&store, &id, at, copies, &body);
            histories.push(store.read_run_full(&id).unwrap());
            groups.push((id, (4..4+copies).collect::<Vec<u64>>()));
        }
        assert_eq!(store.compact_journal(CompactionOptions { force:true, now_ms:Some(now), ..Default::default() }).unwrap().reason,"archived");
        let source = ledger::read_raw(root).unwrap().unwrap();
        let signer = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
        let old = ledger::parse(&source,&signer).unwrap();
        assert_eq!(old.passes().len(),1);
        let original = &old.document["passes"][0];
        let id = original["id"].as_str().unwrap();
        let paths = archive::paths(root,id);
        let scratch = dir.path().join("scratch");
        fs::create_dir_all(scratch.join("archive")).unwrap();
        let scratch_paths = archive::paths(&scratch,id);
        fs::copy(&paths.archive,&scratch_paths.archive).unwrap();
        fs::copy(&paths.index,&scratch_paths.index).unwrap();
        let gross = |paths: &archive::ArchivePaths, ledger_bytes: usize| -> i64 {
            (super::file_size(&paths.archive) + super::file_size(&paths.index) + ledger_bytes as u64) as i64
        };
        let before = gross(&paths,source.len());
        let gain = |selection: &[(String, Vec<u64>)], tag: usize| {
            let new_id = format!("{}Z-{:08x}", swap::stamp(now), tag);
            let replacement = replace(&scratch,original,&new_id,selection,now).unwrap();
            let ledger = ledger::sign(&signer,old.line_count,old.rewritten_count,&old.bitmap,&old.digest,vec![replacement]).unwrap();
            before - gross(&archive::paths(&scratch,&new_id),ledger::serialize(&ledger).len())
        };
        let prefix = gain(&groups[..1], 1);
        let batch = gain(&groups, 2);
        let second = gain(&groups[1..2], 3);
        let starting = super::journal_bytes(root).unwrap();
        let target = if label == "inverse_small" || label == "small_first_suffices" { starting - 15 }
            else if label == "small_extension_loses" { starting - (prefix as u64 + 100) }
            else if small_two { starting - ((prefix + batch) / 2) as u64 }
            else { 1 };
        SELECTIONS.with_borrow_mut(|trace| *trace = Some(Vec::new()));
        expiry_policy::metrics::GENERATIONS.with_borrow_mut(|g| g.clear());
        let (log,_,rewrites) = attempt_at_budget(&store,now,u64::MAX,label,target);
        let (publications, read, written) = expiry_policy::metrics::GENERATIONS.with_borrow(|g| g.values().fold(
            (0u32, 0u64, 0u64), |(p, r, w), v| (p + v.publications, r + v.read, w + v.written)
        ));
        let trace = SELECTIONS.with_borrow_mut(Option::take).unwrap();
        let duplicate = trace.len() - trace.iter().collect::<HashSet<_>>().len();
        let markers: Value = serde_json::from_str(&ledger::read_raw(root).unwrap().unwrap()).unwrap();
        let retired = markers["passes"][0]["expiredDetails"].get("oldest").is_some();
        println!("prefix_witness={label} runs={} tail_details={repeated} prefix_net={prefix} batch_net={batch} oldest_retired={retired} reason={}",groups.len(),log["reason"]);
        if inverse || small_two || label == "small_extension_loses" {
            let earlier_gain = if inverse {second} else {prefix};
            let later_gain = if inverse {prefix} else {second};
            let markers = &markers["passes"][0]["expiredDetails"];
            let other_retired = markers.get(&groups[1].0).is_some();
            let after = log["totalAfterBytes"].as_u64().unwrap();
            println!("order_witness={label} older_net={earlier_gain} later_net={later_gain} both_net={batch} before={starting} budget={target} after={after} rewrites={rewrites} publications={publications} duplicate_trials={duplicate} older_retired={} later_retired={}",
                if inverse { other_retired } else { retired }, if inverse { retired } else { other_retired });
            println!("selection_cost={label} archive_read={read} archive_written={written} prepares={rewrites} publications={publications}");
            if inverse {
                assert!(earlier_gain <= 0 && batch <= 0 && later_gain > 15, "measured witness geometry");
                if !retired || other_retired || label == "inverse_small" && after > target || duplicate > 0 { missed += 1; }
            } else if label == "small_first_suffices" {
                assert!(prefix >= (starting - target) as i64 && retired && !other_retired && after <= target);
                assert_eq!((rewrites, publications), (1, 1));
            } else if label == "small_extension_loses" {
                assert!(prefix > 0 && batch < 0 && retired && !other_retired && after < starting);
                assert_eq!(publications, 1);
            } else {
                assert!(0 < prefix && prefix < (starting - target) as i64 && ((starting - target) as i64) < batch);
                assert!(retired && other_retired && after <= target);
            }
        }
        let config = crate::JournalConfig { root_dir:root.to_owned(), owner_id:"fixture".into(), external_key:None,
            created_at:"2026-01-01T00:00:00Z".into() };
        let compare = |s: &RuntimeStore| {
            for ((id, _), before) in groups.iter().zip(&histories) {
                let after = s.read_run_full(id).unwrap();
                assert_eq!(&after[..3], &before[..3]);
                assert_eq!(&after[after.len()-3..], &before[before.len()-3..]);
                for event in &before[3..before.len()-3] {
                    let seq = event["seq"].as_u64().unwrap();
                    let expired = markers["passes"][0]["expiredDetails"][id].as_array()
                        .is_some_and(|marked| marked.contains(&json!(seq)));
                    let restored = &after[(seq - 1) as usize];
                    if expired { assert_eq!(restored["payload"]["chunk"], ""); }
                    else { assert_eq!(restored, event); }
                }
            }
        };
        compare(&store);
        drop(store);
        compare(&RuntimeStore::open(config).unwrap());
        match label {
            "small_two_profitable" => assert_eq!(publications, 1, "the oldest covering prefix must publish once"),
            "six_groups" => assert!(prefix > 0 && batch < 0, "fixture must expose a profitable older prefix"),
            "many_identical_details" => assert!(batch > 0 && retired),
            _ => {}
        }
        if prefix > 0 && !retired { missed += 1; }
    }
    assert_eq!(missed,0,"a measured older prefix could have been published");
}

#[cfg(test)]
#[path = "expiry_boundary_tests.rs"]
mod boundary_tests;

#[cfg(test)]
#[path = "expiry_stream_tests.rs"]
pub(crate) mod stream_tests;
