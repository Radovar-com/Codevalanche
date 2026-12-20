use super::*;
use super::super::expiry_pacing_tests::{attempt_at_budget, paced_store};
use std::{io::Write, sync::Arc};

const OLD: &str = "2026-01-01T00:00:00Z";
const NEWER: &str = "2026-01-02T00:00:00Z";
const RECENT: &str = "2026-01-09T00:00:00Z";

fn now() -> i64 { super::super::parse_iso("2026-01-10T00:00:00Z").unwrap() }
// Provision the historical signed v1 input independently. In particular, the
// cost of creating an old fixture cannot become credit for retiring its data.
pub(in crate::journal_compaction) fn archive_all(store:&RuntimeStore) {
    archive_all_at(store,now());
}
fn archive_all_at(store:&RuntimeStore,at:i64) {
    archive_fixture_at_cutoff(store,at,at-7*super::super::DAY_MS);
}
pub(crate) fn archive_fixture_at_cutoff(store:&RuntimeStore,at:i64,cutoff:i64) {
    archive_fixture_with_id(store, at, cutoff, format!("{}Z-{}",swap::stamp(at),super::super::uuid8()));
}
fn archive_fixture_with_id(store:&RuntimeStore,at:i64,cutoff:i64,id:String) {
    use super::super::{file_size,iso};
    let root=store.journal_root().to_owned();
    let fixture_root=std::fs::canonicalize(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    assert!(std::fs::canonicalize(&root).unwrap().starts_with(fixture_root));
    let (result,rebuilt)=store.compaction_swap(move|journal|{
        let work=(||->CResult<()>{
            let signer=journal.record_verifier();
            let snapshot=take_snapshot(&root,journal.anchor_path())?;
            let old_raw=ledger::read_raw(&root)?;
            let old=old_raw.as_deref().map(|raw|ledger::parse(raw,&signer)).transpose()?;
            let events=root.join("events.jsonl");
            let audit=root.join("events.audit.jsonl");
            let decode=|s:&str|serde_json::from_str::<Value>(s).map_err(|e|e.to_string());
            let verified=walk::walk(&events,&audit,&snapshot.head,&signer,old.as_ref(),true,&decode,true)?;
            let count=verified.count;
            let (eligible,_)=plan::select_runs(&verified,cutoff,&HashSet::new());
            let mut lines=vec![0u8;count.div_ceil(8) as usize];
            for run in eligible {for &n in &verified.runs[&run].lines {ledger::set_bit(&mut lines,n);}}
            let target=archive::paths(&root,&id);
            let temp=root.join(format!("fixture-v1-{id}.tmp"));
            let rewrite=plan::rewrite(plan::RewriteInput {root:&root,temp:&temp,archive_temp:&target.archive,pass_id:&id,
                archive_relative:&target.relative,event_count:count,events_bytes:file_size(&events),source:verified.source.as_ref().unwrap(),
                eligible:&lines,old:old.as_ref(),verifier:&signer,fault:&Fault::default(),forgotten:&Default::default()})?;
            let mut passes=old.as_ref().map(ledger::Ledger::passes).unwrap_or_default();
            let index=&rewrite.archive_index;
            assert!(index["records"].as_u64().unwrap()>0);
            archive::verify(&target.archive,index)?;
            passes.push(json!({"id":id,"createdAt":iso(at),"archive":target.relative,"archiveSha256":index["sha256"],
                "archiveBytes":index["bytes"],"records":index["records"]}));
            let signed=ledger::sign(&signer,count,rewrite.rewritten_count,&rewrite.bitmap,&rewrite.digest,passes)?;
            let head=signer.head(count,snapshot.head["lastMac"].clone(),rewrite.bytes,file_size(&audit));
            plan::verify_rewrite(&root,&temp,&head,&signer,&signed,&verified,&decode,None)?;
            let raw=format!("{}\n",serde_json::to_string_pretty(&head).map_err(|e|e.to_string())?);
            write_durably(&root,&target.index,format!("{}\n",persisted_json_line(index)).as_bytes())?;
            swap::rename_with_retry(&root,&temp,&events)?;
            write_durably(&root,&root.join(ledger::LEDGER),ledger::serialize(&signed).as_bytes())?;
            write_durably(&root,&root.join("events.head.json"),raw.as_bytes())?;
            codevalanche_projects::fs::write_atomic(journal.anchor_path(),raw.as_bytes()).map_err(|e|e.message)
        })();
        let changed=work.is_ok();
        (work,changed)
    }).unwrap();
    result.unwrap();
    rebuilt.unwrap().unwrap();
}
pub(crate) fn noise(seed: u64, count: usize) -> String {
    (0..count).map(|i| sha256_hex(format!("{seed}-{i}").as_bytes())).collect()
}

#[test]
fn m12_changed_staging_bytes_cannot_become_active() {
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    seed_command(&store,"old",OLD,1,&noise(1,64));
    archive_all(&store);
    let original = ledger::read_raw(&root).unwrap().unwrap();
    let history = store.read_run_full("old").unwrap();
    let at = root.clone();
    let fault = Arc::new(move |step: &str| {
        if step == "expiry-prepared" {
            let tx: Value = serde_json::from_slice(&fs::read(at.join(RECEIPT)).unwrap()).unwrap();
            let file = archive::paths(&at,tx["new"].as_str().unwrap()).archive;
            let mut bytes = fs::read(&file).unwrap();
            bytes[4] ^= 1;
            fs::write(file,bytes).unwrap();
        }
        false
    });
    let result = store.compact_journal(CompactionOptions { threshold_bytes:1, margin_bytes:0, now_ms:Some(now()), fault:Some(fault), ..Default::default() });
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(), original, "tampered staging activated");
    assert!(result.is_err());
    assert_eq!(store.read_run_full("old").unwrap(), history);
}

// Repackage a genuine v1 generation into two ordered members without changing its rows.
fn split_by_run(root: &Path, store: &RuntimeStore) {
    split_generation_by_run(root, store, 0);
}

fn split_generation_by_run(root: &Path, store: &RuntimeStore, slot: usize) {
    let signer = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    let signed = ledger::parse(&ledger::read_raw(root).unwrap().unwrap(), &signer).unwrap();
    let mut passes = signed.passes();
    let pass = &mut passes[slot];
    let id = pass["id"].as_str().unwrap().to_owned();
    let paths = archive::paths(root,&id);
    let mut index: Value = serde_json::from_slice(&fs::read(&paths.index).unwrap()).unwrap();
    let mut batches: Vec<(String, Vec<(u64,String)>)> = Vec::new();
    archive::visit_verified(&paths.archive,&index,|h,raw| {
        let run = h["r"].as_str().unwrap();
        if batches.last().is_none_or(|(old,_)| old != run) { batches.push((run.into(),Vec::new())); }
        let header = persisted_json_line(h);
        batches.last_mut().unwrap().1.push((h["n"].as_u64().unwrap(), format!("{},\"event\":{}}}\n",header.strip_suffix('}').unwrap(),raw)));
        Ok(())
    }).unwrap();
    assert!(!batches.is_empty());
    let mut bytes = Vec::new();
    let mut members = Vec::new();
    for (id, rows) in batches {
        let mut member = flate2::write::GzEncoder::new(Vec::new(),flate2::Compression::new(6));
        for (_,raw) in &rows { member.write_all(raw.as_bytes()).unwrap(); }
        let gzip = member.finish().unwrap();
        members.push(json!({"offset":bytes.len(),"bytes":gzip.len(),"firstLine":rows[0].0,"lastLine":rows.last().unwrap().0,"records":rows.len(),"runIds":[id]}));
        bytes.extend(gzip);
    }
    index["members"] = json!(members); index["bytes"]=json!(bytes.len()); index["sha256"]=json!(sha256_hex(&bytes));
    pass["archiveBytes"]=index["bytes"].clone(); pass["archiveSha256"]=index["sha256"].clone();
    fs::write(paths.archive,bytes).unwrap(); fs::write(paths.index,format!("{}\n",persisted_json_line(&index))).unwrap();
    let new = ledger::sign(&signer,signed.line_count,signed.rewritten_count,&signed.bitmap,&signed.digest,passes).unwrap();
    fs::write(root.join(ledger::LEDGER),ledger::serialize(&new)).unwrap();
}

#[test]
fn m12_later_member_preserves_global_age_priority() {
    let (_dir, store)=paced_store();
    seed_command(&store,"younger",NEWER,1,&noise(1,128));
    seed_command(&store,"older",OLD,1,&noise(2,128));
    archive_all(&store);
    let root=store.journal_root();
    split_by_run(root,&store);
    let history=store.read_run_full("younger").unwrap();
    let threshold=super::super::journal_bytes(root).unwrap()-128;
    let (log,_,_)=attempt_at_budget(&store,now(),u64::MAX,"older_in_later_member",threshold);
    assert!(log["totalAfterBytes"].as_u64().unwrap() <= threshold);
    let doc: Value=serde_json::from_str(&ledger::read_raw(root).unwrap().unwrap()).unwrap();
    assert_eq!(doc["passes"][0]["expiredDetails"], json!({"older":[4]}));
    assert_eq!(store.read_run_full("younger").unwrap(),history);
}

#[test]
fn m12_unprofitable_source_releases_space_before_the_profitable_source() {
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let unprofitable=format!("{}-first","z".repeat(153));
    seed_command(&store,&unprofitable,OLD,1,"x");
    archive_all(&store);
    seed_command(&store,"profitable",NEWER,1,&noise(8,48));
    archive_all(&store);
    let old: Value=serde_json::from_str(&ledger::read_raw(&root).unwrap().unwrap()).unwrap();
    let sizes: Vec<u64>=old["passes"].as_array().unwrap().iter().map(|p|p["archiveBytes"].as_u64().unwrap()).collect();
    assert_eq!(sizes.len(),2);
    let initial = sizes[0].max(sizes[1]) + 10;
    let original_archive: u64 = fs::read_dir(root.join("archive")).unwrap().flatten().map(|e|e.metadata().unwrap().len()).sum();
    let available = Arc::new(move |dir:&Path| {
        let allocated:u64=fs::read_dir(dir.join("archive")).unwrap().flatten().map(|e|e.metadata().unwrap().len()).sum();
        Some(initial.saturating_sub(allocated.saturating_sub(original_archive)))
    });
    let result=store.compact_journal(CompactionOptions{threshold_bytes:1, min_archivable_bytes:1, margin_bytes:0,
        now_ms:Some(now()), free_bytes:Some(available), ..Default::default()}).unwrap();
    assert_eq!(result.reason,"archive_details_expired");
    assert_eq!(store.read_run_full("profitable").unwrap()[3]["payload"]["chunk"],"");
    assert_eq!(store.read_run_full(&unprofitable).unwrap()[3]["payload"]["chunk"],"x");
}

#[test]
fn m12_incompressible_protected_journal_proves_write_lower_bound() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    let (_dir,store)=paced_store();
    seed_command(&store,"eligible",OLD,1,"small redundant diagnostic");
    let root=store.journal_root();
    let before_young=super::super::file_size(&root.join("events.jsonl"));
    seed_command(&store,"protected","2026-01-09T00:00:00Z",1,&noise(44,8192));
    let journal=super::super::file_size(&root.join("events.jsonl"));
    let protected=journal-before_young;
    let initial=super::super::journal_bytes(root).unwrap();
    let least=journal+protected;
    println!("m12_impossible_lower_bound journal={journal} protected={protected} inventory={initial} minimum_write={least} favorable_limit={}",initial+initial/2);
    assert!(least > initial+initial/2);
    let histories=store.read_run_full("protected").unwrap();
    let target=initial-128;
    let (first,_,_)=attempt_at_budget(&store,now(),u64::MAX,"incompressible_near_budget",target);
    let (second,scans,_)=attempt_at_budget(&store,now()+1000,u64::MAX,"incompressible_same_inputs",target);
    assert_eq!(store.read_run_full("protected").unwrap(), histories);
    println!("m12_protected ticks=[{},{}] second_scans={scans:?}",first["reason"],second["reason"]);
    assert!(first["cost"]["io"]["total"]["writtenBytes"].as_u64().unwrap() <= initial+initial/2,
        "a full backup plus the unchanged protected prefix already exceeds the write budget");
    assert_eq!(scans,(0,0,0,0));
    let config=crate::JournalConfig{ root_dir:root.to_owned(), owner_id:"fixture".into(), external_key:None,created_at:"2026-01-01T00:00:00Z".into() };
    drop(store);
    let reopened=RuntimeStore::open(config).unwrap();
    let (cold,cold_scans,_)=attempt_at_budget(&reopened,now()+2000,u64::MAX,"incompressible_restart",target);
    assert_eq!(cold["reason"],"write_budget_infeasible");
    assert_eq!(cold_scans,(0,0,0,0));
    assert_eq!(reopened.read_run_full("protected").unwrap(),histories);
}

#[test]
fn m12_progress_resumes_at_the_first_unread_byte_after_reopening() {
    #[cfg(windows)]
    use super::super::expiry_pacing_tests::journal_cost;
    use super::super::schedule;
    use std::sync::Mutex;
    let (_dir, store)=paced_store();
    seed_command(&store,"younger",NEWER,1,&noise(10,160));
    seed_command(&store,"older",OLD,1,&noise(22,160));
    archive_all(&store);
    let root=store.journal_root().to_owned();
    split_by_run(&root,&store);
    let raw=ledger::read_raw(&root).unwrap().unwrap();
    let source:Value=serde_json::from_str(&raw).unwrap();
    let pass=&source["passes"][0];
    let files=archive::paths(&root,pass["id"].as_str().unwrap());
    let index:Value=serde_json::from_slice(&fs::read(files.index).unwrap()).unwrap();
    let boundary=index["members"][1]["offset"].as_u64().unwrap();
    let size=index["bytes"].as_u64().unwrap();
    let file_id=files.relative;
    let budget=super::super::journal_bytes(&root).unwrap()-128;
    let tick=|store:&RuntimeStore,n| {
        let result=Mutex::new(Value::Null);
        let opts=CompactionOptions{archive_slice_bytes:boundary,threshold_bytes:budget,now_ms:Some(now()),
            min_archivable_bytes:1, margin_bytes:0, ..Default::default()};
        schedule::run_attempt(store,&schedule::Schedule{threshold_bytes:budget,..schedule::SCHEDULE},opts,true,n,false,
            &|_,_,line|*result.lock().unwrap()=line);
        result.into_inner().unwrap()
    };
    let younger=store.read_run_full("younger").unwrap();
    #[cfg(windows)]
    let start=journal_cost::Cost::get().unwrap();
    let first=tick(&store,1);
    #[cfg(windows)]
    let tick_end=journal_cost::Cost::get().unwrap();
    assert_eq!(first["reason"],"archive_checkpoint_saved","work must stop at a durable member boundary");

    assert_eq!(first["cost"]["checkpoint"]["sourceOffset"],boundary);
    assert_eq!(first["cost"]["checkpoint"]["sourceFileId"],file_id);
    let config=crate::JournalConfig{root_dir:root.clone(), owner_id:"fixture".into(), external_key:None, created_at:"2026-01-01T00:00:00Z".into()};
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(),raw);
    drop(store);
    #[cfg(windows)]
    let before_open=journal_cost::Cost::get().unwrap();
    let reopened=RuntimeStore::open(config).unwrap();
    #[cfg(windows)]
    let after_open=journal_cost::Cost::get().unwrap();
    let second=tick(&reopened,2);
    #[cfg(windows)]
    let end=journal_cost::Cost::get().unwrap();
    #[cfg(windows)]
    println!("m14_process_windows case=archive_resume process={}",json!({
        "tick1":tick_end.since(&start),"betweenTicks":before_open.since(&tick_end),
        "open":after_open.since(&before_open),"tick2":end.since(&after_open),"whole":end.since(&start)}));
    assert_eq!(second["reason"],"archive_details_expired");
    for (tick,begin,end) in [(&first,0,boundary),(&second,boundary,size)] {
        let mut cursor=begin;
        for transfer in tick["cost"]["io"]["transfers"].as_array().unwrap() {
            if transfer["fileId"]==file_id && transfer["readBytes"].as_u64().unwrap()>0 {
                assert_eq!(transfer["offset"],cursor);
                cursor+=transfer["readBytes"].as_u64().unwrap();
            }
        }
        assert_eq!(cursor,end);
    }
    assert_eq!(reopened.read_run_full("younger").unwrap(),younger);
    assert_eq!(reopened.read_run_full("older").unwrap()[3]["payload"]["chunk"],"");
    for key in ["readBytes","writtenBytes"] {
        let total=first["cost"]["io"]["total"][key].as_u64().unwrap()+second["cost"]["io"]["total"][key].as_u64().unwrap();
        assert_eq!(second["cost"]["io"]["cumulative"][key],total);
        assert!(total<=second["cost"]["limits"][key].as_u64().unwrap());
    }
    println!("m12_checkpoint_sample source={file_id} boundary={boundary} length={size} tick1={} tick2={}",first["cost"],second["cost"]);
}


