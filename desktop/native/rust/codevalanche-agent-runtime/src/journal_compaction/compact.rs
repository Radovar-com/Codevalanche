//! `runCodevalancheAgentJournalCompaction`, step by step, for the journal this
//! process owns. See the module comment for the order and why it is safe.
use codevalanche_fs_journal::io_scope;
use super::{
    archive, expiry_pacing::LiveCheck, file_size, iso, journal_locks,
    ledger::{self, Ledger},
    now_ms, plan, sha256_hex,
    swap::{self, Snapshot, Transaction},
    take_lock, uuid8, write_durably, CResult, CompactionOptions, CompactionResult, Fault, JOURNAL_BUSY,
};
use crate::store::{Published, RuntimeStore, Swapped, VerifiedSwap, CHECK_CANCELLED};
use codevalanche_agent_durable_writer::{persisted_json_line, FileVersion, Journal, RecordVerifier};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const SUFFIX_LIMIT: u64 = 64 * 1024 * 1024;

/// Errors are what Node's pass throws; every planned outcome is a result.
pub fn compact(store: &RuntimeStore, options: CompactionOptions) -> CResult<CompactionResult> {
    let cost=super::cost::Cost::begin(store.journal_root()).map_err(|e|e.to_string())?;
    let result=cost.run(||compact_measured(store, options, cost.before_bytes))?;
    super::forget::after_pass(store)?;
    Ok(result)
}

pub(super) fn compact_measured(store: &RuntimeStore, options: CompactionOptions, total: u64) -> CResult<CompactionResult> {
    compact_with_held_commit(store, options, total, FinalInventory::Direct, || {})
}

pub(super) enum FinalInventory {
    Direct,
    ScheduledReceipt,
}

// A scheduled ledger refresh does measured work. When this generation
// carries a live debit, finish that work before sealing its signed totals.
pub(super) fn compact_with_held_commit(
    store: &RuntimeStore, options: CompactionOptions, total: u64, inventory: FinalInventory, on_held_commit: impl FnOnce(),
) -> CResult<CompactionResult> {
    let result = compact_measured_inner(store, options, total, inventory, on_held_commit)?;
    super::forget::note_pass(store.journal_root(), &result);
    Ok(result)
}

