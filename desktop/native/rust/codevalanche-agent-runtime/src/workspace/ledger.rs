use codevalanche_projects::{files::lease::{DirectoryLease,LeaseReleaseError}, fs, registry, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::Value;
use std::sync::OnceLock;
#[cfg(test)]
#[derive(Clone,Copy,PartialEq,Eq)] enum Fault {None, WriteAfterCommit, WriteDifferent, ReleaseCleanup, ReleaseCompromise}
#[cfg(test)] thread_local!{static FAULT:std::cell::Cell<Fault>=const{std::cell::Cell::new(Fault::None)};}

pub fn schema(name: &str) -> &'static Value {
    static SCHEMAS: OnceLock<Value> = OnceLock::new();
    &SCHEMAS.get_or_init(||serde_json::from_str(include_str!("schemas.json")).expect("captured workspace schemas"))[name]
}
pub fn parse(name: &str, raw: &Value) -> ProjectsResult<Value> {
    codevalanche_projects::studio::history::parse_schema(schema(name),raw)
}
pub fn redact(value: &Value) -> Value {
    match value {
        Value::Object(o)=>Value::Object(o.iter().map(|(k,v)| (k.clone(),if regex::Regex::new("(?i)api[-_]?key|authorization|cookie|password|secret|session|token").unwrap().is_match(k){Value::String("[REDACTED]".into())}else{redact(v)})).collect()),
        Value::Array(a)=>Value::Array(a.iter().map(redact).collect()),
        _=>value.clone(),
    }
}

pub fn fresh(ctx: &ProjectsContext, m: &Value, action: &str) -> ProjectsResult<Value> {
    let hint = registry::read_manifest_raw(ctx,m["id"].as_str().unwrap_or(""))?;
    ctx.authorize_workspace(&hint, action)?;
    let current = registry::get(ctx, m["id"].as_str().unwrap_or(""))?;
    ctx.authorize_workspace(&current, action)?;
    ctx.root(&current)?;
    ctx.metadata_root(&current)?;
    Ok(current)
}
fn is_prompt_queue(relative: &str) -> bool {
    relative.starts_with(".creator/prompt-queues/") && relative.ends_with(".json")
}