#[test]
fn m12_authenticates_streamed_destination_and_preserves_source_after_reopening() {
    use super::super::expiry_pacing_tests::attempt_at_budget_with_hook;
    use std::io::{Read, Seek, SeekFrom};
    use std::sync::atomic::{AtomicU64, Ordering};
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    // The two v1 members together exceed the physical four-MiB RAM cache.
    for (run,at,seed) in [("younger",NEWER,11),("older",OLD,22)] {
        let append = |kind, payload:Value| {
            assert!(persisted_json_line(&payload).len() + 1024 < 1024 * 1024);
            store.append(run,kind,&payload,at).unwrap();
        };
        append("run.started",json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}));
        for n in 0..32 {
            let tool=json!({"toolCallId":format!("call-{n}"),"capabilityId":"shell.run","providerId":"fixture"});
            let body=noise(seed*32+n,2000);
            let mut request=tool.clone();
            request["input"]=json!({"prompt":format!("prompt {run} {n}")}); request["cancelPolicy"]=json!("reversible");
            append("tool.requested",request); append("tool.started",tool.clone());
            let mut event=tool.clone(); event["chunk"]=json!(body); append("tool.stderr",event);
            let mut message=tool.clone(); message["chunk"]=json!(format!(r#"{{"type":"assistant","text":"message {run} {n}"}}"#));
            append("tool.stdout",message);
            let mut result=tool; result["output"]=json!({"stderr":body,"assistantMessage":format!("result {run} {n}")});
            append("tool.resolved",result);
        }
        append("run.finished",json!({"summary":"finished"}));
    }
    archive_all(&store);
    split_by_run(&root,&store);
    let original=ledger::read_raw(&root).unwrap().unwrap();
    let doc:Value=serde_json::from_str(&original).unwrap();
    let archive_len=doc["passes"][0]["archiveBytes"].as_u64().unwrap();
    println!("m12_spill_seed runs=2 tools_per_run=32 bytes_per_chunk=128000 gzip={archive_len}");
    assert!(archive_len>4*1024*1024 && archive_len<CompactionOptions::default().archive_slice_bytes);
    let histories=[store.read_run_full("younger").unwrap(),store.read_run_full("older").unwrap()];
    let threshold=super::super::journal_bytes(&root).unwrap()-2048;
    let spill_len=Arc::new(AtomicU64::new(0));
    let observed=spill_len.clone();
    let at=root.clone();
    let fault=Arc::new(move |step:&str| {
        if step=="expiry-output-staged" {
            let tx:Value=serde_json::from_slice(&fs::read(at.join(RECEIPT)).unwrap()).unwrap();
            let scratch=archive::paths(&at,tx["new"].as_str().unwrap()).archive;
            assert!(!scratch.with_extension("order.tmp").exists());
            let mut external=fs::OpenOptions::new().read(true).write(true).open(scratch).unwrap();
            let n=external.metadata().unwrap().len();
            println!("m14_streamed_destination bytes={n}");
            observed.store(n,Ordering::SeqCst);
            let mut byte=[0];
            external.seek(SeekFrom::Start(n/2)).unwrap();
            external.read_exact(&mut byte).unwrap();
            external.seek(SeekFrom::Start(n/2)).unwrap();
            byte[0]^=1;
            external.write_all(&byte).unwrap();
            external.sync_all().unwrap();
        }
        false
    });
    let (bad,_,_)=attempt_at_budget_with_hook(&store,now(),u64::MAX,"spill_corrupt",threshold,Some(fault));
    assert_eq!(bad["reason"],"expiry_destination_digest_mismatch");
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(),original);
    let scratch_bytes=spill_len.load(Ordering::SeqCst);
    assert!(scratch_bytes>0);
    let config=crate::JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:OLD.into()};
    drop(store);
    let reopened=RuntimeStore::open(config).unwrap();
    for (id,expected) in ["younger","older"].into_iter().zip(&histories) {
        assert_eq!(&reopened.read_run_full(id).unwrap(),expected);
    }
    let (good,_,rewrites)=attempt_at_budget(&reopened,now(),u64::MAX,"spill_valid",threshold);
    assert_eq!(good["reason"],"archive_details_expired");
    assert_eq!(rewrites,1);
    assert_eq!(reopened.read_run_full("younger").unwrap(),histories[0]);
    let older=reopened.read_run_full("older").unwrap();
    for (actual, prior) in older.iter().zip(&histories[1]) {
        if prior["kind"]=="tool.stderr" {
            assert_eq!(actual["payload"]["chunk"],"");
        } else {
            assert_eq!(actual,prior);
        }
    }
    assert_eq!(older.len(),histories[1].len());
    let files=good["cost"]["io"]["byFile"].as_object().unwrap();
    assert!(files.keys().all(|id|!id.contains("order.tmp")));
    println!("m14_streamed gzip={archive_len} damaged_destination={scratch_bytes} io={} limits={} cpu={} encodes={}",
        good["cost"]["io"]["total"],good["cost"]["limits"],good["cost"]["process"],
        super::super::expiry_stream::TRIAL_ENCODINGS.with(|v|v.get()));
}

#[test]
fn m12_age_priority_spans_overlapping_generations() {
    let (_dir,store)=paced_store();
    seed_command(&store,"first",OLD,1,&noise(1,8));
    seed_command(&store,"last","2026-01-03T00:00:00Z",1,&noise(3,384));
    archive_all(&store);
    seed_command(&store,"middle",NEWER,1,&noise(2,384));
    archive_all(&store);
    let root=store.journal_root();
    let before=super::super::journal_bytes(root).unwrap();
    let latest=store.read_run_full("last").unwrap();
    let expected=[store.read_run_full("first").unwrap(),store.read_run_full("middle").unwrap(),latest.clone()];
    let config=crate::JournalConfig{root_dir:root.to_owned(),owner_id:"fixture".into(),external_key:None,created_at:OLD.into()};
    let target=before-2048;
    let (line,_,_)=attempt_at_budget(&store,now()+super::super::DAY_MS,u64::MAX,"age_across_generations",target);
    assert_eq!(line["reason"],"archive_details_expired");
    assert!(line["totalAfterBytes"].as_u64().unwrap()<=target);
    assert_eq!(store.read_run_full("middle").unwrap()[3]["payload"]["chunk"],"");
    assert_eq!(store.read_run_full("last").unwrap(),latest,"younger data replaced while an older profitable source was available");
    let doc:Value=serde_json::from_str(&ledger::read_raw(root).unwrap().unwrap()).unwrap();
    let markers:Vec<_>=doc["passes"].as_array().unwrap().iter().map(|p|p["expiredDetails"].clone()).collect();
    println!("m12_overlap_selected canonical={} before={before} target={target} after={}",json!(markers),line["totalAfterBytes"]);
    assert_eq!(markers,vec![json!({"first":[4]}),json!({"middle":[4]})]);
    drop(store);
    let reopened=RuntimeStore::open(config).unwrap();
    for ((name,expired),mut history) in [("first",true),("middle",true),("last",false)].into_iter().zip(expected) {
        if expired {history[3]["payload"]["chunk"]=json!("");}
        assert_eq!(reopened.read_run_full(name).unwrap(),history);
    }
}

#[test]
fn m12_two_profitable_generations_make_progress_with_room_for_one() {
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    for (run,at,seed) in [("older",OLD,81),("younger",NEWER,82)] {
        seed_command(&store,run,at,1,&noise(seed,160));
        archive_all(&store);
    }
    let source:Value=serde_json::from_str(&ledger::read_raw(&root).unwrap().unwrap()).unwrap();
    let passes=source["passes"].as_array().unwrap();
    assert_eq!(passes.len(),2);
    let capacity=passes.iter().map(|p|p["archiveBytes"].as_u64().unwrap()).max().unwrap()+8;
    let archive_bytes=|dir:&Path|fs::read_dir(dir.join("archive")).unwrap().map(|e|e.unwrap().metadata().unwrap().len()).sum::<u64>();
    let original=archive_bytes(&root);
    let observed=Arc::new(std::sync::Mutex::new(Vec::new()));
    let trace=observed.clone();
    let available=Arc::new(move |dir:&Path| {
        let free=(original+capacity).saturating_sub(archive_bytes(dir));
        trace.lock().unwrap().push(free);
        Some(free)
    });
    let options=||CompactionOptions{threshold_bytes:1,min_archivable_bytes:1,margin_bytes:0,now_ms:Some(now()),
        free_bytes:Some(available.clone()),..Default::default()};
    let first=store.compact_journal(options()).unwrap();
    let g_old=passes[0]["archiveBytes"].as_u64().unwrap();
    let g_young=passes[1]["archiveBytes"].as_u64().unwrap();
    let observations=observed.lock().unwrap().clone();
    let free_second=*observations.iter().find(|&&n|n<capacity).expect("staged destination must reduce available space");
    println!("m12_space_admissions G_old={g_old} G_young={g_young} F0={capacity} P={} F1={free_second} samples={observations:?}",capacity-free_second);
    assert!(g_old<=capacity && g_young<=capacity && g_young>free_second);
    let removed=|s:&RuntimeStore,id:&str|s.read_run_full(id).unwrap()[3]["payload"]["chunk"]=="";
    assert!(removed(&store,"older")||root.join(super::super::expiry_checkpoint::CURSOR).exists(),
        "a whole pass was discarded with a feasible first destination: {}",first.reason);
    let config=crate::JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:OLD.into()};
    drop(store);
    let reopened=RuntimeStore::open(config).unwrap();
    let second=reopened.compact_journal(options()).unwrap();
    assert!(removed(&reopened,"older")&&removed(&reopened,"younger"),"no forward progress after reopen: {}",second.reason);
}

struct ResumeFixture {
    _dir: tempfile::TempDir,
    store: Arc<RuntimeStore>,
    root: std::path::PathBuf,
    source: String,
    boundary: u64,
    threshold: u64,
    original: String,
    histories: [Vec<Value>; 3],
    audit: Vec<u8>,
}

impl ResumeFixture {
    fn new() -> Self {
        Self::with_size(160)
    }
    fn with_size(size: usize) -> Self {
        let (_dir, store) = paced_store();
        for (id, at, seed) in [("younger", NEWER, 10), ("older", OLD, 22)] {
            seed_command_text(
                &store,
                id,
                at,
                1,
                &noise(seed, size),
                &format!("{id} prompt"),
                &format!("{id} archived message"),
                &format!("{id} resolved result"),
            );
        }
        // Both archived runs remain eligible and exercise the age ordering.
        // This separate terminal run is one day old at the scheduler clock.
        seed_command_text(
            &store,
            "recent",
            RECENT,
            1,
            &noise(33, 256),
            "recent prompt",
            "recent archived message",
            "recent resolved result",
        );
        let histories = ["older", "younger", "recent"].map(|id| store.read_run_full(id).unwrap());
        let audit = fs::read(store.journal_root().join("events.audit.jsonl")).unwrap();
        archive_all(&store);
        let root = store.journal_root().to_owned();
        split_by_run(&root, &store);
        let original = ledger::read_raw(&root).unwrap().unwrap();
        let signed: Value = serde_json::from_str(&original).unwrap();
        let paths = archive::paths(&root, signed["passes"][0]["id"].as_str().unwrap());
        let index: Value = serde_json::from_slice(&fs::read(paths.index).unwrap()).unwrap();
        let boundary = index["members"][1]["offset"].as_u64().unwrap();
        let threshold = super::super::journal_bytes(&root).unwrap() - 128;
        Self {
            _dir,
            store,
            root,
            source: paths.relative,
            boundary,
            threshold,
            original,
            histories,
            audit,
        }
    }
    fn reopen(self) -> Self {
        let Self {
            _dir,
            store,
            root,
            source,
            boundary,
            threshold,
            original,
            histories,
            audit,
        } = self;
        drop(store);
        let store = RuntimeStore::open(crate::JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture".into(),
            external_key: None,
            created_at: OLD.into(),
        })
        .unwrap();
        Self {
            _dir,
            store,
            root,
            source,
            boundary,
            threshold,
            original,
            histories,
            audit,
        }
    }
    fn check_history(&self, published: bool) {
        for (i, id) in ["older", "younger", "recent"].into_iter().enumerate() {
            let actual = self.store.read_run_full(id).unwrap();
            let original = &self.histories[i];
            let terminal = actual.last().unwrap();
            assert_eq!(terminal["kind"], "run.finished");
            let stamp = super::super::parse_iso(terminal["ts"].as_str().unwrap()).unwrap();
            let cutoff = now() - 7 * super::super::DAY_MS;
            if id == "recent" {
                assert_eq!(terminal["ts"], RECENT);
                assert!(cutoff < stamp && stamp <= now());
            } else {
                assert!(stamp < cutoff);
            }
            assert_eq!(
                actual[1]["payload"]["input"]["prompt"],
                format!("{id} prompt")
            );
            assert_eq!(actual[4]["kind"], "tool.stdout");
            let msg: Value =
                serde_json::from_str(actual[4]["payload"]["chunk"].as_str().unwrap()).unwrap();
            assert_eq!(msg["text"], format!("{id} archived message"));
            assert_eq!(actual[5]["kind"], "tool.resolved");
            assert_eq!(
                actual[5]["payload"]["output"]["assistantMessage"],
                format!("{id} resolved result")
            );
            assert_eq!(actual[5], original[5]);
            if id == "older" && published {
                assert_eq!(&actual[..3], &original[..3]);
                assert_eq!(&actual[4..], &original[4..]);
                assert_eq!(actual[3]["payload"]["chunk"], "");
            } else {
                assert_eq!(&actual, original);
            }
        }
        assert_eq!(
            fs::read(self.root.join("events.audit.jsonl")).unwrap(),
            self.audit
        );
    }
    fn tick(&self, tick: u32, free: u64, hook: Option<super::super::FaultHook>) -> Value {
        scheduled_slice(&self.store,self.threshold,self.boundary,tick,free,hook)
    }
}