fn compact_measured_inner(store: &RuntimeStore, mut options: CompactionOptions, total: u64, inventory: FinalInventory, on_held_commit: impl FnOnce()) -> CResult<CompactionResult> {
    let started = Instant::now();
    let now = options.now_ms.unwrap_or_else(now_ms);
    let root = store.journal_root().to_owned();
    let live_bytes = file_size(&root.join("events.jsonl")).saturating_add(file_size(&root.join("events.audit.jsonl")));
    options.retain_ms = options.effective_retain_ms(live_bytes);
    let result = CompactionResult::new(file_size(&root.join("events.jsonl")), total, options.threshold_bytes);
    let finish = |mut result: CompactionResult, outcome: &'static str, reason: &str| {
        result.outcome = outcome;
        result.reason = reason.to_owned();
        result.duration_ms = started.elapsed().as_millis() as u64;
        result
    };
    if !root.join("manifest.json").exists() {
        return Ok(finish(result, "skipped", "no_journal"));
    }
    let pending = root.join(super::expiry::RECEIPT).try_exists().map_err(|e| e.to_string())?;
    // A deleted chat's runs still hold text: no size or pacing rule waits.
    let forgetting = super::forget::force_hint(&root);
    let forced = options.force || forgetting;
    if !pending && !forced && total < options.threshold_bytes {
        return Ok(finish(result, "skipped", "below_threshold"));
    }
    if pending {
        let signer=store.compaction_exclusive(|j|j.record_verifier())?;
        if let Err(e)=super::cost::bootstrap_resume(&root,&signer) {
            if e=="already_running" {return Ok(finish(result,"skipped","already_running"));}
            return Err(e);
        }
    } else if let Ok(head)=store.last_committed_head() {
        super::cost::start_live(head.document())?;
    }
    let _live_owner=if pending {None} else {
        match super::cost_pacing::own_live(&root) {
            Ok(owner)=>Some(owner),
            Err(e) if e=="already_running"=>return Ok(finish(result,"skipped","already_running")),
            Err(e)=>return Err(e),
        }
    };
    if !pending && root.join(swap::BACKUPS_DIR).exists() {
        let signer=store.compaction_exclusive(|j|j.record_verifier())?;
        super::backup_recovery::recover(&root,&signer)?;
    }
    // Delete chat (forget.rs): the person asked for it; an earlier pass's
    // spent allowance or read hold does not make it wait. It starts afresh.
    let (inherited, held_route) = if pending || forgetting {
        (None, None)
    } else {
        let markers = super::cost_pacing::live_markers(&root)?;
        let inherited = super::cost_pacing::inherit_debit(store, markers.debits)?;
        if !forced && super::cost_pacing::reviewed(store, &options, now, markers.reviews)? {
            return Ok(finish(result, "skipped", "over_budget_nothing_more_allowed"));
        }
        (inherited, super::cost_pacing::read_hold(store, now, &options, markers.holds)?)
    };
    let active_hold=held_route.is_some();
    if held_route==Some(true) || active_hold && !root.join(ledger::LEDGER).exists() {
        return Ok(finish(result,"deferred","read_budget_infeasible"));
    }
    let independent=if inherited==Some(false) && root.join(ledger::LEDGER).exists() {
        super::cost_pacing::debit_stamp(&root).and_then(|stamp|store.archive_facts(&stamp))
    } else {None};
    if independent.is_some() {
        super::cost::start_independent_archive()?;
    } else if inherited==Some(false) {
        return Ok(finish(result,"deferred","read_budget_infeasible"));
    }
    let inherited_reservation = if inherited==Some(true) {
        let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
        let signer=store.compaction_exclusive(|j|j.record_verifier())?;
        // Charge the whole remaining allowance before the second walk.
        // Another interruption can never issue a third attempt.
        Some(super::cost_pacing::write_debit(&root,&signer,&head,true,false)?)
    } else { None };
    if !pending && !forced && inherited.is_none() && super::cost_pacing::unchanged(store, now, &options)? {
        return Ok(finish(result, "deferred", "write_budget_infeasible"));
    }
    let unchanged = if !pending && inherited.is_none() && !forced {
        super::expiry_pacing::unchanged(store, &options, now, total)?
    } else { None };
    if unchanged == Some(true) {
        return Ok(finish(result, "skipped", "archive_eligibility_unchanged"));
    }
    if let Some((checked_at, bytes, outcome, reason)) = (!pending && inherited.is_none()).then(||plan::read_state(&root)).flatten() {
        // A refusal for lack of disk space is retried on the next pass: freed space must not wait 24 h.
        if unchanged.is_none() && !root.join(ledger::LEDGER).exists() && !pending && !forced
            && outcome != "committed"
            && reason != "insufficient_space"
            && (total as f64 - bytes) < options.recheck_growth_bytes as f64
            && (now as f64 - checked_at) < options.recheck_after_ms as f64
        {
            return Ok(finish(result, "skipped", "recently_checked"));
        }
    }
    // One compaction per journal at a time, whichever process asks.
    let lock = match take_lock(root.join(swap::COMPACTION_LOCK), Duration::from_millis(250), "already_running") {
        Ok(lock) => lock,
        Err(reason) if reason == "already_running" => return Ok(finish(result, "skipped", "already_running")),
        Err(e) if pending && e.contains("compaction_io_budget_exhausted")=>
            return Ok(finish(result,"deferred","archive_checkpoint_budget_exhausted")),
        Err(error) => return Err(error),
    };
    if root.join(super::expiry::RECEIPT).try_exists().map_err(|e|e.to_string())? != pending {
        return Ok(finish(result,"deferred","archive_pending_changed"));
    }
    if pending {
        let direct=super::cost::legacy_resume()? || super::cost::publishing()?
            || super::cost::unpublished_recovery()?.is_some()
            || !root.join(super::expiry_checkpoint::CURSOR).try_exists().map_err(|e|e.to_string())?;
        let outcome=if direct {
            io_scope::Scope::phase("recovery",||super::expiry::recover(store)).map(|()|Some(("committed","archive_generation_recovered")))
        } else {
            io_scope::Scope::phase("resume",||super::expiry::expire(store,&options,now,None,None,true))
        };
        let (status,reason)=match outcome {
            Ok(value)=>value.unwrap_or(("skipped","nothing_to_archive")),
            Err(e) if e.contains("compaction_io_budget_exhausted")=>("deferred","archive_checkpoint_budget_exhausted"),
            Err(e)=>return Err(e),
        };
        if matches!(reason,"archive_checkpoint_saved"|"archive_checkpoint_waiting_for_space") {
            lock.finish_with(||super::cost::seal(&root,&Fault::new(options.fault.clone())))?;
        } else {drop(lock);}
        let mut result=result;
        if matches!(inventory, FinalInventory::Direct) {
            result.total_after_bytes=super::journal_bytes(&root).map_err(|e|e.to_string())?;
        }
        return Ok(finish(result,status,reason));
    }
    // Install a worst-case reservation under the sole owner before the first
    // source walk. A crash before readback or its error handler cannot issue
    // another allowance. Completed work retires it after the final lock read.
    let opening_reservation=if !active_hold && inherited.is_none() && store.last_committed_head().is_ok() {
        Some(super::cost_pacing::reserve_first_walk(store)?)
    } else {None};
    if opening_reservation.is_some(){Fault::new(options.fault.clone()).at("live-first-walk-reserved")?;}
    let mut settled_live = None;
    let live=if active_hold || independent.is_some() {
        Ok((result.clone(),"deferred","read_budget_infeasible".into()))
    } else {
        super::cost_pacing::retire_holds(&root,None)?;
        locked(store,&options,now,&root,result.clone(),&mut settled_live,opening_reservation.as_deref())
    };
    let (mut result, mut outcome, mut reason) = match live {
        Ok(outcome) => outcome,
        Err(reason) if reason == JOURNAL_BUSY => (result, "aborted", "journal_busy".into()),
        Err(error) => return Err(error),
    };
    // A pass that just rewrote the live journal for a deleted chat spent its
    // I/O allowance there; the archives follow on the next pass, with its own.
    let forget_next = reason == "archived" && super::forget::pending_hint(&root);
    // Ș1: the same for a live pass that spent beyond the archive phase's own
    // budget; the archives never inherit the wider live allowance.
    let forget_next = forget_next || super::cost::spent_beyond_archive_start()?;
    if !forget_next && matches!(reason.as_str(), "archived" | "nothing_to_archive" | "insufficient_savings" | "run_held" | "insufficient_space" | "write_budget_infeasible" | "read_budget_infeasible") {
        if let Some((status, why)) = io_scope::Scope::phase("archive", || super::expiry::expire(store, &options, now, settled_live, independent, false))? {
            if reason=="read_budget_infeasible" && status=="committed" && why=="archive_details_expired" {
                let settled=store.expiry_check.lock().map_err(|_|"expiry_pacing_poisoned")?.as_ref()
                    .filter(|check|!check.direct_archive && check.required_space.is_none()).map(|check|check.next_due.unwrap_or(i64::MAX));
                if let Some(due)=settled {super::cost_pacing::settle_archive(store,now,&options,due)?;}
            }
            if status == "committed" || why=="archive_checkpoint_saved" || outcome != "committed" {
                outcome = status;
                reason = why.into();
            }
            if result.archive_path.as_ref().is_some_and(|path| !path.is_file()) {
                result.archive_path = None;
                result.archive_bytes = None;
            }
            result = plan::record_state(&root, now, with(result, outcome, &reason));
        }
    }
    if reason=="archive_checkpoint_saved" {
        lock.finish_with(||super::cost::seal(&root,&Fault::new(options.fault.clone())))?;
    } else if super::cost::held_live_job()? {
        if outcome == "committed" && reason == "archive_details_expired" {
            on_held_commit();
        }
        let head=store.last_committed_head().map_err(|e|e.message)?.document().clone();
        let signer=store.compaction_exclusive(|j|j.record_verifier())?;
        if super::cost::held_generation()?.as_deref()==head["mac"].as_str() {
            lock.finish_with(||super::cost_pacing::write_debit(&root,&signer,&head,false,false).map(|_| ()))?;
        } else {drop(lock);}
    } else {drop(lock);}
    let finished = if !super::cost::held_live_job()? {
        opening_reservation
    } else if result.backup_removed && super::cost::replay_prepared()? {
        inherited_reservation
    } else { None };
    if let Some(path) = finished.filter(|p| p.exists()) {
        io_scope::remove_file(path).map_err(|e| e.to_string())?;
        codevalanche_fs_journal::atomic::sync_dir(&root).map_err(|e| e.to_string())?;
        // A post-swap verification can populate the recovery index while the
        // opening reservation is still visible. Retire only the completed
        // index, under the live owner, after confirming no other debit exists.
        if super::cost_pacing::debit_files(&root).is_ok_and(|files| files.is_empty()) {
            store.release_archive_facts();
        }
    }
    if matches!(inventory, FinalInventory::Direct) {
        result.total_after_bytes = super::journal_bytes(&root)
            .map_err(|e| format!("journal_size_after_{outcome}:{reason}:{e}"))?;
    }
    Ok(finish(result, outcome, &reason))
}