pub fn read(ctx: &ProjectsContext, m: &Value, relative: &str) -> ProjectsResult<Option<Value>> {
    let root = ctx.metadata_root(m)?;
    let path = fs::checked_path(&root, relative, false)?;
    match std::fs::read_to_string(path) {
        Ok(v) if v.trim().is_empty() => Ok(None),
        Ok(v) => serde_json::from_str(&v).map(Some).map_err(|error| {
            if is_prompt_queue(relative) { super::queue::invalid_document() } else { error.into() }
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
/// The same directory lock and durable rename used by the incumbent ledger.
/// Re-resolve the current root after acquiring the lock and before publication.
pub fn update<T>(ctx: &ProjectsContext, m: &Value, relative: &str, action: &str, f: impl FnOnce(Option<Value>) -> ProjectsResult<(Value,T)>) -> ProjectsResult<T> {
    let current = fresh(ctx,m,action)?;
    let root = ctx.metadata_root(&current)?;
    let lease = DirectoryLease::ledger(ctx,&root,&format!("{relative}.lock"),"codevalanche_workspace_ledger_lock_timeout")?;
    let current = fresh(ctx,&current,action)?;
    if ctx.metadata_root(&current)? != root { return Err(ProjectsError::new(409,"workspace_root_changed","Workspace root changed.")); }
    let (value,result) = f(read(ctx,&current,relative)?)?;
    // The incumbent validates every newly produced queue document before rename.
    let value=if is_prompt_queue(relative){parse("queue",&value)?}else{value};
    lease.check()?;
    let current = fresh(ctx,&current,action)?;
    if ctx.metadata_root(&current)? != root { return Err(ProjectsError::new(409,"workspace_root_changed","Workspace root changed.")); }
    let path = fs::checked_path(&root,relative,true)?;
    let write=fs::write_json(&path,&value);
    #[cfg(test)] let write=match FAULT.with(|f|f.get()) {
        Fault::WriteAfterCommit=>write.and_then(|_|Err(ProjectsError::new(500,"injected","ambiguous write"))),
        Fault::WriteDifferent=>write.and_then(|_|{fs::write_json(&path,&serde_json::json!({"different":true}))?;Err(ProjectsError::new(500,"injected","ambiguous write"))}),
        _=>write,
    };
    if let Err(error)=write {
        // An atomic rename may have committed before a later filesystem error.
        // Reconcile only while the same lease and live root remain authoritative.
        lease.check()?;let checked=fresh(ctx,&current,action)?;
        if ctx.metadata_root(&checked)?!=root{return Err(ProjectsError::new(409,"workspace_root_changed","Workspace root changed."));}
        let exact=read(ctx,&checked,relative).ok().flatten().is_some_and(|disk|disk==value);
        if !exact{return Err(error);}
    }
    // An ownership failure is distinct from a post-sideline cleanup failure.
    // Keep the committed document attached if ownership is no longer provable.
    if let Err(mut error)=lease.check(){error.details=Some(serde_json::json!({"publishedDocument":value}));return Err(error);}
    #[cfg(test)] if FAULT.with(|f|f.get())==Fault::ReleaseCompromise {std::fs::write(root.join(format!("{relative}.lock")).join("foreign"),b"evidence")?;}
    let released=lease.finish_classified();
    #[cfg(test)] let released=if FAULT.with(|f|f.get())==Fault::ReleaseCleanup && released.is_ok(){Err(LeaseReleaseError::CleanupOnly(ProjectsError::new(500,"injected","cleanup failed")))}else{released};
    match released{
        Ok(())|Err(LeaseReleaseError::CleanupOnly(_))=>Ok(result),
        Err(LeaseReleaseError::Uncertain(mut error))=>{error.details=Some(serde_json::json!({"publishedDocument":value}));Err(error)}
    }
}
pub fn uuid() -> String {
    use rand::RngCore;
    let mut bytes=[0u8;16]; rand::thread_rng().fill_bytes(&mut bytes);
    bytes[6]=(bytes[6]&15)|64; bytes[8]=(bytes[8]&63)|128;
    let h=bytes.iter().map(|b|format!("{b:02x}")).collect::<String>();
    format!("{}-{}-{}-{}-{}",&h[..8],&h[8..12],&h[12..16],&h[16..20],&h[20..])
}
#[cfg(test)]
mod publication_tests {
    use super::*;
    use crate::workspace::{queue,review,ports::{Scope,QueueRunOwner,QueueAdmissionGuard,QueueRunStatus,ClaimRecoveryEvidence}};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize,Ordering};
    struct Guard;impl QueueAdmissionGuard for Guard{}
    #[derive(Default)] struct Owner(AtomicUsize);
    impl QueueRunOwner for Owner {
        fn admission_guard<'a>(&'a self,_:&Scope<'_>)->ProjectsResult<Box<dyn QueueAdmissionGuard+'a>>{Ok(Box::new(Guard))}
        fn occupied(&self,_:&Scope<'_>)->ProjectsResult<bool>{Ok(false)}
        fn run_status(&self,_:&Scope<'_>,_:&str,_:&str)->ProjectsResult<QueueRunStatus>{Ok(QueueRunStatus::Unknown)}
        fn recovery_evidence(&self,_:&Scope<'_>,_:&Value)->ProjectsResult<ClaimRecoveryEvidence>{Ok(ClaimRecoveryEvidence::Unknown)}
        fn verify_start_binding(&self,_:&Scope<'_>,_:&Value,_:&str,_:&str)->ProjectsResult<bool>{Ok(false)}
        fn wake(&self,_:&Scope<'_>){self.0.fetch_add(1,Ordering::SeqCst);}
    }
    fn fixture()->(tempfile::TempDir,ProjectsContext,Value){
        let base=std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name owned test storage");let t=tempfile::tempdir_in(base).unwrap();
        let c=ProjectsContext{storage_root:t.path().join("projects"),profile_dir:t.path().join("profile"),home_dir:t.path().join("home"),tenant_id:"local-dev".into(),owner_id:"local-user".into(),now:"2026-10-29T00:00:00.000Z".into(),authorization:None};std::fs::create_dir_all(&c.home_dir).unwrap();
        let m=registry::handle(&c,"POST",None,&std::collections::BTreeMap::new(),&json!({"name":"ledger fixture"})).unwrap()["workspace"].clone();(t,c,m)
    }
    #[test]
    fn v04_damaged_queue_files_report_invalid_payload_and_leave_other_queues_live() {
        let (_temp, ctx, manifest) = fixture();
        let metadata = ctx.metadata_root(&manifest).unwrap();
        let relative = format!(".creator/prompt-queues/{}.json", queue::path_segment("default").unwrap());
        let queue_path = fs::checked_path(&metadata, &relative, true).unwrap();
        std::fs::create_dir_all(queue_path.parent().unwrap()).unwrap();
        let mut wrong_shape = queue::empty(&manifest["id"], "default", &ctx.now);
        wrong_shape["rows"] = json!("unavailable");
        let intent = json!({
            "kind": "clear", "conversationId": "default", "expectedGeneration": "pqg_0",
            "expectedSequence": 0, "idempotencyKey": "clear-fixture",
        });

        for bytes in [b"{".to_vec(), serde_json::to_vec(&wrong_shape).unwrap()] {
            std::fs::write(&queue_path, &bytes).unwrap();
            for error in [
                queue::read(&ctx, &manifest, "default").unwrap_err(),
                queue::apply(&ctx, &manifest, "default", &intent, &Owner::default()).unwrap_err(),
            ] {
                assert_eq!((error.status, error.message.as_str()), (422, "invalid_payload"));
            }
            assert_eq!(std::fs::read(&queue_path).unwrap(), bytes);
            assert_eq!(queue::read(&ctx, &manifest, "other").unwrap()["rows"], json!([]));
        }
    }
    #[test]
    fn committed_cleanup_and_ambiguous_write_reconcile_but_compromise_refuses(){
        for fault in [Fault::ReleaseCleanup,Fault::WriteAfterCommit,Fault::WriteDifferent,Fault::ReleaseCompromise] {
            let(_t,c,m)=fixture();let owner=Owner::default();let intent=json!({"kind":"enqueue","conversationId":"default","expectedGeneration":"pqg_0","expectedSequence":0,"idempotencyKey":"one","priority":"back","payload":{"id":"p","body":"hi","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"}});
            FAULT.with(|f|f.set(fault));let result=queue::apply(&c,&m,"default",&intent,&owner);FAULT.with(|f|f.set(Fault::None));
            if matches!(fault,Fault::ReleaseCleanup|Fault::WriteAfterCommit){assert!(result.is_ok());assert_eq!(owner.0.load(Ordering::SeqCst),1);assert_eq!(queue::read(&c,&m,"default").unwrap()["rows"].as_array().unwrap().len(),1);assert_eq!(queue::apply(&c,&m,"default",&intent,&owner).unwrap()["snapshot"]["rows"].as_array().unwrap().len(),1);}
            else {assert!(result.is_err());assert_eq!(owner.0.load(Ordering::SeqCst),0);}
        }
        let(_t,c,m)=fixture();let request=json!({"kind":"comment","runId":"run","path":"src/a.ts","scope":"hunk","hunkId":format!("hunk_{}","1".repeat(32)),"diffSha256":"a".repeat(64),"comment":"one"});
        FAULT.with(|f|f.set(Fault::ReleaseCleanup));let result=review::write(&c,&m,&request);FAULT.with(|f|f.set(Fault::None));assert!(result.is_ok());assert_eq!(review::read(&c,&m).unwrap().as_array().unwrap().len(),1);
    }
}