fn scheduled_slice(
    store: &RuntimeStore,
    threshold: u64,
    slice: u64,
    tick: u32,
    free: u64,
    hook: Option<super::super::FaultHook>,
) -> Value {
    scheduled_slice_at(store, threshold, slice, tick, free, hook, now())
}

fn scheduled_slice_at(
    store: &RuntimeStore,
    threshold: u64,
    slice: u64,
    tick: u32,
    free: u64,
    hook: Option<super::super::FaultHook>,
    at: i64,
) -> Value {
    use super::super::schedule;
    use std::sync::Mutex;
    let result = Mutex::new(Value::Null);
    let options = CompactionOptions {
        threshold_bytes: threshold,
        archive_slice_bytes: slice,
        margin_bytes: 0,
        now_ms: Some(at),
        min_archivable_bytes: 1,
        free_bytes: Some(Arc::new(move |_| Some(free))),
        fault: hook,
        ..Default::default()
    };
    schedule::run_attempt(
        store,
        &schedule::Schedule {
            threshold_bytes: threshold,
            ..schedule::SCHEDULE
        },
        options,
        true,
        tick,
        false,
        &|_, _, line| *result.lock().unwrap() = line,
    );
    result.into_inner().unwrap()
}

#[test]
fn m12_space_loss_keeps_the_same_confirmed_member_across_ticks() {
    let f=ResumeFixture::new();
    let first=f.tick(1,u64::MAX,None);
    assert_eq!(first["reason"],"archive_checkpoint_saved");
    let wait=f.tick(2,0,None);
    assert_eq!(wait["reason"],"archive_checkpoint_waiting_for_space");
    assert_eq!(wait["cost"]["checkpoint"]["sourceOffset"],f.boundary);
    assert!(wait["cost"]["io"]["transfers"].as_array().unwrap().iter().all(|t|t["fileId"]!=f.source));
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(),f.original);
    let f=f.reopen();
    let last=f.tick(3,u64::MAX,None);
    assert_eq!(last["reason"],"archive_details_expired");
    let mut reads=last["cost"]["io"]["transfers"].as_array().unwrap().iter().filter(|t|t["fileId"]==f.source);
    assert_eq!(reads.next().unwrap()["offset"],f.boundary);
    for field in ["readBytes","writtenBytes"] {
        let exact:u64=[&first,&wait,&last].into_iter().map(|r|r["cost"]["io"]["total"][field].as_u64().unwrap()).sum();
        assert_eq!(last["cost"]["io"]["cumulative"][field],exact);
    }
}

#[test]
fn m12_invalid_progress_files_settle_the_signed_intent() {
    use super::super::expiry_checkpoint::{CURSOR,PLAN,WORK};
    for name in [PLAN,CURSOR,WORK] {
        let f=ResumeFixture::new();
        let ancient=f.store.read_run_full("older").unwrap();
        let younger=f.store.read_run_full("younger").unwrap();
        assert_eq!(f.tick(1,u64::MAX,None)["reason"],"archive_checkpoint_saved");
        if name==WORK {
            let path=f.root.join(WORK);
            let mut value:Value=serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            value["mac"]=json!("0".repeat(64));
            fs::write(path,persisted_json_line(&value)).unwrap();
        } else {fs::write(f.root.join(name),b"invalid").unwrap();}
        let f=f.reopen();
        f.check_history(false);
        let result=f.tick(2,u64::MAX,None);
        assert_eq!(result["reason"],"archive_checkpoint_recovered");
        assert!(!f.root.join(RECEIPT).exists());
        assert!(!f.root.join(super::super::expiry_checkpoint::CURSOR).exists());
        assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(),f.original);
        assert!([CURSOR,PLAN,WORK].iter().all(|name|!f.root.join(name).exists()));
        let f=f.reopen();
        assert_eq!(f.store.read_run_full("older").unwrap(),ancient);
        assert_eq!(f.store.read_run_full("younger").unwrap(),younger);
        f.check_history(false);
    }
}

#[test]
fn m12_review_initial_cursor_resumes_the_same_signed_plan() {
    use super::super::expiry_checkpoint::{self,CURSOR,PLAN,WORK};
    let f=ResumeFixture::new();
    let first=f.tick(1,u64::MAX,Some(Arc::new(|step|step=="expiry-initial-cursor")));
    assert!(first["reason"].as_str().unwrap().contains("expiry-initial-cursor"),"{}",first["reason"]);
    let signer=f.store.compaction_exclusive(|j|j.record_verifier()).unwrap();
    let initial=expiry_checkpoint::read(&f.root,CURSOR,&signer).unwrap();
    assert_eq!(initial["budget"]["tick"],0);
    assert_eq!(initial["budget"]["checkpoint"]["sourceOffset"],0);
    assert!(!f.root.join(WORK).exists());
    let intent=fs::read(f.root.join(RECEIPT)).unwrap();
    let plan=fs::read(f.root.join(PLAN)).unwrap();
    let f=f.reopen();
    f.check_history(false);
    let next=f.tick(2,u64::MAX,None);
    assert_eq!(next["reason"],"archive_checkpoint_saved");
    assert_eq!(fs::read(f.root.join(RECEIPT)).unwrap(),intent);
    assert_eq!(fs::read(f.root.join(PLAN)).unwrap(),plan);
    assert_eq!(next["cost"]["checkpoint"]["sourceOffset"],f.boundary);
    let first_read=next["cost"]["io"]["transfers"].as_array().unwrap().iter().find(|t|t["fileId"]==f.source).unwrap();
    assert_eq!(first_read["offset"],0);
    for k in ["readBytes","writtenBytes"] {
        let physical=first["cost"]["io"]["total"][k].as_u64().unwrap()+next["cost"]["io"]["total"][k].as_u64().unwrap();
        let conservative=next["cost"]["io"]["conservativeCumulative"][k].as_u64().unwrap();
        assert!(physical<=conservative && conservative<=next["cost"]["limits"][k].as_u64().unwrap());
    }
    let f=f.reopen();
    f.check_history(false);
    assert_eq!(f.tick(3,u64::MAX,None)["reason"],"archive_details_expired");
    f.reopen().check_history(true);
}

#[test]
fn m12_review_publication_recovers_a_valid_predecessor_on_its_own_budget() {
    use super::super::cost;
    let f=ResumeFixture::new();
    assert_eq!(f.tick(1,u64::MAX,None)["reason"],"archive_checkpoint_saved");
    let source=f.root.clone();
    let owner=std::sync::Mutex::new(None);
    let stop=f.tick(2,u64::MAX,Some(Arc::new(move|step| {
        if step=="expiry-prepared" {*owner.lock().unwrap()=Some(cost::handle().unwrap());}
        if step=="expiry-destination-verified" {
            let bytes=fs::read(source.join(RECEIPT)).unwrap();
            let tx:Value=serde_json::from_slice(&bytes).unwrap();
            let new=archive::paths(&source,tx["new"].as_str().unwrap());
            let old=archive::paths(&source,tx["old"].as_str().unwrap());
            let n=fs::metadata(new.archive).unwrap().len()+fs::metadata(new.index).unwrap().len();
            let extra=2048;
            assert!(fs::metadata(old.archive).unwrap().len()>extra);
            let detection=bytes.len() as u64+fs::metadata(source.join(ledger::LEDGER)).unwrap().len()+n+extra;
            owner.lock().unwrap().as_ref().unwrap().leave_publication_read_room(detection);
        }
        step=="expiry-published"
    })));
    assert!(stop["reason"].as_str().unwrap().contains("expiry-published"),"{stop}");
    assert_ne!(ledger::read_raw(&f.root).unwrap().unwrap(),f.original);
    let tx:Value=serde_json::from_slice(&fs::read(f.root.join(RECEIPT)).unwrap()).unwrap();
    let new=archive::paths(&f.root,tx["new"].as_str().unwrap());
    let old=archive::paths(&f.root,tx["old"].as_str().unwrap());
    let mut gzip=fs::read(&new.archive).unwrap();
    gzip[4]^=1;
    fs::write(&new.archive,gzip).unwrap();
    let d=[new.archive,new.index,old.archive,old.index,f.root.join(RECEIPT),f.root.join(ledger::LEDGER)]
        .iter().map(|p|fs::metadata(p).unwrap().len()).sum::<u64>();
    let f=f.reopen();
    let cold=f.tick(3,u64::MAX,None);
    assert_eq!(cold["reason"],"expiry_destination_digest_mismatch","{cold}");
    assert_eq!(cold["cost"]["io"]["recoveryJob"],json!({"declaredBytes":d,"readLimit":3*d,"writeLimit":d+d/2}));
    for (key,limit) in [("readBytes",3*d),("writtenBytes",d+d/2)] {
        let used=cold["cost"]["io"]["conservativeCumulative"][key].as_u64().unwrap();
        assert!(used<=limit && used>=cold["cost"]["io"]["total"][key].as_u64().unwrap());
    }
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(),f.original);
    f.reopen().check_history(false);
}

#[test]
fn m12_signed_quantum_reaches_first_member_before_timeout() {
    use super::super::expiry_checkpoint::{self, CURSOR, PLAN};
    let f = ResumeFixture::new();
    let (done, result) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let root = f.root.clone();
        let signer = f
            .store
            .compaction_exclusive(|j| j.record_verifier())
            .unwrap();
        let line = f.tick(
            1,
            u64::MAX,
            Some(Arc::new(move |step| {
                if step != "expiry-before-member-read" {
                    return false;
                }
                assert!(root.join(PLAN).is_file() && root.join(CURSOR).is_file());
                assert!(expiry_checkpoint::ticket(&root, &signer).unwrap().is_some());
                true
            })),
        );
        done.send(line).unwrap();
    });
    let line = result
        .recv_timeout(Duration::from_secs(20))
        .expect("recursive cost mutex before the first member");
    worker.join().unwrap();
    assert!(line["reason"]
        .as_str()
        .unwrap()
        .contains("expiry-before-member-read"));
}

#[test]
fn m12_repeated_cold_bootstrap_interruptions_debit_distinct_bytes() {
    use super::super::expiry_checkpoint::{CURSOR, WORK};
    let mut f = ResumeFixture::with_size(1024);
    let first = f.tick(1, u64::MAX, None);
    assert_eq!(first["reason"], "archive_checkpoint_saved");
    let controls = [WORK, CURSOR].map(|name| fs::read(f.root.join(name)).unwrap());
    let full = f.store.read_run_full("older").unwrap();
    let mut actual = [
        first["cost"]["io"]["total"]["readBytes"].as_u64().unwrap(),
        first["cost"]["io"]["total"]["writtenBytes"]
            .as_u64()
            .unwrap(),
    ];
    for tick in 2..=4 {
        f = f.reopen();
        f.check_history(false);
        let line = f.tick(
            tick,
            u64::MAX,
            Some(Arc::new(|s| s == "expiry-bootstrap-controls")),
        );
        assert!(
            line["reason"]
                .as_str()
                .unwrap()
                .contains("expiry-bootstrap-controls"),
            "{line}"
        );
        assert_eq!(
            [WORK, CURSOR].map(|name| fs::read(f.root.join(name)).unwrap()),
            controls
        );
        assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), f.original);
        let io = &line["cost"]["io"];
        for (i, k) in ["readBytes", "writtenBytes"].iter().copied().enumerate() {
            actual[i] += io["total"][k].as_u64().unwrap();
            let charged = io["conservativeCumulative"][k].as_u64().unwrap();
            assert!(
                actual[i] <= charged && charged <= line["cost"]["limits"][k].as_u64().unwrap(),
                "{line}"
            );
        }
        assert!(!io["transfers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["fileId"] == f.source));
    }
    let f = f.reopen();
    f.check_history(false);
    assert_eq!(f.store.read_run_full("older").unwrap(), full);
}

fn stop_after_publication(f: &ResumeFixture) -> (Value, String) {
    assert_eq!(
        f.tick(1, u64::MAX, None)["reason"],
        "archive_checkpoint_saved"
    );
    let stop = f.tick(
        2,
        u64::MAX,
        Some(Arc::new(|step| step == "expiry-published")),
    );
    assert!(
        stop["reason"]
            .as_str()
            .unwrap()
            .contains("expiry-published"),
        "{stop}"
    );
    let active = ledger::read_raw(&f.root).unwrap().unwrap();
    assert_ne!(active, f.original);
    (
        serde_json::from_slice(&fs::read(f.root.join(RECEIPT)).unwrap()).unwrap(),
        active,
    )
}

#[test]
fn m12_invalid_work_after_publication_verifies_and_retires_only_the_old_copy() {
    let f = ResumeFixture::new();
    let younger = f.store.read_run_full("younger").unwrap();
    let older = f.store.read_run_full("older").unwrap();
    let (tx, active) = stop_after_publication(&f);
    let next = archive::paths(&f.root, tx["new"].as_str().unwrap());
    let prior = archive::paths(&f.root, tx["old"].as_str().unwrap());
    fs::write(
        f.root.join(super::super::expiry_checkpoint::WORK),
        b"invalid",
    )
    .unwrap();
    let f = f.reopen();
    f.check_history(true);
    let line = f.tick(3, u64::MAX, None);
    assert_eq!(line["reason"], "archive_generation_recovered", "{line}");
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), active);
    assert!(next.archive.is_file() && next.index.is_file());
    assert!(!prior.archive.exists() && !prior.index.exists() && !f.root.join(RECEIPT).exists());
    let f = f.reopen();
    f.check_history(true);
    assert_eq!(f.store.read_run_full("younger").unwrap(), younger);
    let restored = f.store.read_run_full("older").unwrap();
    assert_eq!(restored.len(), older.len());
    assert_eq!(restored[3]["payload"]["chunk"], "");
    for (i, row) in restored.iter().enumerate().filter(|(i, _)| *i != 3) {
        assert_eq!(row, &older[i]);
    }
}