pub(super) fn minimum_savings(options: &CompactionOptions, total: u64, events_bytes: u64) -> u64 {
    let batch = (options.min_archivable_bytes as f64).max(events_bytes as f64 * options.min_archivable_fraction);
    let to_budget = total.saturating_sub(options.threshold_bytes).saturating_add(1).min(events_bytes);
    batch.min(to_budget as f64).ceil() as u64
}

type Outcome = (CompactionResult, &'static str, String);

pub(super) fn take_snapshot(root: &Path, anchor: &Path) -> CResult<Snapshot> {
    let read = |path: &Path| io_scope::read_to_string(path).map_err(|_| "codevalanche_agent_journal_compaction_head_missing".to_owned());
    let head_raw = read(&root.join("events.head.json"))?;
    let head = serde_json::from_str(&head_raw).map_err(|_| "codevalanche_agent_journal_compaction_head_missing".to_owned())?;
    Ok(Snapshot { head, head_raw, anchor_raw: read(anchor)?, manifest_raw: read(&root.join("manifest.json"))? })
}

fn number(head: &Value, field: &str) -> CResult<u64> {
    head[field].as_u64().ok_or_else(|| "journal_integer_invalid".to_owned())
}

pub(super) struct SettledLive {
    pub snapshot: Snapshot,
    pub ledger_mac: String,
    pub held: HashSet<String>,
    pub live: LiveCheck,
    pub walked: super::walk::Walked,
}

fn locked(store: &RuntimeStore, options: &CompactionOptions, now: i64, root: &Path, mut result: CompactionResult, settled_live: &mut Option<SettledLive>, opening: Option<&Path>) -> CResult<Outcome> {
    let fault = Arc::new(Fault::new(options.fault.clone()));
    // n10 H2.5 with #182: a restore's temp is a copy of a backup, the journal
    // before masking, so it goes like a committed backup does. The new
    // journal and archive temps of an earlier stopped pass hold only masked
    // data: they stay for the owner's Delete on Disk space.
    swap::remove_restoring_temps(root);

    // 1. The committed head, between two appends, under the journal locks.
    let snap_root = root.to_owned();
    let taken = store.compaction_exclusive(move |journal| -> CResult<_> {
        let _locks = journal_locks(&snap_root)?;
        let snapshot = take_snapshot(&snap_root, journal.anchor_path())?;
        Ok((journal.record_verifier(), journal.anchor_path().to_owned(), snapshot))
    });
    let (verifier, anchor, snapshot) = match taken {
        Err(reason) if reason == "unsigned_or_empty" => return Ok((result, "skipped", reason)),
        other => other??,
    };
    if snapshot.head_raw!=snapshot.anchor_raw {return Err("journal_anchor_mismatch".into());}
    if !super::cost::confirm_live(&snapshot.head)? {return Ok((result,"aborted","journal_changed".into()));}
    let (event_count, events_bytes, audit_bytes) =
        (number(&snapshot.head, "eventCount")?, number(&snapshot.head, "eventsBytes")?, number(&snapshot.head, "auditBytes")?);

    if super::cost::held_live_job()? {
        let (d,read,_,held)=super::cost::live_debit()?;
        let minimum=events_bytes.saturating_add(audit_bytes).saturating_add(held).saturating_add(2048);
        if read.saturating_add(minimum)>super::cost::caps(d)?.0 {
            super::cost_pacing::hold_read(root,&anchor,&verifier,&snapshot,options,i64::MAX,
                json!({"name":"inherited_live_debit","minimumReads":minimum}))?;
            return Ok((result,"deferred","read_budget_infeasible".into()));
        }
    }
    if let Some(backup)=(!super::forget::force_hint(root) && !super::cost::replay_prepared()?).then(||super::cost_pacing::prepared_at_head(root,&snapshot)).transpose()?.flatten() {
        // A prepared backup of this exact signed generation proves work already
        // happened. A legacy caller did not persist its remaining I/O allowance.
        // Never give the same attempt a new 3D after restart.
        super::cost_pacing::hold_read(root,&anchor,&verifier,&snapshot,options,i64::MAX,
            json!({"name":"prior_prepared_generation","backup":backup,"priorDebit":"unconfirmed","resumeCredit":0}))?;
        return Ok((result,"deferred","read_budget_infeasible".into()));
    }
    // 2. A verified walk of that prefix, and which lines of which runs.
    let old_ledger_raw = ledger::read_raw(root)?;
    let old_ledger = old_ledger_raw.as_deref().map(|raw| ledger::parse(raw, &verifier)).transpose()?;
    let decode = |raw: &str| store.decode_journal_line(raw);
    let mut walked = super::walk::walk(
        &root.join("events.jsonl"),
        &root.join("events.audit.jsonl"),
        &snapshot.head,
        &verifier,
        old_ledger.as_ref(),
        true,
        &decode,
        true,
    )?;
    // #182: opened clean: committed backups earlier passes left go now.
    result.removed_backups += swap::remove_committed_backups(root);
    let held = plan::held_run_ids(root, now_ms())?;
    let (mut eligible, held_back) = plan::select_runs(&walked, now - options.retain_ms, &held);
    // Delete chat (forget.rs): an ended, unheld run of a deleted chat goes now, whatever its age.
    let forgotten_all = super::forget::read(root, &verifier);
    let ready = |run: &String| walked.runs.get(run).is_some_and(|s| s.terminal) && !held.contains(run);
    let forgotten: HashSet<String> = forgotten_all.live_pending().filter(|run| ready(run)).cloned().collect();
    eligible.extend(forgotten.iter().cloned());
    // The named runs this pass covered lost their text (or never had a line
    // here): they are done in the live journal. One still running waits.
    // Use the original run set for this decision. Still mark it only at
    // the existing settlement points, never before a pending swap.
    let done: Vec<&String> = forgotten_all.live_pending()
        .filter(|run| forgotten.contains(*run) || !walked.runs.contains_key(*run)).collect();
    let settle_forgotten = || -> CResult<()> {
        if !done.is_empty() {
            let mut next = forgotten_all.clone();
            next.live_done.extend(done.into_iter().cloned());
            super::forget::write(root, &verifier, &next)?;
        }
        Ok(())
    };
    result.eligible_runs = eligible.len() as u64;
    result.held_runs = Some(held_back);
    let nothing_to_archive = |result: CompactionResult| -> Outcome {
        if held_back.held > 0 {
            (result, "aborted", "run_held".into())
        } else {
            let result = plan::record_state(root, now, with(result, "skipped", "nothing_to_archive"));
            (result, "skipped", "nothing_to_archive".into())
        }
    };
    let mut settle = |live, walked: super::walk::Walked, snapshot: Snapshot| -> CResult<()> {
        if let Some(old) = &old_ledger {
            *settled_live = Some(SettledLive {
                ledger_mac: old.document["mac"].as_str().ok_or("archive_ledger_mac_invalid")?.to_owned(),
                snapshot, held: held.clone(), live, walked,
            });
        } else {
            let mut check = super::ExpiryCheck::new(snapshot.head_raw.clone(), None, &walked, held.clone(), now, options);
            check.live = Some(live);
            *store.expiry_check.lock().map_err(|_| "expiry_pacing_poisoned")? = Some(check);
        }
        Ok(())
    };
    if eligible.is_empty() {
        settle_forgotten()?;
        settle(LiveCheck::Savings(0), walked, snapshot)?;
        return Ok(nothing_to_archive(result));
    }
    let mut eligible_lines = vec![0u8; event_count.div_ceil(8) as usize];
    for run in &eligible {
        for line in walked.runs[run].lines.iter().filter(|l| **l <= event_count) {
            ledger::set_bit(&mut eligible_lines, *line);
        }
    }
    let events = root.join("events.jsonl");
    let source=walked.source.as_ref().ok_or("compaction_verified_source_missing")?;
    let estimate = plan::estimate(&events,events_bytes,&eligible_lines,&eligible,old_ledger.as_ref(),&verifier,source,&forgotten)?;
    result.estimated_saved_bytes = Some(estimate.saved_bytes);
    // Target the total overage, capped at the live bytes this rewrite can affect. Otherwise archive in batches
    // whose default cost threshold stays fixed as retained history grows.
    let minimum = minimum_savings(options, result.total_before_bytes, events_bytes);
    result.minimum_saved_bytes = Some(minimum);
    let worth_it = estimate.saved_bytes >= minimum || estimate.forgotten_lines > 0;
    if estimate.rewritten_lines == 0 {
        settle_forgotten()?;
        settle(LiveCheck::Savings(0), walked, snapshot)?;
        return Ok(nothing_to_archive(result));
    }
    if !options.force && !worth_it {
        settle_forgotten()?;
        settle(LiveCheck::Savings(estimate.saved_bytes), walked, snapshot)?;
        // A held run can become eligible on the next retry. Preserve that
        // retry instead of pacing it as a settled, insufficient-savings check.
        if held_back.held > 0 {
            return Ok(nothing_to_archive(result));
        }
        let result = plan::record_state(root, now, with(result, "skipped", "insufficient_savings"));
        return Ok((result, "skipped", "insufficient_savings".into()));
    }

    // 3. Free space, before a single byte is written.
    let cached=source.text.as_deref().filter(|_|super::source_version::unchanged(&events,source.events_version));
    let mut reusable = swap::find_reusable(root, &verifier.manifest()["audit"]["logId"], &snapshot.head,cached,&verifier);
    let backup_bytes = events_bytes - reusable.as_ref().and_then(|r| r.backup["eventsBytes"].as_u64()).unwrap_or(0);
    // The rollback copy, retained journal and mandatory v1 control documents
    // are distinct writes. Future compression cannot recover this headroom.
    let retained=events_bytes.saturating_sub(estimate.saved_bytes);
    let next_head=verifier.head(event_count,snapshot.head["lastMac"].clone(),retained,audit_bytes);
    let controls=swap::minimum_control_writes(&anchor,&verifier.manifest()["audit"]["logId"],&snapshot,reusable.as_ref(),
        now,&source.events_digest,old_ledger_raw.as_deref(),&next_head)?;
    let minimum_writes=backup_bytes.saturating_add(retained).saturating_add(controls);
    let inventory = result.total_before_bytes;
    let (denominator,limit,written)=super::cost::live_allowance()?;
    #[cfg(test)]
    println!("m12_live_preflight {}", json!({"confirmedInput":denominator,"written":written,"writeCap":limit,
        "backupMissing":backup_bytes,"reusable":reusable.is_some(),"retained":retained,
        "controls":controls,"minimumWrites":minimum_writes}));
    if minimum_writes>limit.saturating_sub(written) {
        super::cost_pacing::remember(root,&verifier,&snapshot,&walked,&held,now,options,minimum_writes,inventory,denominator,limit,written)?;
        settle(LiveCheck::CostInfeasible, walked, snapshot)?;
        let result = plan::record_state(root, now, with(result, "deferred", "write_budget_infeasible"));
        return Ok((result, "deferred", "write_budget_infeasible".into()));
    }
    // Even perfect gzip compression cannot eliminate backup readback, the
    // independent staged journal walk or the writer's physical post-swap replay.
    let audit_cached=source.audit_text.is_some() && super::source_version::unchanged(&root.join("events.audit.jsonl"),source.audit_version);
    let shared_scan=source.text.is_none() && reusable.is_none();
    let minimum_reads=events_bytes.saturating_add(retained.saturating_mul(2)).saturating_add(audit_bytes)
        .saturating_add(if cached.is_none() {backup_bytes} else {0})
        .saturating_add(if source.text.is_none() && !shared_scan {events_bytes}else{0})
        .saturating_add(if audit_cached {0} else {audit_bytes});
    let (d,read,_,locks)=super::cost::live_debit()?;
    if read.saturating_add(locks).saturating_add(minimum_reads)>super::cost::caps(d)?.0 {
        let due=walked.runs.values().filter_map(|r|super::parse_iso(&r.last_ts)).map(|t|t.saturating_add(options.retain_ms))
            .filter(|t|*t>now).min().unwrap_or(i64::MAX);
        if let (Some(ledger),Some(stamp))=(&old_ledger,super::cost_pacing::debit_stamp(root)) {
            if super::source_version::unchanged(&events,source.events_version) &&
                super::source_version::unchanged(&root.join("events.audit.jsonl"),source.audit_version) {
                store.remember_archive_facts(super::walk::ArchiveFacts{stamp,digest:ledger.digest.clone(),walked:walked.archive_facts()});
            }
        }
        super::cost_pacing::hold_read(root,&anchor,&verifier,&snapshot,options,due,
            json!({"name":"mandatory_reads","minimumReads":minimum_reads,"readLimit":super::cost::caps(d)?.0,
                "backupReadback":events_bytes,"retained":retained,"audit":audit_bytes,"auditCache":audit_cached,"eventsCache":cached.is_some()}))?;
        settle(LiveCheck::CostInfeasible,walked,snapshot)?;
        return Ok((result,"deferred","read_budget_infeasible".into()));
    }
    let required = backup_bytes + (events_bytes.saturating_sub(estimate.saved_bytes)) + estimate.archived_raw_bytes + options.margin_bytes;
    result.required_bytes = Some(required);
    result.free_bytes = super::expiry::available(root, options);
    if result.free_bytes.is_some_and(|free| free < required) {
        settle(LiveCheck::NeedsSpace(required), walked, snapshot)?;
        let result = plan::record_state(root, now, with(result, "refused", "insufficient_space"));
        return Ok((result, "refused", "insufficient_space".into()));
    }

    // Eligibility is now fixed in eligible_lines. The rewrite needs the
    // authenticated source, and verification compares per-run counts and
    // id counters. Only the new verified walk needs to keep line positions.
    walked.expiry = Default::default();
    for run in walked.runs.values_mut() {
        run.lines = Vec::new();
    }

    // Allocate private destination names before streaming the input.
    let pass_id = format!("{}Z-{}", swap::stamp(now), uuid8());
    let temp_name = format!("events.jsonl.compacting-{pass_id}");
    let temp = root.join(&temp_name);
    let paths = archive::paths(root, &pass_id);
    let archive_temp = PathBuf::from(format!("{}.tmp", paths.archive.display()));
    io_scope::stage(&archive_temp,&paths.archive);
    io_scope::stage(&temp,&events);
    let cleanup = |fault: &Fault| {
        if !fault.killed() {
            let _ = io_scope::remove_file(&temp);
            let _ = io_scope::remove_file(&archive_temp);
        }
    };
    let rewrite_input=|| plan::RewriteInput {
            root,
            temp: &temp,
            archive_temp: &archive_temp,
            pass_id: &pass_id,
            archive_relative: &paths.relative,
            event_count,
            events_bytes,
            source,
            eligible: &eligible_lines,
            old: old_ledger.as_ref(),
            verifier: &verifier,
            fault: &fault,
            forgotten: &forgotten,
        };
    // For a first backup above the RAM limit, the authenticated rewrite pass
    // also mirrors the exact input bytes. The stored backup is still synced
    // and independently read back in full before its prepared label is written.
    let mut mirrored=None;
    let mut fill=|file:&mut io_scope::File|->CResult<()> {
        if let Some(full) = opening.filter(|_| options.force && old_ledger_raw.is_none()) {
            super::cost::mirror::begin(root, &verifier, &snapshot.head, full)?;
        }
        mirrored=Some(plan::rewrite_mirrored(rewrite_input(),Some(file))?);
        super::cost::mirror::finish()?;
        Ok(())
    };
    let log_id=verifier.manifest()["audit"]["logId"].clone();
    let mut rejected=false;
    let (backup_dir,_)=loop {
        let backup=io_scope::Scope::phase("backup",||swap::write_backup(root,&anchor,&log_id,&snapshot,reusable.as_ref(),now,
            Some((&source.events_digest,old_ledger_raw.as_deref(),cached)),shared_scan.then_some(&mut fill),None,&verifier,&fault));
        match backup {
            Ok(saved)=>break saved,
            Err(error) if error=="codevalanche_agent_journal_compaction_backup_mismatch" && reusable.is_some()=>{
                let bad=reusable.take().unwrap();
                swap::mark_rejected(root,&bad.dir,&verifier)?;
                let (d,issued,spent_w,locks)=super::cost::live_debit()?;
                // A crash after this point cannot refill the spent source budget.
                // A different committed head may start a new authenticated job.
                super::cost_pacing::hold_read(root,&anchor,&verifier,&snapshot,options,i64::MAX,
                    json!({"name":"rejected_backup","candidate":bad.dir.file_name().and_then(|v|v.to_str()),
                        "issuedRead":issued,"issuedWrite":spent_w}))?;
                rejected=true;
                fault.at("backup-candidate-rejected")?;
                reusable=swap::find_reusable(root,&log_id,&snapshot.head,cached,&verifier);
                let need_copy=events_bytes.saturating_sub(reusable.as_ref().and_then(|r|r.backup["eventsBytes"].as_u64()).unwrap_or(0));
                let writes=need_copy.saturating_add(retained).saturating_add(controls);
                let reads=events_bytes.saturating_add(retained.saturating_mul(2)).saturating_add(audit_bytes)
                    .saturating_add(if cached.is_none(){need_copy}else{0})
                    .saturating_add(if source.text.is_none(){events_bytes}else{0})
                    .saturating_add(if audit_cached{0}else{audit_bytes});
                let (_,current_r,current_w,_)=super::cost::live_debit()?;
                let required=need_copy.saturating_add(retained).saturating_add(estimate.archived_raw_bytes).saturating_add(options.margin_bytes);
                let (cap_r,cap_w)=super::cost::caps(d)?;
                if current_r.saturating_add(locks).saturating_add(reads)>cap_r
                    || current_w.saturating_add(writes)>cap_w || super::expiry::available(root,options).is_some_and(|free|free<required) {
                    cleanup(&fault);
                    return Ok((result,"deferred","read_budget_infeasible".into()));
                }
            }
            Err(error)=>{cleanup(&fault);return Err(error);}
        }
    };
    // An explicit maintenance pass may use the remaining half of its
    // budget once after interruption. Never reinterpret legacy backups or
    // scheduled work as having unused credit. Archive jobs keep their own cap.
    let replay = if options.force && old_ledger_raw.is_none() && !rejected {
        super::cost_pacing::reserve_replay(root, &verifier, &snapshot.head)?
    } else { None };
    result.backup_dir=Some(backup_dir.clone());
    fault.at("backup-written")?;
    let reject_appended_head = replay.is_none() && (cached.and(source.events_version).is_some()
        || source.audit_text.as_ref().and(source.audit_version).is_some());
    let events_version = source.events_version;
    let audit_version = source.audit_version;
    let audit_prefix = source.audit_digest.clone();
    let events_prefix = source.events_hash.clone();
    let rewritten = match mirrored { Some(stage) => Ok(stage), None => plan::rewrite(rewrite_input()) };
    // The verified original's hashes, eligibility and estimates were
    // consumed by rewrite. Only its bounded audit cache is still useful.
    if let Some(input) = walked.source.as_mut() {
        input.audit_hashes = Vec::new();
        input.estimates = None;
        input.text = None;
    }
    let mut staged = None;
    let prepared = (|| -> CResult<_> {
        let mut rewrite = rewritten?;
        let records = rewrite.archive_index["records"].as_u64().unwrap_or(0);
        let mut passes = old_ledger.as_ref().map(Ledger::passes).unwrap_or_default();
        if records > 0 {
            passes.push(json!({
                "id": pass_id, "createdAt": iso(now), "archive": paths.relative,
                "archiveSha256": rewrite.archive_index["sha256"], "archiveBytes": rewrite.archive_index["bytes"], "records": records,
            }));
        }
        let ledger = ledger::sign(&verifier, event_count, rewrite.rewritten_count, &rewrite.bitmap, &rewrite.digest, passes)?;
        let rewritten_head = verifier.head(event_count, snapshot.head["lastMac"].clone(), rewrite.bytes, audit_bytes);
        // 6. Verify before anything live changes.
        let mut replay = store.stage_replay(std::mem::take(&mut rewrite.runs)).map_err(|e| e.message)?;
        // The file as the walk below finds it, if it does not move meanwhile.
        let version = FileVersion::read(&temp);
        #[cfg(test)]
        assert!(walked.runs.values().all(|run| run.lines.capacity() == 0),
            "old line lists retained during rewrite verification");
        let verified=io_scope::Scope::phase("verification", || plan::verify_rewrite(root, &temp, &rewritten_head, &verifier, &ledger, &walked, &decode, Some(&mut replay)))?;
        if replay.sha256() != <[u8; 32]>::from(rewrite.hash.clone().finalize()) {
            return Err("journal_staged_replay_mismatch".into());
        }
        replay.finish().map_err(|e| e.message)?;
        staged = Some(replay).zip(version.filter(|version| FileVersion::read(&temp) == Some(*version)));
        if records > 0 {
            io_scope::Scope::phase("verification", || archive::verify(&archive_temp, &rewrite.archive_index))?;
        }
        fault.at("verified")?;
        fault.at("caught-up")?;
        Ok((rewrite, ledger, audit_prefix,verified,rewritten_head))
    })();
    let (rewrite, next_ledger, audit_prefix, verified, rewritten_head) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            cleanup(&fault);
            return Err(error);
        }
    };
    result.archived_events = rewrite.archived_events;
    result.masked_events = rewrite.masked_events;
    result.archived_bytes = rewrite.archived_raw_bytes;
    let records = rewrite.archive_index["records"].as_u64().unwrap_or(0);

    // 7. Catch up and swap on the writer's thread.
    let verified_head=format!("{}\n",serde_json::to_string_pretty(&rewritten_head).map_err(|e|e.to_string())?);
    let confirmed_snapshot=Snapshot {head:rewritten_head,head_raw:verified_head.clone(),anchor_raw:verified_head,manifest_raw:snapshot.manifest_raw.clone()};
    let under = UnderLocks {
        admission:super::cost::handle()?,
        root: root.to_owned(),
        anchor: anchor.clone(),
        verifier: verifier.clone(),
        snapshot,
        eligible,
        backup_dir: backup_dir.clone(),
        temp: temp.clone(),
        temp_name,
        archive_temp: archive_temp.clone(),
        archive_final: paths.archive.clone(),
        archive_index_path: paths.index.clone(),
        archive_index: rewrite.archive_index.clone(),
        records,
        pass_id: pass_id.clone(),
        bytes: rewrite.bytes,
        hash: rewrite.hash.clone(),
        next_ledger: ledger::serialize(&next_ledger),
        old_ledger_raw,
        // Only a bounded pass can reread cached prefixes for catch-up.
        // The original slice still pays for hashing, copying and publication.
        reject_appended_head,
        events_version,
        audit_version,
        audit_prefix,
        events_prefix,
        verified: staged.as_ref().map(|(_, version)| *version),
        now,
        fault: fault.clone(),
    };
    // Publication re-verifies the new bytes. Verification above consumed
    // the last comparisons with the original prefix.
    drop(walked);
    let seam = fault.clone();
    let swapped = io_scope::Scope::phase("publication",||store.publish_swap(move |journal| {
        let (mut changed, mut landed) = (false, None);
        let answer = under.run(journal, &mut changed, &mut landed);
        let swapped = match staged.zip(landed) {
            _ if !changed || seam.killed() => Swapped::No,
            Some(((staged, _), landed)) => Swapped::Verified(Box::new(VerifiedSwap {
                staged, head: landed.head, events: landed.events, old_bytes: events_bytes, sha256: landed.sha256,
            })),
            None => Swapped::Unverified,
        };
        (answer, swapped)
    }));
    let (answer, published) = match swapped {
        Ok(swapped) => swapped,
        Err(error) => {
            super::cost::reserve_close(0,0)?;
            cleanup(&fault);
            return Err(error);
        }
    };
    // Messages and reads go on from here; the live files are read back whole
    // beside them, and the backup stays until that is done.
    let walk = match published {
        Some(Published::Check(check)) => {
            fault.at("published")?;
            Some(io_scope::Scope::phase("publication", || io_scope::Scope::phase("writer.verification", || store.check_live(check))))
        }
        Some(Published::Walked(verdict)) => Some(verdict),
        None => None,
    };
    super::cost::reserve_close(0,0)?;
    let caught_up = match answer {
        Ok(Ok(caught_up)) => caught_up,
        Ok(Err(refusal)) => {
            cleanup(&fault);
            return Ok((result, "aborted", refusal));
        }
        Err(error) => {
            cleanup(&fault);
            return Err(error);
        }
    };
    if rejected {super::cost_pacing::retire_holds(root,None)?;}
    result.caught_up_events = caught_up;
    fault.at("swapped")?;

    // 8. Committed: sizes, then the backup goes once the swapped journal walked clean.
    result.after_bytes = Some(file_size(&events));
    if result.archived_events > 0 {
        result.archive_bytes = Some(file_size(&paths.archive));
        result.archive_path = Some(paths.archive.clone());
    }
    match walk {
        Some(Ok(())) => {
            // Every previously eligible line was planned by the same rules. A
            // late append changes the snapshot and requires a fresh verification.
            if caught_up==0 {
                *settled_live=Some(SettledLive {snapshot:confirmed_snapshot,ledger_mac:next_ledger.document["mac"].as_str().unwrap().into(),
                    held:held.clone(),live:LiveCheck::Savings(0),walked:verified});
            }
            if swap::remove_backup(&backup_dir) {
                result.backup_removed = true;
                result.removed_backups += 1 + swap::remove_committed_backups(root);
            }
        }
        // The app is closing. The backup is the next opening's to remove.
        Some(Err(reason)) if reason == CHECK_CANCELLED => {}
        unclean => {
            let why = match unclean {
                Some(Err(reason)) => reason.chars().take(120).collect(),
                _ => "swap_head_unknown".to_owned(),
            };
            swap::label(root, &backup_dir, &[("retained", json!(format!("post_swap_walk_unclean:{why}")))]);
        }
    }
    if result.backup_removed {
        settle_forgotten()?;
    }
    if let Some(path) = replay {
        io_scope::remove_file(path).map_err(|e| e.to_string())?;
        codevalanche_fs_journal::atomic::sync_dir(root).map_err(|e| e.to_string())?;
    }
    let result = plan::record_state(root, now, with(result, "committed", "archived"));
    Ok((result, "committed", "archived".into()))
}