#[test]
fn m12_pre_balance_intents_with_invalid_work_settle_both_generations() {
    use super::super::expiry_checkpoint::{self, CURSOR, PLAN, WORK};
    for published in [false, true] {
        let f = ResumeFixture::new();
        if published {
            stop_after_publication(&f);
        } else {
            assert_eq!(
                f.tick(1, u64::MAX, None)["reason"],
                "archive_checkpoint_saved"
            );
        }
        let active = ledger::read_raw(&f.root).unwrap();
        let signer = f
            .store
            .compaction_exclusive(|j| j.record_verifier())
            .unwrap();
        let path = f.root.join(RECEIPT);
        let mut tx: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        tx.as_object_mut().unwrap().shift_remove("ioBalance");
        tx.as_object_mut().unwrap().shift_remove("mac");
        tx["mac"] = json!(signer.sign(DOMAIN, &tx));
        fs::write(&path, persisted_json_line(&tx)).unwrap();
        for name in [CURSOR, PLAN] {
            let mut control = expiry_checkpoint::read(&f.root, name, &signer).unwrap();
            control["intent"] = tx["mac"].clone();
            let confirmed = control.as_object_mut().unwrap().shift_remove("confirmed");
            let mut envelope = expiry_checkpoint::envelope(name, &control, &signer).unwrap();
            if let Some(counts) = confirmed {
                envelope["confirmed"] = counts;
            }
            fs::write(
                f.root.join(name),
                expiry_checkpoint::signed_bytes(envelope, &signer).unwrap(),
            )
            .unwrap();
        }
        fs::write(f.root.join(WORK), b"invalid").unwrap();
        super::super::cost::remove_balance_for_legacy_fixture(&f.root, &signer);
        let f = f.reopen();
        f.check_history(published);
        let line = f.tick(3, u64::MAX, None);
        assert_eq!(line["reason"], "archive_generation_recovered", "{line}");
        assert_eq!(line["cost"]["io"]["priorCostKnown"], false);
        assert_eq!(ledger::read_raw(&f.root).unwrap(), active);
        assert!(!path.exists());
        f.reopen().check_history(published);
    }
}

#[test]
fn m12_valid_v1_rolls_back_and_cleans_up_after_cold_reopen() {
    let f = ResumeFixture::new();
    let histories = ["older", "younger"].map(|id| f.store.read_run_full(id).unwrap());
    let (tx, _) = stop_after_publication(&f);
    let new = archive::paths(&f.root, tx["new"].as_str().unwrap());
    let old = archive::paths(&f.root, tx["old"].as_str().unwrap());
    let mut gzip = fs::read(&new.archive).unwrap();
    gzip[4] ^= 1;
    fs::write(&new.archive, gzip).unwrap();
    let f = f.reopen();
    let rollback = f.tick(3, u64::MAX, None);
    assert_eq!(
        rollback["reason"], "expiry_destination_digest_mismatch",
        "{rollback}"
    );
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), f.original);
    let f = f.reopen();
    assert_eq!(
        ["older", "younger"].map(|id| f.store.read_run_full(id).unwrap()),
        histories
    );
    f.check_history(false);
    assert_eq!(
        f.tick(4, u64::MAX, None)["reason"],
        "archive_generation_recovered"
    );
    assert!(old.archive.is_file() && old.index.is_file());
    assert!(!new.archive.exists() && !new.index.exists() && !f.root.join(RECEIPT).exists());
    let f = f.reopen();
    f.check_history(false);
    assert_eq!(
        ["older", "younger"].map(|id| f.store.read_run_full(id).unwrap()),
        histories
    );
}

#[test]
fn m12_published_valid_destination_under_tight_budget_defers_without_rollback() {
    let f = ResumeFixture::new();
    let (tx, active) = stop_after_publication(&f);
    let new = archive::paths(&f.root, tx["new"].as_str().unwrap());
    let old = archive::paths(&f.root, tx["old"].as_str().unwrap());
    let gzip = fs::read(&new.archive).unwrap();
    let index = fs::read(&new.index).unwrap();
    let room = fs::metadata(f.root.join(RECEIPT)).unwrap().len()
        + active.len() as u64
        + index.len() as u64
        + 768;
    assert!(gzip.len() > 768);
    let signer = f
        .store
        .compaction_exclusive(|j| j.record_verifier())
        .unwrap();
    super::super::cost::leave_recovery_read_room(&f.root, &signer, room);
    let f = f.reopen();
    let line = f.tick(3, u64::MAX, None);
    assert_eq!(
        line["reason"], "archive_checkpoint_budget_exhausted",
        "{line}"
    );
    let transfers = line["cost"]["io"]["transfers"].as_array().unwrap();
    assert!(transfers
        .iter()
        .any(|t| t["fileId"] == new.relative && t["readBytes"].as_u64().unwrap() > 0));
    assert!(!transfers.iter().any(|t| t["fileId"] == old.relative));
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), active);
    assert!(old.archive.is_file() && old.index.is_file() && f.root.join(RECEIPT).is_file());
    assert_eq!(fs::read(new.archive).unwrap(), gzip);
    assert_eq!(fs::read(new.index).unwrap(), index);
    f.reopen().check_history(true);
}

#[test]
fn m12_recovery_refuses_an_invalid_old_v1_member_index_before_rollback() {
    let f=ResumeFixture::new();
    assert_eq!(f.tick(1,u64::MAX,None)["reason"],"archive_checkpoint_saved");
    let stopped=f.tick(2,u64::MAX,Some(Arc::new(|step|step=="expiry-published")));
    assert!(stopped["reason"].as_str().unwrap().contains("expiry-published"));
    let active=ledger::read_raw(&f.root).unwrap().unwrap();
    assert_ne!(active,f.original);
    let tx:Value=serde_json::from_slice(&fs::read(f.root.join(RECEIPT)).unwrap()).unwrap();
    let old=archive::paths(&f.root,tx["old"].as_str().unwrap());
    let new=archive::paths(&f.root,tx["new"].as_str().unwrap());
    let mut ix:Value=serde_json::from_slice(&fs::read(&old.index).unwrap()).unwrap();
    ix["members"][0]["offset"]=json!(ix["bytes"].as_u64().unwrap()+1);
    fs::write(&old.index,serde_json::to_vec(&ix).unwrap()).unwrap();
    let mut gzip=fs::read(&new.archive).unwrap();
    gzip[4]^=1;
    fs::write(&new.archive,gzip).unwrap();
    let result=f.tick(3,u64::MAX,None);
    assert_eq!(result["outcome"],"failed");
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(),active,"a corrupted v1 index became the rollback generation");
    assert!(f.root.join(RECEIPT).is_file()&&old.archive.is_file()&&new.archive.is_file());
}

#[test]
fn m12_crash_witness_separates_issued_reads_from_the_durable_frontier() {
    use std::sync::atomic::{AtomicU64,Ordering};
    for barrier in ["expiry-before-member-read","expiry-member-read","expiry-output-member-written","expiry-checkpoint"] {
        let f=ResumeFixture::new();
        let signer=f.store.compaction_exclusive(|j|j.record_verifier()).unwrap();
        let observed=Arc::new(AtomicU64::new(0));
        let at=observed.clone();
        let target=f.root.join(&f.source);
        let id=serde_json::from_str::<Value>(&f.original).unwrap()["passes"][0]["id"].as_str().unwrap().to_owned();
        let ix=fs::metadata(archive::paths(&f.root,&id).index).unwrap().len();
        expiry_policy::metrics::GENERATIONS.with_borrow_mut(|s|s.clear());
        let fail=f.tick(1,u64::MAX,Some(Arc::new(move|step|{
            if step!=barrier {return false;}
            // This witness is fed by the physical member reader independently
            // of the budget observer, whose signed counters may lag the syscall.
            let read=expiry_policy::metrics::GENERATIONS.with_borrow(|s|s.get(&id).map_or(0,|v|v.read));
            at.store(read-ix,Ordering::SeqCst);
            true
        })));
        assert!(fail["reason"].as_str().unwrap().contains(barrier));
        let spent=observed.load(Ordering::SeqCst);
        assert_eq!(spent,if barrier=="expiry-before-member-read" {0}else{f.boundary});
        let saved=super::super::expiry_checkpoint::read(&f.root,super::super::expiry_checkpoint::CURSOR,&signer).unwrap();
        let durable=saved["budget"]["checkpoint"]["sourceOffset"].as_u64().unwrap();
        assert_eq!(durable,if barrier=="expiry-checkpoint"{f.boundary}else{0});
        let f=f.reopen();
        f.check_history(false);
        let resumed=f.tick(2,u64::MAX,None);
        let reads=resumed["cost"]["io"]["transfers"].as_array().unwrap();
        let first=reads.iter().find(|t|t["fileId"]==f.source && t["readBytes"].as_u64().unwrap()>0).unwrap();
        assert_eq!(first["offset"],durable);
        assert!(target.is_file()||resumed["reason"]=="archive_details_expired");
        let uncertain=resumed["cost"]["io"]["unconfirmedUpperBound"]["readBytes"].as_u64().unwrap();
        if barrier=="expiry-checkpoint" {assert_eq!(uncertain,0);} else {assert!(uncertain>=spent);}
        for key in ["readBytes","writtenBytes"] {
            let actual=resumed["cost"]["io"]["total"][key].as_u64().unwrap()+fail["cost"]["io"]["total"][key].as_u64().unwrap();
            assert!(actual<=resumed["cost"]["io"]["conservativeCumulative"][key].as_u64().unwrap());
            assert!(resumed["cost"]["io"]["conservativeCumulative"][key].as_u64().unwrap()<=resumed["cost"]["limits"][key].as_u64().unwrap());
        }
        let f=f.reopen();
        if barrier!="expiry-checkpoint" {
            assert_eq!(resumed["reason"],"archive_checkpoint_saved");
            f.check_history(false);
            assert_eq!(f.tick(3,u64::MAX,None)["reason"],"archive_details_expired");
        } else {assert_eq!(resumed["reason"],"archive_details_expired");}
        f.reopen().check_history(true);
    }
}

#[test]
fn m12_changed_streamed_destination_between_ticks_leaves_the_old_generation_visible() {
    use std::io::{Read,Seek,SeekFrom};
    let f=ResumeFixture::new();
    let original=f.store.read_run_full("older").unwrap();
    assert_eq!(f.tick(1,u64::MAX,None)["reason"],"archive_checkpoint_saved");
    let tx:Value=serde_json::from_slice(&fs::read(f.root.join(RECEIPT)).unwrap()).unwrap();
    let path=archive::paths(&f.root,tx["new"].as_str().unwrap()).archive;
    assert!(!path.with_extension("order.tmp").exists());
    let mut file=fs::OpenOptions::new().read(true).write(true).open(path).unwrap();
    let mut octet=[0];
    file.seek(SeekFrom::Start(4)).unwrap();
    file.read_exact(&mut octet).unwrap();
    octet[0]^=0x01;
    file.seek(SeekFrom::Start(4)).unwrap();
    file.write_all(&octet).unwrap();
    file.sync_all().unwrap();
    drop(file);
    let f=f.reopen();
    let result=f.tick(2,u64::MAX,None);
    assert_eq!(result["reason"],"expiry_destination_digest_mismatch");
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(),f.original);
    assert_eq!(f.reopen().store.read_run_full("older").unwrap(),original);
}

fn physical_id(id: &str) -> &str {
    id.strip_suffix("#generated").unwrap_or(id)
}

fn destination_reads<'a>(transfers: &'a [Value], path: &'a str) -> impl Iterator<Item = &'a Value> {
    transfers.iter().filter(move |t| {
        t["fileId"]
            .as_str()
            .is_some_and(|id| physical_id(id) == path)
            && t["readBytes"].as_u64().unwrap() > 0
    })
}

#[test]
fn m12_destination_rereads_count_both_ids_and_repeated_intervals() {
    let path = "archive/a.jsonl.gz";
    let input = [
        ("archive/a.jsonl.gz#generated", 0, 7, 0),
        ("archive/a.jsonl.gz", 7, 5, 0),
        ("archive/a.jsonl.gz#generated", 0, 7, 0),
        ("archive/a.jsonl.gz#generated", 4, 0, 12),
        ("archive/a.index.json#generated", 0, 9, 0),
        ("archive/b.jsonl.gz#generated", 0, 9, 0),
    ];
    let rows: Vec<_> = input
        .iter()
        .map(|(id, at, r, w)| json!({"fileId":id,"offset":at,"readBytes":r,"writtenBytes":w}))
        .collect();
    let observed: Vec<_> = destination_reads(&rows, path)
        .map(|t| {
            (
                t["offset"].as_u64().unwrap(),
                t["readBytes"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(observed, [(0, 7), (7, 5), (0, 7)]);
    assert_eq!(observed.iter().map(|(_, r)| r).sum::<u64>(), 19);
}

#[test]
fn m12_single_pass_40_mib_no_spill_survives_cold_member_boundaries() {
    use base64::Engine;
    use super::super::expiry_pacing_tests::attempt_at_budget_with_hook;
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let body=|seed:u64,size:usize| {
        let mut state=seed;
        let mut bytes=Vec::with_capacity(size);
        while bytes.len()<size {
            state^=state<<13;state^=state>>7;state^=state<<17;
            bytes.extend_from_slice(&state.to_le_bytes());
        }
        bytes.truncate(size);
        base64::engine::general_purpose::STANDARD.encode(bytes)
    };
    for (group,run) in ["old-a","old-b","kept"].into_iter().enumerate() {
        let append=|kind,p:Value| {
            assert!(persisted_json_line(&p).len()+1024<1024*1024);
            store.append(run,kind,&p,OLD).unwrap()
        };
        append("run.started",json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}));
        for i in 0..if group<2 {48}else{2} {
            let raw=body((group as u64+1)*1234567+i+1,480*1024);
            let tool=json!({"toolCallId":format!("op-{i}"),"capabilityId":"shell.run","providerId":"fixture"});
            let mut req=tool.clone();req["input"]=json!({"prompt":"protected request"});req["cancelPolicy"]=json!("reversible");
            append("tool.requested",req);append("tool.started",tool.clone());
            let mut stderr=tool.clone();stderr["chunk"]=json!(raw);append("tool.stderr",stderr);
            let mut message=tool.clone();message["chunk"]=json!(r#"{"type":"assistant","text":"protected message"}"#);
            append("tool.stdout",message);
            let mut result=tool;
            result["output"]=if group<2 {json!({"stderr":raw,"assistantMessage":"protected result"})}
                else {json!({"assistantMessage":"distinct result"})};
            append("tool.resolved",result);
        }
        append("run.finished",json!({"summary":"protected completion"}));
    }
    archive_all(&store);split_by_run(&root,&store);
    let signed:Value=serde_json::from_str(&ledger::read_raw(&root).unwrap().unwrap()).unwrap();
    let source=&signed["passes"][0];let paths=archive::paths(&root,source["id"].as_str().unwrap());
    let idx:Value=serde_json::from_slice(&fs::read(&paths.index).unwrap()).unwrap();
    let members=idx["members"].as_array().unwrap();
    let n=idx["bytes"].as_u64().unwrap();
    assert!(n>=40*1024*1024);assert_eq!(members.len(),3);
    assert!(members[..2].iter().all(|m|m["bytes"].as_u64().unwrap()>16*1024*1024));
    let stored_member=|gzip:&Path,entry:&Value| {
        use std::io::{Read,Seek,SeekFrom};
        let mut f=fs::File::open(gzip).unwrap();
        f.seek(SeekFrom::Start(entry["offset"].as_u64().unwrap())).unwrap();
        let mut raw=Vec::new();f.take(entry["bytes"].as_u64().unwrap()).read_to_end(&mut raw).unwrap();
        raw
    };
    let original_kept=stored_member(&paths.archive,&members[2]);
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let kept=store.read_run_full("kept").unwrap();
    // Keep hashes of normal reader output; comparisons below cover every row
    // without keeping a second full copy of the two large histories in RAM.
    let wanted:Vec<Vec<_>>=["old-a","old-b"].iter().map(|id|store.read_run_full(id).unwrap().into_iter().map(|mut e|{
        if e["kind"]=="tool.stderr" {e["payload"]["chunk"]=json!("");}
        sha256_hex(persisted_json_line(&e).as_bytes())
    }).collect()).collect();
    let config=||crate::JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:OLD.into()};
    let (prior,_,_)=attempt_at_budget_with_hook(&store,now(),u64::MAX,"reserve_live_before_archive",1,
        Some(Arc::new(|s|s=="live-first-walk-reserved")));
    assert!(prior["reason"].as_str().unwrap().contains("live-first-walk-reserved"));
    drop(store);
    let mut final_io=Value::Null;let mut input_offset=0;let mut encodes=0;let mut transfers=Vec::new();let mut files=Vec::new();
    let original=source["archive"].as_str().unwrap();let mut totals=[0u64;2];
    #[cfg(windows)] let window=super::super::expiry_pacing_tests::journal_cost::Cost::get().unwrap();
    for tick in 1..=3 {
        #[cfg(windows)] let before=super::super::expiry_pacing_tests::journal_cost::Cost::get().unwrap();
        let cold=RuntimeStore::open(config()).unwrap();
        #[cfg(windows)] let opened=super::super::expiry_pacing_tests::journal_cost::Cost::get().unwrap();
        let (line,walks,_)=attempt_at_budget(&cold,now(),u64::MAX,"direct_40m_cold",1);
        #[cfg(windows)] {
            let end=super::super::expiry_pacing_tests::journal_cost::Cost::get().unwrap();
            println!("m14_native_direct_window tick={tick} open={} scheduled={} processThroughTick={}",
                opened.since(&before),end.since(&opened),end.since(&window));
        }
        assert_eq!((walks.0,walks.1),(0,0));
        let cost=&line["cost"];
        assert_eq!(cost["io"]["priorLiveJob"]["generation"],prior["cost"]["input"]["generation"]);
        assert!(cost["input"]["intervals"].as_array().unwrap().iter().all(|r|r["fileId"]!="events.jsonl" && r["fileId"]!="events.audit.jsonl"));
        encodes+=super::super::expiry_stream::TRIAL_ENCODINGS.with(|v|v.get());
        assert!(cost["io"]["byFile"].as_object().unwrap().keys().all(|f|!f.contains("order.tmp")));
        assert!(fs::read_dir(root.join("archive")).unwrap().all(|f|!f.unwrap().file_name().to_string_lossy().ends_with("order.tmp")));
        for t in cost["io"]["transfers"].as_array().unwrap() {
            if t["fileId"]==original && t["readBytes"].as_u64().unwrap()>0 {
                assert_eq!(t["offset"],input_offset);input_offset+=t["readBytes"].as_u64().unwrap();
            }
        }
        transfers.extend(cost["io"]["transfers"].as_array().unwrap().iter().cloned());
        files.push(cost["io"]["byFile"].clone());
        for (k,field) in ["readBytes","writtenBytes"].into_iter().enumerate() {
            totals[k]+=cost["io"]["total"][field].as_u64().unwrap();
            assert_eq!(cost["io"]["cumulative"][field],totals[k]);
        }
        println!("F8_REPAIR volume tick={tick} before={} after={} duration_ms={} offset={} staged={} io={} charged={}",
            line["totalBeforeBytes"],line["totalAfterBytes"],line["durationMs"],cost["checkpoint"]["sourceOffset"],
            cost["checkpoint"]["stagedBytes"],cost["io"]["total"],cost["io"]["conservativeCumulative"]);
        println!("m14_direct_40m tick={tick} receipt={cost}");
        if tick<3 {assert_eq!(line["reason"],"archive_checkpoint_saved","{line}");}
        else {assert_eq!(line["reason"],"archive_details_expired","{line}");final_io=cost.clone();}
    }
    assert_eq!(input_offset,n);assert_eq!(encodes,2);
    let d=final_io["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
    assert!(totals[0]<=d*3 && totals[1]<=d+d/2);
    assert!(totals[0]*10<=21*n && totals[1]*100<=105*n);
    let reopened=RuntimeStore::open(config()).unwrap();
    let (idle,_,_)=attempt_at_budget(&reopened,now()+1,u64::MAX,"direct_40m_settled",1);
    assert_eq!(idle["reason"],"over_budget_nothing_more_allowed");
    assert_eq!(idle["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));
    println!("F8_REPAIR volume unchanged before={} after={} duration_ms={} reason={} io={}",
        idle["totalBeforeBytes"],idle["totalAfterBytes"],idle["durationMs"],idle["reason"],idle["cost"]["io"]["total"]);
    assert_eq!(reopened.read_run_full("kept").unwrap(),kept);
    let final_ledger:Value=serde_json::from_str(&ledger::read_raw(&root).unwrap().unwrap()).unwrap();
    let final_paths=archive::paths(&root,final_ledger["passes"][0]["id"].as_str().unwrap());
    let final_idx:Value=serde_json::from_slice(&fs::read(&final_paths.index).unwrap()).unwrap();
    assert_eq!(stored_member(&final_paths.archive,final_idx["members"].as_array().unwrap().last().unwrap()),original_kept);
    let mut staged_reads=0u64;
    for t in destination_reads(&transfers,&final_paths.relative) {
        assert_eq!(t["role"],"generated","{t}");
        assert_eq!(t["category"],"gzip","{t}");
        assert_eq!(t["offset"],staged_reads,"duplicate or missing destination interval: {t}");
        staged_reads+=t["readBytes"].as_u64().unwrap();
    }
    let backend:u64=files.iter().flat_map(|v|v.as_object().unwrap()).filter(|(id,_)|physical_id(id)==final_paths.relative)
        .map(|(_,v)|v["readBytes"].as_u64().unwrap()).sum();
    assert!(staged_reads>0);
    assert_eq!(backend,staged_reads);
    assert_eq!(staged_reads,final_idx["bytes"].as_u64().unwrap(),"destination payload read beyond one verification");
    println!("m14_streaming_account source={n} destination={staged_reads} controlReads={}",totals[0]-n-staged_reads);
    for (id,history) in ["old-a","old-b"].iter().zip(wanted) {
        let got:Vec<_>=reopened.read_run_full(id).unwrap().iter().map(|e|sha256_hex(persisted_json_line(e).as_bytes())).collect();
        assert_eq!(got,history);
    }
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
    println!("m14_direct_summary n={n} D={d} reads={} writes={} encodes={encodes} idle={}",totals[0],totals[1],idle["cost"]["io"]["total"]);
}

#[test]
fn m12_approved_retention_keeps_approvals_and_unique_results_at_29_and_31_days() {
    let at=super::super::parse_iso("2026-02-01T00:00:00Z").unwrap();
    for age in [29,31] {
        let (_dir,store)=paced_store();
        let root=store.journal_root().to_owned();
        let when=super::super::iso(at-age*super::super::DAY_MS);
        let append=|kind,payload:Value| {store.append("matrix",kind,&payload,&when).unwrap();};
        let tool=json!({"toolCallId":"op","capabilityId":"shell.run","providerId":"fixture"});
        append("run.started",json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}));
        let mut req=tool.clone();req["input"]=json!({"prompt":"protected prompt"});req["cancelPolicy"]=json!("reversible");
        append("tool.requested",req);
        let mut approval=tool.clone();
        approval["approvalId"]=json!("approval-a");approval["scope"]=json!("terminal.exec");approval["boundary"]=json!("run");
        append("approval.requested",approval.clone());
        approval["grant"]=json!("auto");append("approval.granted",approval);
        append("tool.started",tool.clone());
        let body=noise(age as u64,512);
        let mut chunk=tool.clone();chunk["chunk"]=json!(body);append("tool.stderr",chunk);
        let mut message=tool.clone();message["chunk"]=json!(r#"{"type":"assistant","text":"protected message"}"#);
        append("tool.stdout",message);
        let mut result=tool;result["output"]=json!({"stderr":body,"assistantMessage":"unique authoritative result"});
        append("tool.resolved",result);append("run.finished",json!({"summary":"protected"}));
        let original=store.read_run_full("matrix").unwrap();
        let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
        archive_all_at(&store,at);
        let (line,_,_)=attempt_at_budget(&store,at,u64::MAX,"retention_29_31",1);
        assert_eq!(line["reason"],"archive_details_expired","{line}");
        drop(store);
        let cold=RuntimeStore::open(crate::JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:OLD.into()}).unwrap();
        let mut wanted=original;
        let duplicate=wanted.iter_mut().find(|e|e["kind"]=="tool.stderr").unwrap();
        duplicate["payload"]["chunk"]=json!("");
        assert_eq!(cold.read_run_full("matrix").unwrap(),wanted);
        assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
    }
}

#[test]
fn m12_no_saving_with_unreachable_audit_floor_avoids_reread_after_restart() {
    use super::super::expiry_pacing_tests::attempt_at_budget_with_hook;
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    // A protected assistant payload is archived by the historical v1 writer.
    // The result contains no identical stderr and the counter is not telemetry.
    let tool=json!({"toolCallId":"t","capabilityId":"shell.run","providerId":"fixture"});
    let append=|kind,p:Value|{store.append("kept",kind,&p,OLD).unwrap();};
    append("run.started",json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}));
    let mut req=tool.clone();req["input"]=json!({"prompt":"unique"});req["cancelPolicy"]=json!("reversible");
    append("tool.requested",req);append("tool.started",tool.clone());
    let mut msg=tool.clone();msg["chunk"]=json!(noise(8128,512));append("tool.stderr",msg);
    let mut result=tool;result["output"]=json!({"assistantMessage":"unique result"});append("tool.resolved",result);
    append("run.finished",json!({"summary":"done"}));
    let history=store.read_run_full("kept").unwrap();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let threshold=(audit.len() as u64)/2;
    archive_all(&store);
    let ledger=ledger::read_raw(&root).unwrap().unwrap();
    let source=serde_json::from_str::<Value>(&ledger).unwrap()["passes"][0]["archive"].as_str().unwrap().to_owned();
    let (stopped,_,_)=attempt_at_budget_with_hook(&store,now(),u64::MAX,"no_gain_first_live",threshold,
        Some(Arc::new(|step|step=="live-first-walk-reserved")));
    assert!(stopped["reason"].as_str().unwrap().contains("live-first-walk-reserved"));
    drop(store);
    let config=||crate::JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:OLD.into()};
    let cold=RuntimeStore::open(config()).unwrap();
    let (first,_,_)=attempt_at_budget(&cold,now(),u64::MAX,"no_gain_archive_scan",threshold);
    let transfers=first["cost"]["io"]["transfers"].as_array().unwrap();
    assert!(transfers.iter().any(|t|t["fileId"]==source && t["readBytes"].as_u64().unwrap()>0),"{first}");
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(),ledger);
    drop(cold);
    for i in 1..=2 {
        let again=RuntimeStore::open(config()).unwrap();
        let (idle,walk,_)=attempt_at_budget(&again,now()+i,u64::MAX,"no_gain_after_restart",threshold);
        assert_eq!((walk.0,walk.1,walk.3),(0,0,0));
        assert_eq!(idle["reason"],"over_budget_nothing_more_allowed","{idle}");
        assert_eq!(idle["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));
        assert!(idle["totalAfterBytes"].as_u64().unwrap()>threshold);
        assert_eq!(again.read_run_full("kept").unwrap(),history);
        assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
        println!("m14_audit_floor threshold={threshold} immutable_audit={} idle={}",audit.len(),idle["cost"]);
    }
}

#[test]
fn m12_unprofitable_old_prefix_advances_within_the_original_archive_budget() {
    use super::super::expiry_stream::single_pass::DECLINED;
    for (shape, old_duplicate) in [
        ("old_first", false),
        ("young_first", false),
        ("mixed", false),
        ("old_first", true),
        ("young_first", true),
        ("mixed", true),
    ] {
        let (_dir, store) = paced_store();
        let root = store.journal_root().to_owned();
        // A short historical pass ID leaves a reproducible metadata premium
        // when the writer publishes a timestamped ID in the ledger and index.
        let old_id = format!("old-{}", "q".repeat(148));
        let old = old_id.as_str();
        let seed_old = || {
            let append = |kind, p: Value| {
                store.append(old, kind, &p, OLD).unwrap();
            };
            let tool = json!({"toolCallId":"op","capabilityId":"shell.run","providerId":"fixture"});
            append(
                "run.started",
                json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
            );
            let mut req = tool.clone();
            req["input"] = json!({"prompt":"old unique prompt"});
            req["cancelPolicy"] = json!("reversible");
            append("tool.requested", req);
            append("tool.started", tool.clone());
            let mut chunk = tool.clone();
            chunk["chunk"] = json!(noise(43, 64));
            append("tool.stderr", chunk);
            if old_duplicate {
                let mut tiny = tool.clone();
                tiny["chunk"] = json!("x");
                append("tool.stderr", tiny);
            }
            let mut result = tool;
            result["output"] = json!({"assistantMessage":"old unique result"});
            if old_duplicate {
                result["output"]["stderr"] = json!("x");
            }
            append("tool.resolved", result);
            append("run.finished", json!({"summary":"protected"}));
        };
        let young = || {
            seed_command_text(
                &store,
                "young",
                NEWER,
                1,
                &noise(83, 1024),
                "younger prompt",
                "younger message",
                "unique younger result",
            )
        };
        if shape == "young_first" {
            young();
            seed_old();
        } else {
            seed_old();
            young();
        }
        let old_history = store.read_run_full(old).unwrap();
        let mut young_history = store.read_run_full("young").unwrap();
        young_history[3]["payload"]["chunk"] = json!("");
        let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
        archive_fixture_with_id(&store,now(),now()-7*super::super::DAY_MS,"v1".into());
        if shape != "mixed" {
            split_by_run(&root, &store);
        }
        let original = ledger::read_raw(&root).unwrap().unwrap();
        let doc: Value = serde_json::from_str(&original).unwrap();
        let gzip = archive::paths(&root, doc["passes"][0]["id"].as_str().unwrap());
        let ix: Value = serde_json::from_slice(&fs::read(&gzip.index).unwrap()).unwrap();
        let rows = ix["members"].as_array().unwrap();
        let old_member = rows
            .iter()
            .find(|m| m["runIds"].as_array().unwrap().iter().any(|id| id == old))
            .unwrap();
        assert!(old_member["bytes"].as_u64().unwrap() > 1024);
        let old_bytes = fs::read(gzip.archive).unwrap();
        let trial_id=format!("{}Z-00000000",swap::stamp(now()));
        let before=[old_bytes.len(),fs::metadata(&gzip.index).unwrap().len() as usize,original.len()];
        let (candidate,duplicates)=super::super::expiry_stream::price_fixture_prefix(
            &doc,&ix,&old_bytes,old,&trial_id,&archive::paths(&root,&trial_id).relative,now());
        assert_eq!(duplicates,usize::from(old_duplicate));
        let growth=candidate.iter().sum::<usize>() as i64-before.iter().sum::<usize>() as i64;
        println!("m12_prefix_price shape={shape} duplicate={old_duplicate} before={before:?} candidate={candidate:?} growth={growth}");
        assert!(growth>=64,"old prefix has insufficient physical margin: {growth} B for {shape}");
        let threshold = footprint(&root).unwrap() - 1024;
        let mut store = store;
        let mut last_d = 0;
        let mut issued = [0u64; 2];
        let mut committed = false;
        let mut next_ranks = 0;
        DECLINED.with_borrow_mut(|trace| *trace = Some(Vec::new()));
        for tick in 1..=8 {
            let receipt = scheduled_slice(&store, threshold, 1, tick, u64::MAX, None);
            let c = &receipt["cost"];
            let d = c["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
            assert!(d >= last_d, "{receipt}");
            last_d = d;
            for (i, k) in ["readBytes", "writtenBytes"].into_iter().enumerate() {
                issued[i] += c["io"]["total"][k].as_u64().unwrap();
                assert_eq!(c["io"]["cumulative"][k], issued[i], "{receipt}");
                assert!(
                    c["io"]["conservativeCumulative"][k].as_u64().unwrap()
                        <= if i == 0 { 3 * d } else { d + d / 2 },
                    "{receipt}"
                );
            }
            println!(
                "m14_prefix shape={shape} tick={tick} confirmed={d} issued={issued:?} receipt={receipt}"
            );
            if receipt["reason"] == "archive_details_expired" {
                committed = true;
                break;
            }
            assert_eq!(receipt["reason"], "archive_checkpoint_saved", "{receipt}");
            if c["checkpoint"]["status"] == "next_age_prefix" {
                next_ranks += 1;
                let signer = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
                let cursor = super::super::expiry_checkpoint::read(
                    &root,
                    super::super::expiry_checkpoint::CURSOR,
                    &signer,
                )
                .unwrap();
                assert_eq!(cursor["remainingRuns"], json!(["young"]));
                assert_eq!(cursor["budget"]["checkpoint"]["sourceOffset"], 0);
                assert_eq!(cursor["budget"]["input"], c["input"]);
                assert_eq!(
                    cursor["budget"]["covered"],
                    c["confirmedInput"]["intervals"]
                );
            }
            assert_eq!(ledger::read_raw(&root).unwrap().unwrap(), original);
            drop(store);
            store = RuntimeStore::open(crate::JournalConfig {
                root_dir: root.clone(),
                owner_id: "fixture".into(),
                external_key: None,
                created_at: OLD.into(),
            })
            .unwrap();
        }
        let declined = DECLINED.with_borrow_mut(|trace| trace.take().unwrap());
        assert_eq!(
            declined
                .iter()
                .any(|(ids, _, _)| ids.iter().any(|id| id == old)),
            old_duplicate,
            "old prefix must be measured if and only if it has the proven duplicate: {declined:?}"
        );
        println!(
            "m14_prefix_decisions shape={shape} old_duplicate={old_duplicate} declined={declined:?}"
        );
        assert_eq!(
            next_ranks,
            if shape == "young_first" || shape == "mixed" && old_duplicate {
                1
            } else {
                0
            }
        );
        assert!(committed, "no progress for {shape}");
        drop(store);
        let cold = RuntimeStore::open(crate::JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture".into(),
            external_key: None,
            created_at: OLD.into(),
        })
        .unwrap();
        assert_eq!(cold.read_run_full(old).unwrap(), old_history);
        assert_eq!(cold.read_run_full("young").unwrap(), young_history);
        assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
        let published: Value =
            serde_json::from_str(&ledger::read_raw(&root).unwrap().unwrap()).unwrap();
        let pass = &published["passes"][0];
        assert_eq!(pass["id"].as_str().unwrap().len(),trial_id.len());
        assert_eq!(pass["expiredDetails"], json!({"young":[4]}));
        if shape != "mixed" {
            let target = archive::paths(&root, pass["id"].as_str().unwrap());
            let index: Value = serde_json::from_slice(&fs::read(target.index).unwrap()).unwrap();
            let after = index["members"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["runIds"] == json!([old]))
                .unwrap();
            let span = |m: &Value| {
                let at = m["offset"].as_u64().unwrap() as usize;
                at..at + m["bytes"].as_u64().unwrap() as usize
            };
            assert_eq!(
                old_bytes[span(old_member)],
                fs::read(target.archive).unwrap()[span(after)]
            );
        }
    }
}

#[test]
fn m12_archive_cursor_lease_change_keeps_the_original_histories() {
    let f = ResumeFixture::new();
    assert_eq!(
        f.tick(1, u64::MAX, None)["reason"],
        "archive_checkpoint_saved"
    );
    let lease = f.root.join("leases/older.lease.json");
    fs::create_dir_all(lease.parent().unwrap()).unwrap();
    fs::write(lease, br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#).unwrap();
    let f = f.reopen();
    assert_eq!(
        f.tick(2, u64::MAX, None)["reason"],
        "archive_checkpoint_eligibility_changed"
    );
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), f.original);
    assert!(!f.root.join(RECEIPT).exists());
    f.reopen().check_history(false);
}