fn with(mut result: CompactionResult, outcome: &'static str, reason: &str) -> CompactionResult {
    result.outcome = outcome;
    result.reason = reason.to_owned();
    result
}

/// What the writer's thread needs for the last step, owned.
struct UnderLocks {
    admission:Arc<super::cost::Cost>,
    root: PathBuf,
    anchor: PathBuf,
    verifier: RecordVerifier,
    snapshot: Snapshot,
    eligible: HashSet<String>,
    backup_dir: PathBuf,
    temp: PathBuf,
    temp_name: String,
    archive_temp: PathBuf,
    archive_final: PathBuf,
    archive_index_path: PathBuf,
    archive_index: Value,
    records: u64,
    pass_id: String,
    bytes: u64,
    hash: Sha256,
    next_ledger: String,
    old_ledger_raw: Option<String>,
    reject_appended_head:bool,
    events_version:Option<super::source_version::Version>,
    audit_version:Option<super::source_version::Version>,
    audit_prefix: String,
    events_prefix: Sha256,
    /// The rewritten file as it was verified.
    verified: Option<FileVersion>,
    now: i64,
    fault: Arc<Fault>,
}

/// The swapped journal: its head, its file and that file's digest.
struct Landed {
    head: Value,
    events: FileVersion,
    sha256: [u8; 32],
}