#[test]
fn a_run_crossing_the_age_line_mid_plan_waits_for_the_next_review() {
    // 1.1.85.2 archive probe: the re-review restarted from its first source
    // each time any conversation crossed the 7-day line during the plan.
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    let f = f.reopen();
    // 'recent' ended one day before the plan; eight days later it is eligible.
    let later = now() + 8 * super::super::DAY_MS;
    let mut reasons = Vec::new();
    for tick in 2..=12 {
        let line = scheduled_slice_at(&f.store, f.threshold, f.boundary, tick, u64::MAX, None, later);
        let reason = line["reason"].as_str().unwrap().to_owned();
        reasons.push(reason.clone());
        if reason != "archive_checkpoint_saved" { break; }
    }
    assert_eq!(reasons.last().map(String::as_str), Some("archive_details_expired"), "{reasons:?}");
    assert!(!reasons.iter().any(|r| r == "archive_checkpoint_eligibility_changed"), "{reasons:?}");
    let published: Value = serde_json::from_str(&ledger::read_raw(&f.root).unwrap().unwrap()).unwrap();
    let expired = &published["passes"][0]["expiredDetails"];
    assert!(expired.get("older").is_some(), "{expired}");
    assert!(expired.get("recent").is_none(), "only runs eligible at the plan's time: {expired}");
    assert!(!f.root.join(RECEIPT).exists());
    assert!(!f.root.join(super::super::expiry_checkpoint::PLAN).exists());
    f.reopen().check_history(true);
}

fn chat_turn(store: &RuntimeStore, id: &str, at: &str) {
    store.append(id, "run.started", &json!({"actor":{"id":"u","kind":"local_user"},
        "workspace":{"id":"w"},"goal":"chat","permissionSnapshot":[]}), at).unwrap();
    store.append(id, "run.finished", &json!({"summary":"finished"}), at).unwrap();
}

#[test]
fn chatting_between_archive_passes_does_not_restart_the_signed_plan() {
    // 1.1.85.2 archive probe: any append moved the head, and the next pass
    // aborted the signed plan (archive_checkpoint_source_changed) and began
    // again at its first source. A person who keeps chatting never let a
    // review finish.
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    chat_turn(&f.store, "chat_one", "2026-01-10T00:10:00Z");
    let chat = f.store.read_run_full("chat_one").unwrap();
    let f = f.reopen();
    let mut reasons = Vec::new();
    for tick in 2..=12 {
        let reason = f.tick(tick, u64::MAX, None)["reason"].as_str().unwrap().to_owned();
        reasons.push(reason.clone());
        if reason != "archive_checkpoint_saved" { break; }
        chat_turn(&f.store, &format!("chat_{tick}"), "2026-01-10T00:20:00Z");
    }
    assert_eq!(reasons.last().map(String::as_str), Some("archive_details_expired"), "{reasons:?}");
    assert!(!f.root.join(RECEIPT).exists());
    let published: Value = serde_json::from_str(&ledger::read_raw(&f.root).unwrap().unwrap()).unwrap();
    assert!(published["passes"][0]["expiredDetails"].get("older").is_some());
    let mut f = f.reopen();
    // The chat added audit records after the original ones, which stay as they were.
    let audit = fs::read(f.root.join("events.audit.jsonl")).unwrap();
    assert!(audit.len() > f.audit.len() && audit.starts_with(&f.audit));
    f.audit = audit;
    f.check_history(true);
    assert_eq!(f.store.read_run_full("chat_one").unwrap(), chat);
}

/// A pass that cannot bring the journal under its cap (1 byte), so a finished
/// review is signed and later passes consult it, as on the probe journal.
fn over_cap(f: &ResumeFixture, tick: u32) -> String {
    scheduled_slice_at(&f.store, 1, f.boundary, tick, u64::MAX, None, now())["reason"].as_str().unwrap_or("none").to_owned()
}

fn finish_review_of(f: &ResumeFixture) {
    for tick in 1..=12 {
        let reason = over_cap(f, tick);
        if reason != "archive_checkpoint_saved" {
            assert_eq!(reason, "archive_details_expired");
            assert_eq!(over_cap(f, 19), "over_budget_nothing_more_allowed");
            return;
        }
    }
    panic!("the review did not finish");
}

#[test]
fn a_finished_review_holds_while_the_person_keeps_chatting() {
    // 1.1.85.2 probe with three turns an hour: the signed review named the
    // exact head and journal file versions, so the first turn after it made
    // the next pass start a whole new review, every time.
    let f = ResumeFixture::new();
    finish_review_of(&f);
    chat_turn(&f.store, "chat_after_review", "2026-01-10T00:10:00Z");
    let f = f.reopen();
    assert_eq!(over_cap(&f, 21), "over_budget_nothing_more_allowed");
    chat_turn(&f.store, "chat_again", "2026-01-10T00:20:00Z");
    assert_eq!(over_cap(&f, 22), "over_budget_nothing_more_allowed");
}

#[test]
fn a_chat_turn_already_past_its_archive_line_reopens_the_review() {
    let f = ResumeFixture::new();
    finish_review_of(&f);
    // A turn stamped long ago (an imported chat, a wrong clock) is already
    // due: the review that never saw it cannot cover it.
    chat_turn(&f.store, "chat_old_stamp", "2026-01-01T00:00:00Z");
    let f = f.reopen();
    let reason = over_cap(&f, 21);
    assert!(reason != "over_budget_nothing_more_allowed" && reason != "none", "{reason}");
}

#[test]
fn only_a_plan_that_kept_its_own_head_accepts_appends() {
    let f = ResumeFixture::new();
    let base = fs::read_to_string(f.root.join("events.head.json")).unwrap();
    chat_turn(&f.store, "chat_one", "2026-01-10T00:10:00Z");
    let current: Value = serde_json::from_str(&fs::read_to_string(f.root.join("events.head.json")).unwrap()).unwrap();
    let hash = super::super::sha256_hex(base.as_bytes());
    let tail = super::appended_since(&f.store, &json!({"head": hash, "headRaw": base}), &current).unwrap().unwrap();
    assert_eq!(tail.records, 2);
    // A plan from 1.1.85.2 or earlier has no head of its own: it stops as before.
    assert!(super::appended_since(&f.store, &json!({"head": hash}), &current).unwrap().is_none());
    // A kept head that is not the one the plan signed proves nothing.
    assert!(super::appended_since(&f.store, &json!({"head": "0".repeat(64), "headRaw": base}), &current).unwrap().is_none());
}

#[test]
fn a_turn_written_while_the_plan_publishes_does_not_discard_it() {
    // The app appends while a pass runs. A turn landing between the pass's
    // snapshot and its publication made publication see another head and
    // abort the whole plan (journal_changed).
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    let f = f.reopen();
    let writer = f.store.clone();
    let wrote = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let count = wrote.clone();
    let hook: super::super::FaultHook = Arc::new(move |step: &str| {
        if step == "expiry-prepared" {
            let n = count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            chat_turn(&writer, &format!("during_{n}"), "2026-01-10T00:30:00Z");
        }
        false
    });
    let mut reasons = Vec::new();
    for tick in 2..=12 {
        let reason = f.tick(tick, u64::MAX, Some(hook.clone()))["reason"].as_str().unwrap().to_owned();
        reasons.push(reason.clone());
        if reason != "archive_checkpoint_saved" { break; }
    }
    assert!(wrote.load(std::sync::atomic::Ordering::SeqCst) > 0);
    assert_eq!(reasons.last().map(String::as_str), Some("archive_details_expired"), "{reasons:?}");
    let mut f = f.reopen();
    let audit = fs::read(f.root.join("events.audit.jsonl")).unwrap();
    assert!(audit.starts_with(&f.audit));
    f.audit = audit;
    f.check_history(true);
    assert_eq!(f.store.read_run_full("during_0").unwrap().len(), 2);
}

#[test]
fn a_planned_run_cannot_receive_records_so_appends_never_touch_the_plan() {
    // The signed plan goes on over appends because it only covers ended
    // runs, and the journal refuses any record after a run ended. A new
    // record therefore always belongs to a run outside the plan.
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    let late = f.store.append("older", "run.finished", &json!({"summary":"again"}), "2026-01-10T00:10:00Z").unwrap_err();
    assert!(late.message.contains("event_after_terminal"), "{}", late.message);
    chat_turn(&f.store, "chat_after", "2026-01-10T00:10:00Z");
    let f = f.reopen();
    let mut reasons = Vec::new();
    for tick in 2..=12 {
        let reason = f.tick(tick, u64::MAX, None)["reason"].as_str().unwrap().to_owned();
        reasons.push(reason.clone());
        if reason != "archive_checkpoint_saved" { break; }
    }
    assert_eq!(reasons.last().map(String::as_str), Some("archive_details_expired"), "{reasons:?}");
}

#[test]
fn m14_restart_rechecks_held_archive_without_reading_gzip() {
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    let ids = ["first", "second", "third", "fourth"];
    for (i, id) in ids.iter().enumerate() {
        seed_command(&store, id, OLD, 1, &noise(70 + i as u64, 1950));
    }
    let histories = ids.map(|id| store.read_run_full(id).unwrap());
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    archive_all(&store);
    split_by_run(&root, &store);
    let ledger = ledger::read_raw(&root).unwrap().unwrap();
    let pass: Value = serde_json::from_str(&ledger).unwrap();
    let paths = archive::paths(&root, pass["passes"][0]["id"].as_str().unwrap());
    let index: Value = serde_json::from_slice(&fs::read(&paths.index).unwrap()).unwrap();
    assert!(index["members"][0]["bytes"].as_u64().unwrap() >= 65536);
    let open = || {
        RuntimeStore::open(crate::JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture".into(),
            external_key: None,
            created_at: OLD.into(),
        })
        .unwrap()
    };
    let tick = |s: &RuntimeStore, n, stage| {
        let receipt = scheduled_slice(s, 1, 1, n, u64::MAX, None);
        let cost = &receipt["cost"];
        let d = cost["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
        let charged = &cost["io"]["conservativeCumulative"];
        // The settled tick does not open a new job. Its receipt can still carry
        // the earlier live reservation, even with no input or transfer here.
        if stage != "unchanged" {
            assert!(charged["readBytes"].as_u64().unwrap() <= 3 * d);
            assert!(charged["writtenBytes"].as_u64().unwrap() <= d + d / 2);
        }
        println!(
            "F8_REPAIR lease stage={stage} tick={n} reason={} before={} after={} duration_ms={} offset={} staged={} read_write={} confirmed={d} cumulative={charged}",
            receipt["reason"], receipt["totalBeforeBytes"], receipt["totalAfterBytes"],
            receipt["durationMs"], cost["checkpoint"]["sourceOffset"],
            cost["checkpoint"]["stagedBytes"], cost["io"]["total"],
        );
        receipt
    };
    let reserved = scheduled_slice(
        &store,
        1,
        1,
        1,
        u64::MAX,
        Some(Arc::new(|s| s == "live-first-walk-reserved")),
    );
    assert!(reserved["reason"]
        .as_str()
        .unwrap()
        .contains("live-first-walk-reserved"));
    drop(store);
    let owner = open();
    for n in 1..=2 {
        let r = tick(&owner, n, "before_restart");
        println!(
            "M14_PREFIX warm={n} status={} reason={} offset={}",
            r["outcome"], r["reason"], r["cost"]["checkpoint"]["sourceOffset"]
        );
        assert_eq!(r["reason"], "archive_checkpoint_saved");
    }
    drop(owner);
    let leases = root.join("leases");
    fs::create_dir_all(&leases).unwrap();
    for id in ids {
        fs::write(
            leases.join(format!("{id}.lease.json")),
            br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#,
        )
        .unwrap();
    }
    let cold = open();
    let aborted = tick(&cold, 1, "restart");
    assert_eq!(aborted["outcome"], "aborted");
    assert_eq!(aborted["reason"], "archive_checkpoint_eligibility_changed");
    assert_eq!(
        super::super::ledger::read_raw(&root).unwrap().unwrap(),
        ledger
    );
    let archive_reads = |r: &Value| -> u64 {
        r["cost"]["io"]["transfers"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| {
                t["fileId"].as_str().is_some_and(|id| {
                    id.starts_with("archive/")
                        && id.trim_end_matches("#generated").ends_with(".jsonl.gz")
                })
            })
            .map(|t| t["readBytes"].as_u64().unwrap())
            .sum()
    };
    let blocked = tick(&cold, 2, "held");
    let reads = archive_reads(&blocked);
    let first_offset = blocked["cost"]["io"]["transfers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["fileId"] == paths.relative && t["readBytes"].as_u64().unwrap() > 0)
        .map_or(-1, |t| t["offset"].as_i64().unwrap());
    println!("M14_PREFIX abort={} abort_gzip={} second={} reason={} source_offset={first_offset} gzip={reads} D={} cost={}",aborted["reason"],archive_reads(&aborted),blocked["outcome"],blocked["reason"],blocked["cost"]["confirmedInput"]["uniqueBytes"],blocked["cost"]["io"]["conservativeCumulative"]);
    assert_eq!(reads, 0, "all four terminal runs are currently held");
    assert_eq!(archive_reads(&aborted), 0);
    assert_eq!(blocked["outcome"], "deferred");
    assert_eq!(blocked["reason"], "read_budget_infeasible");
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(), ledger);
    assert!(!root.join(RECEIPT).exists());
    for (i, id) in ids.iter().enumerate() {
        assert_eq!(cold.read_run_full(id).unwrap(), histories[i]);
    }
    for id in ids {
        fs::remove_file(leases.join(format!("{id}.lease.json"))).unwrap();
    }
    let before_release = super::super::journal_bytes(&root).unwrap();
    let committed = (3..=14)
        .map(|n| tick(&cold, n, "released"))
        .find(|r| r["reason"] == "archive_details_expired")
        .expect("released holds allow archive retirement");
    assert!(committed["totalAfterBytes"].as_u64().unwrap() < before_release);
    drop(cold);
    let done = open();
    let idle = tick(&done, 15, "unchanged");
    assert_eq!(idle["reason"], "over_budget_nothing_more_allowed");
    assert_eq!(archive_reads(&idle), 0);
    assert_eq!(idle["cost"]["io"]["total"], json!({"readBytes":0,"writtenBytes":0}));
    for (i, id) in ids.iter().enumerate() {
        let mut expected = histories[i].clone();
        for e in &mut expected {
            if e["kind"] == "tool.stderr" {
                e["payload"]["chunk"] = json!("");
            }
        }
        assert!(done.read_run_full(id).unwrap() == expected, "changed history for {id}");
    }
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
}

fn seed_dense_archive(store: &RuntimeStore) {
    let id = "dense";
    let tool = json!({"toolCallId":"t","capabilityId":"shell.run","providerId":"fixture"});
    let append = |kind, payload| {
        store.append(id, kind, &payload, OLD).unwrap();
    };
    append(
        "run.started",
        json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
    );
    let mut req = tool.clone();
    req["input"] = json!({"prompt":"keep"});
    req["cancelPolicy"] = json!("reversible");
    append("tool.requested", req);
    append("tool.started", tool.clone());
    let mut out = tool.clone();
    out["chunk"] = json!(noise(70, 1950));
    append("tool.stderr", out.clone());
    out["chunk"] = json!("x");
    for _ in 0..480 {
        append("tool.stderr", out.clone());
    }
    let mut result = tool;
    result["output"] = json!({"stderr":"x","assistantMessage":"keep"});
    append("tool.resolved", result);
    append("run.finished", json!({"summary":"finished"}));
}

#[test]
fn m14_restart_dense_held_archive_without_reading_prefix() {
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    seed_dense_archive(&store);
    seed_command(&store, "other", OLD, 1, &noise(71, 160));
    archive_all(&store);
    split_by_run(&root, &store);
    let original = ledger::read_raw(&root).unwrap().unwrap();
    let pass: Value = serde_json::from_str(&original).unwrap();
    let paths = archive::paths(&root, pass["passes"][0]["id"].as_str().unwrap());
    let index: Value = serde_json::from_slice(&fs::read(&paths.index).unwrap()).unwrap();
    assert!(index["members"][0]["bytes"].as_u64().unwrap() >= 65536);
    let reserved = scheduled_slice(
        &store,
        1,
        1,
        1,
        u64::MAX,
        Some(Arc::new(|s| s == "live-first-walk-reserved")),
    );
    assert!(reserved["reason"]
        .as_str()
        .unwrap()
        .contains("live-first-walk-reserved"));
    let leases = root.join("leases");
    fs::create_dir_all(&leases).unwrap();
    for id in ["dense", "other"] {
        fs::write(
            leases.join(format!("{id}.lease.json")),
            br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#,
        )
        .unwrap();
    }
    drop(store);
    let owner = RuntimeStore::open(crate::JournalConfig {
        root_dir: root.clone(),
        owner_id: "fixture".into(),
        external_key: None,
        created_at: OLD.into(),
    })
    .unwrap();
    let r = scheduled_slice(&owner, 1, 1, 1, u64::MAX, None);
    let gzip = r["cost"]["io"]["transfers"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| {
            t["fileId"].as_str().is_some_and(|id| {
                id.starts_with("archive/")
                    && id.trim_end_matches("#generated").ends_with(".jsonl.gz")
            })
        })
        .map(|t| t["readBytes"].as_u64().unwrap())
        .sum::<u64>();
    println!("M14_PREFIX dense_held outcome={} reason={} first_member={} records={} gzip={gzip} D={} charged={}",r["outcome"],r["reason"],index["members"][0]["bytes"],index["members"][0]["records"],r["cost"]["confirmedInput"]["uniqueBytes"],r["cost"]["io"]["conservativeCumulative"]);
    assert_eq!(gzip, 0);
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(), original);
}
#[test]
fn m14_final_quantum_reserves_verification_for_previously_staged_generations() {
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    seed_command(&store, "old", OLD, 1, &noise(101, 1950));
    seed_command(&store, "kept-a", OLD, 1, &noise(102, 1950));
    seed_command(&store, "kept-b", OLD, 1, &noise(103, 1950));
    archive_all(&store);
    seed_command(&store, "newer-a", NEWER, 1, &noise(104, 350));
    seed_command(&store, "newer-b", NEWER, 1, &noise(105, 350));
    archive_all_at(&store, now() + 1000);
    for slot in 0..2 {
        split_generation_by_run(&root, &store, slot);
    }

    let before = super::super::journal_bytes(&root).unwrap();
    let original = ledger::read_raw(&root).unwrap().unwrap();
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    let protected = ["kept-a", "kept-b"].map(|id| store.read_run_full(id).unwrap());
    let expired = ["old", "newer-a", "newer-b"].map(|id| {
        let mut history = store.read_run_full(id).unwrap();
        history
            .iter_mut()
            .filter(|event| event["kind"] == "tool.stderr")
            .for_each(|event| {
                event["payload"]["chunk"] = json!("");
            });
        history
    });
    let leases = root.join("leases");
    fs::create_dir_all(&leases).unwrap();
    for id in ["kept-a", "kept-b"] {
        fs::write(
            leases.join(format!("{id}.lease.json")),
            br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#,
        )
        .unwrap();
    }
    let held = scheduled_slice(
        &store,
        1,
        1,
        1,
        u64::MAX,
        Some(Arc::new(|label| label == "live-first-walk-reserved")),
    );
    assert!(held["reason"]
        .as_str()
        .unwrap()
        .contains("live-first-walk-reserved"));
    drop(store);
    let open = || {
        RuntimeStore::open(crate::JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture".into(),
            external_key: None,
            created_at: OLD.into(),
        })
        .unwrap()
    };

    let mut finished = false;
    let mut checkpoint_count = 0;
    for tick in 1..=8 {
        let owner = open();
        let row = scheduled_slice(&owner, 1, 1, tick, u64::MAX, None);
        let cost = &row["cost"];
        let d = cost["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
        let totals = &cost["io"]["conservativeCumulative"];
        assert!(totals["readBytes"].as_u64().unwrap() <= d * 3);
        assert!(totals["writtenBytes"].as_u64().unwrap() <= d + d / 2);
        println!(
            "F8_PUBLISH tick={tick} reason={} confirmed={d} checkpoint={}",
            row["reason"], cost["checkpoint"]
        );
        if row["reason"] == "archive_details_expired" {
            finished = true;
            break;
        }
        assert_eq!(ledger::read_raw(&root).unwrap().unwrap(), original);
        assert_eq!(row["reason"], "archive_checkpoint_saved");
        checkpoint_count += 1;
    }
    assert!(finished && checkpoint_count >= 3);
    let owner = open();
    for (id, history) in ["kept-a", "kept-b"].into_iter().zip(protected) {
        assert!(
            owner.read_run_full(id).unwrap() == history,
            "protected history {id}"
        );
    }
    for (id, history) in ["old", "newer-a", "newer-b"].into_iter().zip(expired) {
        assert!(
            owner.read_run_full(id).unwrap() == history,
            "retained history {id}"
        );
    }
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
    assert!(super::super::journal_bytes(&root).unwrap() < before);
}
#[test]
fn m14_dense_opening_cursor_advances_across_cold_restart() {
    use super::super::{cost, expiry_checkpoint as checkpoint};
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    seed_dense_archive(&store);
    for (id, seed) in [("protected-a", 201), ("protected-b", 202)] {
        seed_command(&store, id, OLD, 1, &noise(seed, 1950));
    }
    archive_all(&store);
    for (id, seed) in [("later-a", 211), ("later-b", 212)] {
        seed_command(&store, id, NEWER, 1, &noise(seed, 2350));
    }
    archive_all_at(&store, now() + 1000);
    for slot in 0..2 {
        split_generation_by_run(&root, &store, slot);
    }
    let original = ledger::read_raw(&root).unwrap().unwrap();
    let document: Value = serde_json::from_str(&original).unwrap();
    let paths = archive::paths(&root, document["passes"][0]["id"].as_str().unwrap());
    let index: Value = serde_json::from_slice(&fs::read(&paths.index).unwrap()).unwrap();
    let first = &index["members"][0];
    let member_bytes = first["bytes"].as_u64().unwrap();
    let member_records = first["records"].as_u64().unwrap();
    assert!(member_bytes > 65_536);
    assert!(member_records * 1024 > (member_bytes + 8_192) * 3 / 2);

    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    let protected = ["protected-a", "protected-b"].map(|id| store.read_run_full(id).unwrap());
    let original_dense = store.read_run_full("dense").unwrap();
    let leases = root.join("leases");
    fs::create_dir_all(&leases).unwrap();
    for id in ["protected-a", "protected-b"] {
        fs::write(
            leases.join(format!("{id}.lease.json")),
            br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#,
        )
        .unwrap();
    }
    let before = super::super::journal_bytes(&root).unwrap();
    let reserved = scheduled_slice(
        &store,
        1,
        1,
        1,
        u64::MAX,
        Some(Arc::new(|label| label == "live-first-walk-reserved")),
    );
    assert!(reserved["reason"]
        .as_str()
        .unwrap()
        .contains("live-first-walk-reserved"));
    drop(store);
    let open = || {
        RuntimeStore::open(crate::JournalConfig {
            root_dir: root.clone(),
            owner_id: "fixture".into(),
            external_key: None,
            created_at: OLD.into(),
        })
        .unwrap()
    };

    let tick = |owner: &RuntimeStore, number| {
        let row = scheduled_slice(owner, 1, 1, number, u64::MAX, None);
        let cost = &row["cost"];
        let input = cost["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
        let totals = &cost["io"]["conservativeCumulative"];
        if row["reason"] != "over_budget_nothing_more_allowed" {
            assert!(totals["readBytes"].as_u64().unwrap() <= input * 3);
            assert!(totals["writtenBytes"].as_u64().unwrap() <= input + input / 2);
        }
        let gzip = cost["io"]["transfers"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| {
                t["fileId"]
                    .as_str()
                    .is_some_and(|id| id.trim_end_matches("#generated").ends_with(".jsonl.gz"))
            })
            .map(|t| t["readBytes"].as_u64().unwrap())
            .sum::<u64>();
        let cursor_bytes = super::super::file_size(&root.join(checkpoint::CURSOR));
        let plan_bytes = super::super::file_size(&root.join(checkpoint::PLAN));
        let ticket_bytes = super::super::file_size(&root.join(checkpoint::WORK));
        let mut balance = Value::Null;
        if cursor_bytes != 0 {
            let path = root.clone();
            balance = owner
                .compaction_exclusive(move |j| {
                    let signer = j.record_verifier();
                    let mut b = cost::durable_balance_for_test(&path, &signer).unwrap();
                    let cursor = checkpoint::read(&path, checkpoint::CURSOR, &signer).unwrap();
                    b["tick"] = cursor["budget"]["tick"].clone();
                    b["offset"] = cursor["budget"]["checkpoint"]["sourceOffset"].clone();
                    b
                })
                .unwrap();
        }
        println!("F8_DENSE tick={number} bytes={} end={} member={member_bytes} records={member_records} reason={} gzip={gzip} plan={plan_bytes} cursor={cursor_bytes} ticket={ticket_bytes} covered={input} io={} cumulative={totals} balance={balance}",
            row["totalBeforeBytes"], row["totalAfterBytes"], row["reason"], cost["io"]["total"]);
        row
    };
    let first = tick(&open(), 1);
    let second = tick(&open(), 2);
    assert_eq!(first["reason"], "archive_checkpoint_saved");
    assert!(
        first["cost"]["checkpoint"]["sourceOffset"]
            .as_u64()
            .unwrap()
            >= member_bytes
    );
    assert_eq!(second["reason"], "archive_checkpoint_saved");
    assert_eq!(ledger::read_raw(&root).unwrap().unwrap(), original);
    let cursor_path = root.join(checkpoint::CURSOR);
    let durable = fs::read(&cursor_path).unwrap();
    let stopped = scheduled_slice(
        &open(), 1, 1, 3, u64::MAX,
        Some(Arc::new(|label| label == "expiry-output-member-written")),
    );
    assert!(stopped["reason"].as_str().unwrap().contains("expiry-output-member-written"));
    assert_eq!(fs::read(&cursor_path).unwrap(), durable);
    let owner = open();
    let published = (4..=9)
        .map(|n| tick(&owner, n))
        .find(|row| row["reason"] == "archive_details_expired")
        .expect("archive details published");
    assert!(published["totalAfterBytes"].as_u64().unwrap() < before);
    drop(owner);

    let settled = open();
    let idle = tick(&settled, 10);
    assert_eq!(idle["reason"], "over_budget_nothing_more_allowed");
    assert_eq!(
        idle["cost"]["io"]["total"],
        json!({"readBytes":0,"writtenBytes":0})
    );
    let mut expected = original_dense;
    for event in &mut expected {
        if event["kind"] == "tool.stderr" && event["payload"]["chunk"] == "x" {
            event["payload"]["chunk"] = json!("");
        }
    }
    assert!(settled.read_run_full("dense").unwrap() == expected);
    for (id, history) in ["protected-a", "protected-b"].into_iter().zip(protected) {
        assert!(settled.read_run_full(id).unwrap() == history);
    }
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
}

#[test]
fn deletion_resumes_beyond_the_normal_archive_allowance_without_a_fresh_budget() {
    use super::super::{cost, expiry_checkpoint as cp, forget};
    use codevalanche_fs_journal::io_scope;
    let mut f = ResumeFixture::with_size(1024);
    let signer = f.store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    let original = f.store.read_run_full("older").unwrap();
    assert!(serde_json::to_string(&original).unwrap().contains("older archived message"));
    assert_eq!(forget::add(&f.root, &signer, [String::from("older")]).unwrap(), 1);
    // The live rewrite and the archive have independent allowances.
    let live = f.tick(1, u64::MAX, None);
    assert_eq!(live["reason"], "archived");
    assert!(forget::read(&f.root, &signer).pending());
    let first = f.tick(2, u64::MAX, None);
    assert_eq!(first["reason"], "archive_checkpoint_saved");
    let input = first["cost"]["input"]["uniqueBytes"].as_u64().unwrap();
    let limit = 8 * input + 4 * 1024 * 1024;
    assert_eq!(first["cost"]["limits"]["readBytes"], limit);
    let control = f.store.read_run_full("recent").unwrap();
    // Exercise the real read observer but spend the old allowance in one pass,
    // instead of requiring dozens of interrupted scheduled ticks on Windows.
    let mut used = {
        let c = cost::Cost::begin(&f.root).unwrap();
        c.run(|| {
            cost::bootstrap_resume(&f.root, &signer).unwrap();
            let cursor = cp::read(&f.root, cp::CURSOR, &signer).unwrap();
            cost::check_intent(&cursor["intent"]).unwrap();
            cost::restore(&cursor).unwrap();
            let work = cp::ticket(&f.root, &signer).unwrap().unwrap();
            cost::recover_ticket(&work, &cursor).unwrap();
            let path = f.root.join(cp::PLAN);
            let len = fs::metadata(&path).unwrap().len();
            assert!(len > 0 && len <= input);
            for _ in 0..=3 * input / len {
                io_scope::read(&path).unwrap();
            }
        });
        c.receipt()["io"]["conservativeCumulative"]["readBytes"].as_u64().unwrap()
    };
    assert!(used > 3 * input && used <= limit);
    f = f.reopen();
    for i in 3..=34 {
        let line = f.tick(i, u64::MAX, None);
        let charged = line["cost"]["io"]["conservativeCumulative"]["readBytes"].as_u64().unwrap();
        assert!(charged >= used && charged <= limit, "charged {used} -> {charged} on tick {i}");
        used = charged;
        if line["reason"] == "archive_details_expired" {
            assert_eq!(line["outcome"], "committed");
            assert!(!f.root.join(RECEIPT).exists());
            assert!(!f.root.join("compaction.lock").exists());
            let reopened = f.reopen();
            assert_eq!(reopened.store.read_run_full("recent").unwrap(), control);
            let remaining = reopened.store.read_run_full("older").unwrap();
            assert!(!serde_json::to_string(&remaining).unwrap().contains("older archived message"));
            return;
        }
        assert_eq!(line["reason"], "archive_checkpoint_saved");
    }
    panic!("deletion did not finish in the scheduled slices");
}

#[test]
fn deletion_after_a_checkpoint_cannot_reclassify_an_ordinary_archive() {
    use super::super::forget;
    let f = ResumeFixture::with_size(1024);
    let first = f.tick(1, u64::MAX, None);
    assert_eq!(first["reason"], "archive_checkpoint_saved");
    let input = first["cost"]["input"]["uniqueBytes"].as_u64().unwrap();
    let signer = f.store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    assert_eq!(forget::add(&f.root, &signer, [String::from("older")]).unwrap(), 1);
    let f = f.reopen();
    let line = f.tick(2, u64::MAX,
        Some(Arc::new(|s| s == "expiry-bootstrap-controls")));
    assert_eq!(line["cost"]["limits"]["readBytes"], 3 * input);
    assert_eq!(line["cost"]["limits"]["writtenBytes"], input + input / 2);
    assert!(line["reason"].as_str().unwrap_or("").contains("expiry-bootstrap-controls"));
    // 'older' was already age-eligible. Its removal policy nonetheless changed.
    let resumed = f.tick(3, u64::MAX, None);
    assert_eq!(resumed["reason"], "archive_checkpoint_eligibility_changed");
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), f.original);
    assert!(!f.root.join(RECEIPT).exists());
    f.reopen().check_history(false);
}