impl UnderLocks {
    /// Ok(Ok(lines caught up)) once swapped; Ok(Err(why)) for a refusal that
    /// changed nothing live. `changed`: the live files may have moved.
    /// `landed`: set when the live events file is the one the pass verified,
    /// with verified lines after it.
    fn run(mut self, journal: &Journal, changed: &mut bool, landed: &mut Option<Landed>) -> CResult<Result<u64, String>> {
        let _locks = journal_locks(&self.root)?;
        let root = self.root.clone();
        let now = take_snapshot(&root, &self.anchor)?;
        if root.join("events.transaction.json").try_exists().map_err(|e| e.to_string())? {
            return Ok(Err("append_in_flight".into()));
        }
        let held = plan::held_run_ids(&root, now_ms())?;
        if self.eligible.iter().any(|run| held.contains(run)) {
            return Ok(Err("run_held".into()));
        }
        let (count, events_bytes, audit_bytes) =
            (number(&self.snapshot.head, "eventCount")?, number(&self.snapshot.head, "eventsBytes")?, number(&self.snapshot.head, "auditBytes")?);
        if now.manifest_raw!=self.snapshot.manifest_raw || ledger::read_raw(&root)?!=self.old_ledger_raw
            || now.head_raw!=now.anchor_raw {return Ok(Err("journal_changed".into()));}
        let mut next_count = count;
        let mut next_head = self.verifier.head(count, self.snapshot.head["lastMac"].clone(), self.bytes, audit_bytes);
        if now.head_raw != self.snapshot.head_raw || now.anchor_raw != self.snapshot.anchor_raw {
            // Work admitted for the bounded, unchanged generation cannot spend a
            // fresh allowance authenticating an appended generation under this ticket.
            if self.reject_appended_head {return Ok(Err("journal_changed".into()));}
            // Writers only append: any other change of the planned prefix is a refusal.
            match self.catch_up(journal, &now, count, events_bytes, audit_bytes)? {
                Ok(head) => {
                    next_count = number(&now.head, "eventCount")?;
                    next_head = head;
                }
                Err(refusal) => return Ok(Err(refusal)),
            }
        }
        if now.head_raw==self.snapshot.head_raw &&
            (file_size(&root.join("events.jsonl"))!=events_bytes || file_size(&root.join("events.audit.jsonl"))!=audit_bytes) {
            return Ok(Err("journal_changed".into()));
        }
        if now.head_raw==self.snapshot.head_raw &&
            (self.events_version.is_some() && !super::source_version::unchanged(&root.join("events.jsonl"),self.events_version)
            || self.audit_version.is_some() && !super::source_version::unchanged(&root.join("events.audit.jsonl"),self.audit_version)) {
            return Ok(Err("journal_changed".into()));
        }
        let digest = self.hash.clone().finalize();
        let sha = format!("{digest:x}");
        let relative_backup = self
            .backup_dir
            .strip_prefix(&root)
            .map_err(|_| "codevalanche_agent_journal_path_outside_root".to_owned())?
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let tx = Transaction {
            pass_id: self.pass_id.clone(),
            previous_head: now.head_raw.clone(),
            next_head: format!("{}\n", serde_json::to_string_pretty(&next_head).map_err(|e| e.to_string())?),
            next_ledger: self.next_ledger.clone(),
            temp_events: self.temp_name.clone(),
            events_bytes: self.bytes,
            events_sha256: sha,
            backup_dir: relative_backup,
        };
        let raw=swap::transaction_bytes(&self.verifier,&tx)?;
        let index=if self.records>0 {format!("{}\n",persisted_json_line(&self.archive_index))} else {String::new()};
        let backup_label=file_size(&self.backup_dir.join(swap::BACKUP_MANIFEST));
        let key=if self.verifier.manifest()["audit"]["keyStorage"]=="external_file" {
            PathBuf::from(self.verifier.manifest()["audit"]["keyPath"].as_str().ok_or("journal_external_key_missing")?)
        } else {root.join("events.audit.key")};
        // The post-swap writer must finish its authenticated stream. Its append
        // lock is a PID, timestamp, UUID and process generation. 160 bytes
        // covers their maximal textual forms with delimiters and newline.
        let head=tx.next_head.len() as u64;
        let ledger=tx.next_ledger.len() as u64;
        // The key and the ledger are read twice: as the writer goes on from
        // the new files, and by the verification beside it.
        let reads=self.bytes.saturating_add(number(&now.head,"auditBytes")?).saturating_add(2*head)
            .saturating_add(2*ledger).saturating_add(2*file_size(&key)).saturating_add(backup_label).saturating_add(160);
        let writes=(raw.len()+index.len()) as u64+2*head+ledger+backup_label+1+160;
        if let Err(reason)=self.admission.cover_publication(reads,writes) {return Ok(Err(reason));}
        if self.records>0 {
            write_durably(&root,&self.archive_index_path,index.as_bytes())?;
            swap::rename_with_retry(&root,&self.archive_temp,&self.archive_final)?;
        }
        if let Err(error)=swap::swap(&root,&self.anchor,&self.verifier,&tx,&raw,&self.fault,changed) {
            if !*changed && !self.fault.killed() && self.records>0 {
                let _=io_scope::remove_file(&self.archive_index_path);
                let _=io_scope::remove_file(&self.archive_final);
            }
            return Err(error);
        }
        if let Some(events) = self.verified {
            *landed = Some(Landed { head: next_head, events, sha256: digest.into() });
        }
        Ok(Ok(next_count - count))
    }