#[test]
fn a_held_deletion_does_not_change_the_allowance_of_an_unrelated_archive() {
    use super::super::{expiry_checkpoint as cp, forget};
    let f = ResumeFixture::with_size(1024);
    let signer = f.store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    let lease = f.root.join("leases/recent.lease.json");
    fs::create_dir_all(lease.parent().unwrap()).unwrap();
    fs::write(&lease, br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#).unwrap();
    assert_eq!(forget::add(&f.root, &signer, [String::from("recent")]).unwrap(), 1);
    let first = f.tick(1, u64::MAX, None);
    assert_eq!(first["reason"], "archive_checkpoint_saved");
    let input = first["cost"]["input"]["uniqueBytes"].as_u64().unwrap();
    let work = cp::ticket(&f.root, &signer).unwrap().unwrap();
    assert_eq!(work["hardRead"], format!("{:016x}", 3 * input));
    assert_eq!(work["hardWrite"], format!("{:016x}", input + input / 2));
    let f = f.reopen();
    let resumed = f.tick(2, u64::MAX, Some(Arc::new(|s| s == "expiry-bootstrap-controls")));
    assert!(resumed["reason"].as_str().unwrap_or("").contains("expiry-bootstrap-controls"));
    assert_eq!(resumed["cost"]["limits"]["readBytes"], 3 * input);
    assert!(forget::read(&f.root, &signer).pending());
    assert_eq!(f.store.read_run_full("recent").unwrap(), f.histories[2]);
}

#[test]
fn old_archive_ticket_keeps_the_original_balance_and_rejects_an_inexact_ceiling() {
    use super::super::expiry_checkpoint as cp;
    for exact in [false, true] {
        let f = ResumeFixture::with_size(1024);
        let first = f.tick(1, u64::MAX, None);
        assert_eq!(first["reason"], "archive_checkpoint_saved");
        let input = first["cost"]["input"]["uniqueBytes"].as_u64().unwrap();
        let signer = f.store.compaction_exclusive(|j| j.record_verifier()).unwrap();
        // An older writer could sign deletion limits in WORK while its
        // ordinary admission record retained the smaller debit and limits.
        let mut work = cp::ticket(&f.root, &signer).unwrap().unwrap();
        let read = 8 * input + 4 * 1024 * 1024 + u64::from(!exact);
        let written = 4 * input + 4 * 1024 * 1024;
        work["hardRead"] = json!(format!("{read:016x}"));
        work["hardWrite"] = json!(format!("{written:016x}"));
        work["readUpper"] = json!(format!("{:016x}", 3 * input + 1));
        fs::write(f.root.join(cp::WORK), cp::ticket_bytes(work, &signer).unwrap()).unwrap();
        let f = f.reopen();
        let resumed = f.tick(2, u64::MAX, Some(Arc::new(|s| s == "expiry-bootstrap-controls")));
        assert_eq!(resumed["cost"]["limits"]["readBytes"], 3 * input);
        assert_eq!(resumed["cost"]["limits"]["writtenBytes"], input + input / 2);
        if !exact {
            assert_eq!(resumed["reason"], "archive_checkpoint_recovered");
            assert!(!f.root.join(RECEIPT).exists());
            f.reopen().check_history(false);
            continue;
        }
        assert!(resumed["reason"].as_str().unwrap_or("").contains("expiry-bootstrap-controls"),
            "unexpected outcome {}", resumed["reason"]);
        for k in ["readBytes", "writtenBytes"] {
            let actual = first["cost"]["io"]["total"][k].as_u64().unwrap()
                + resumed["cost"]["io"]["total"][k].as_u64().unwrap();
            let charged = resumed["cost"]["io"]["conservativeCumulative"][k].as_u64().unwrap();
            assert!(actual <= charged && charged <= resumed["cost"]["limits"][k].as_u64().unwrap());
        }
        let done = f.tick(3, u64::MAX, None);
        assert_eq!(done["reason"], "archive_details_expired");
        assert_eq!(done["cost"]["limits"]["readBytes"], 3 * input);
        f.reopen().check_history(true);
    }
}

#[test]
fn exhausted_unpublished_archive_keeps_a_recoverable_copy() {
    use super::super::expiry_checkpoint::{CURSOR, PLAN, WORK};
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    let signer = f.store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    super::super::cost::exhaust_archive_reads(&f.root, &signer);
    let controls = [RECEIPT, CURSOR, PLAN, WORK].map(|n| (n, fs::read(f.root.join(n)).unwrap()));
    let tx: Value = serde_json::from_slice(&controls[0].1).unwrap();
    let backup = f.root.join(format!("archive-recovery-{}", &tx["mac"].as_str().unwrap()[..32]));
    let f = f.reopen();
    let line = f.tick(2, u64::MAX, None);
    assert_eq!(line["reason"], "archive_generation_recovered");
    let io = &line["cost"]["io"];
    assert!(io["total"]["readBytes"].as_u64().unwrap() <= io["recoveryJob"]["readLimit"].as_u64().unwrap());
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), f.original);
    for (name, bytes) in controls {
        assert!(!f.root.join(name).exists());
        assert_eq!(fs::read(backup.join(name)).unwrap(), bytes);
    }
    f.reopen().check_history(false);
}

#[test]
fn interrupted_unpublished_recovery_keeps_order_and_cannot_recharge() {
    use super::super::{cost, expiry_checkpoint::{CURSOR, PLAN, WORK}};
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    let signer = f.store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    cost::exhaust_archive_reads(&f.root, &signer);
    let original = fs::read(f.root.join(WORK)).unwrap();
    let plan = fs::read(f.root.join(PLAN)).unwrap();
    let tx: Value = serde_json::from_slice(&fs::read(f.root.join(RECEIPT)).unwrap()).unwrap();
    let backup = f.root.join(format!("archive-recovery-{}", &tx["mac"].as_str().unwrap()[..32]));
    // A competing file interrupts the second control move. Never overwrite it.
    fs::create_dir(&backup).unwrap();
    fs::write(backup.join(PLAN), b"other owner").unwrap();
    let first = f.tick(2, u64::MAX, None);
    assert!(first["reason"].as_str().unwrap().contains("archive_recovery_backup_conflict"));
    assert_eq!(fs::read(backup.join(PLAN)).unwrap(), b"other owner");
    assert_eq!(fs::read(backup.join(WORK)).unwrap(), original);
    assert!(f.root.join(RECEIPT).is_file() && f.root.join(CURSOR).is_file());
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), f.original);
    let used = cost::durable_balance_for_test(&f.root, &signer).unwrap()["upperRead"].as_u64().unwrap();
    assert!(used > 0);
    fs::rename(backup.join(PLAN), backup.join("conflict")).unwrap();
    let f = f.reopen();
    let second = f.tick(3, u64::MAX, None);
    assert_eq!(second["reason"], "archive_generation_recovered");
    let io = &second["cost"]["io"];
    assert!(io["conservativeCumulative"]["readBytes"].as_u64().unwrap() >= used + io["total"]["readBytes"].as_u64().unwrap());
    assert_eq!(fs::read(backup.join(PLAN)).unwrap(), plan);
    assert_eq!(fs::read(backup.join(WORK)).unwrap(), original);
    f.reopen().check_history(false);
}

#[test]
fn scheduled_recovery_measures_the_final_inventory_once() {
    use super::super::expiry_checkpoint::WORK;
    let f = ResumeFixture::new();
    assert_eq!(f.tick(1, u64::MAX, None)["reason"], "archive_checkpoint_saved");
    for i in 0..128 {
        fs::create_dir(f.root.join(format!("receipt-{i}"))).unwrap();
    }
    fs::write(f.root.join(WORK), b"invalid").unwrap();
    let f = f.reopen();
    let line = f.tick(2, u64::MAX, None);
    assert_eq!(line["reason"], "archive_checkpoint_recovered");
    let visits = line["cost"]["io"]["operations"]["directory"].as_u64().unwrap();
    eprintln!("after-attempt directory visits: {visits}");
    assert!((128..192).contains(&visits));
    assert_eq!(line["totalAfterBytes"], super::super::journal_bytes(&f.root).unwrap());
    assert_eq!(line["cost"]["inventory"]["afterBytes"], line["totalAfterBytes"]);
    f.check_history(false);
}

#[test]
fn cold_recovery_refuses_a_changed_intent_before_retiring_either_generation() {
    let f = ResumeFixture::new();
    let (mut tx, active) = stop_after_publication(&f);
    let prior = archive::paths(&f.root, tx["old"].as_str().unwrap());
    let next = archive::paths(&f.root, tx["new"].as_str().unwrap());
    let receipt = f.root.join(RECEIPT);
    let original = fs::read(&receipt).unwrap();
    tx["new"] = json!("unexpected");
    let damaged = persisted_json_line(&tx);
    fs::write(&receipt, &damaged).unwrap();

    let f = f.reopen();
    let refused = f.tick(3, u64::MAX, None);
    assert_eq!(refused["reason"], "expiry_receipt_invalid");
    assert_eq!(fs::read_to_string(&receipt).unwrap(), damaged);
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), active);
    for files in [&prior, &next] {
        assert!(files.archive.is_file() && files.index.is_file());
    }
    fs::write(&receipt, original).unwrap();
    let f = f.reopen();
    assert_eq!(f.tick(4, u64::MAX, None)["reason"], "archive_generation_recovered");
    assert_eq!(ledger::read_raw(&f.root).unwrap().unwrap(), active);
    f.check_history(true);
}