    /// The committed lines appended since the snapshot: each checked against
    /// its audit entry and chained, none of a run this pass archives, copied
    /// verbatim onto the temp journal; the backup extended to match.
    fn catch_up(&mut self, journal: &Journal, now: &Snapshot, count: u64, events_bytes: u64, audit_bytes: u64) -> CResult<Result<Value, String>> {
        let root = self.root.clone();
        let (events, audit) = (root.join("events.jsonl"), root.join("events.audit.jsonl"));
        let (now_count, now_events, now_audit) =
            (number(&now.head, "eventCount")?, number(&now.head, "eventsBytes")?, number(&now.head, "auditBytes")?);
        let backup = swap::read_backup(&self.backup_dir)?;
        // Reading a large journal's prefix again here kept every message
        // waiting, and a second and third read of it went over the pass's
        // I/O allowance: one message during the pass undid all of it. The
        // writer knows when only its own appends touched the files.
        let known = journal.committed_files_unchanged();
        let events_prefix = format!("{:x}", self.events_prefix.clone().finalize());
        let changed = now.manifest_raw != self.snapshot.manifest_raw
            || now.anchor_raw != now.head_raw
            || now_count < count
            || now_events < events_bytes
            || now_audit < audit_bytes
            || ledger::read_raw(&root)? != self.old_ledger_raw
            || backup["eventsSha256"].as_str() != Some(events_prefix.as_str())
            || !known && swap::sha256_of_file(&events, events_bytes)? != events_prefix;
        if changed {
            return Ok(Err("journal_changed".into()));
        }
        // The current generation is authentic before verified work is extended.
        let current = self.verifier.head(now_count, now.head["lastMac"].clone(), now_events, now_audit);
        if format!("{}\n", serde_json::to_string_pretty(&current).map_err(|e| e.to_string())?) != now.head_raw
            || file_size(&events) != now_events
            || file_size(&audit) != now_audit
            || !known && swap::sha256_of_file(&audit, audit_bytes)? != self.audit_prefix
        {
            return Ok(Err("journal_changed".into()));
        }
        if now_events - events_bytes > SUFFIX_LIMIT || now_audit - audit_bytes > SUFFIX_LIMIT {
            return Ok(Err("suffix_too_large".into()));
        }
        let mut entries = Vec::new();
        plan::scan(&audit, audit_bytes, now_audit, |_, text| {
            entries.push(serde_json::from_str::<Value>(text).map_err(|_| "journal_line_invalid".to_owned())?);
            Ok(true)
        })?;
        let manifest = self.verifier.manifest().clone();
        let mut previous = self.snapshot.head["lastMac"].clone();
        let (mut invalid, mut touched) = (false, false);
        let lines = plan::scan(&events, events_bytes, now_events, |number, text| {
            let Ok(event) = serde_json::from_str::<Value>(text) else {
                invalid = true;
                return Ok(false);
            };
            if event["runId"].as_str().is_some_and(|run| self.eligible.contains(run)) {
                touched = true;
            }
            let entry = entries.get(number as usize - 1);
            let valid = entry.is_some_and(|entry| {
                self.verifier.entry_signed(entry)
                    && entry["v"] == 1
                    && entry["line"] == count + number
                    && entry["runId"] == event["runId"]
                    && entry["seq"] == event["seq"]
                    && entry["previousMac"] == previous
                    && entry["keyId"] == manifest["audit"]["keyId"]
                    && entry["algorithm"] == "hmac-sha256"
                    && entry["eventHash"] == format!("sha256:{}", sha256_hex(text.as_bytes()))
            });
            if !valid {
                invalid = true;
                return Ok(false);
            }
            previous = entry.map(|e| e["mac"].clone()).unwrap_or_default();
            Ok(true)
        })?;
        if touched {
            return Ok(Err("eligible_run_changed".into()));
        }
        if invalid || lines != now_count - count || entries.len() as u64 != lines || previous != now.head["lastMac"] {
            return Ok(Err("journal_changed".into()));
        }
        let intact = self.verified.is_some() && FileVersion::read(&self.temp) == self.verified;
        let append = codevalanche_fs_journal::atomic::open_append_existing(&super::contained(&root, &self.temp)?).map_err(|e| e.to_string())?;
        let mut file = io_scope::Tracked::new(append, &self.temp, self.bytes);
        swap::copy_range(&events, events_bytes, now_events, |chunk| {
            self.hash.update(chunk);
            file.write_all(chunk).map_err(|e| e.to_string())
        })?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        self.bytes += now_events - events_bytes;
        self.verified = FileVersion::read(&self.temp).filter(|version| intact && version.bytes() == self.bytes);
        // The backup grows to the journal the swap replaces.
        let reusable = swap::Reusable { dir: self.backup_dir.clone(), backup };
        swap::write_backup(&root, &self.anchor, &manifest["audit"]["logId"], now, Some(&reusable), self.now,None,None,known.then_some(&self.events_prefix),&self.verifier,&self.fault)?;
        Ok(Ok(self.verifier.head(now_count, now.head["lastMac"].clone(), self.bytes, now_audit)))
    }
}
