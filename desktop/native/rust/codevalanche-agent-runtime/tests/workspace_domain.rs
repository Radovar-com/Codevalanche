use codevalanche_agent_runtime::workspace;
use serde_json::{json,Value};
use workspace::ports::{QueueRunStatus,ClaimRecoveryEvidence};
use codevalanche_projects::{ProjectsContext,ProjectsResult,registry};
use std::{collections::BTreeMap,sync::{Arc,Mutex,atomic::{AtomicBool,AtomicUsize,Ordering}}};
fn fixture()->(tempfile::TempDir,ProjectsContext,Value){
    let base=std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must locate owned test storage");let t=tempfile::tempdir_in(base).unwrap();
    let c=ProjectsContext{storage_root:t.path().join("projects"),profile_dir:t.path().join("profile"),home_dir:t.path().join("home"),tenant_id:"local-dev".into(),owner_id:"local-user".into(),now:"2026-10-29T00:00:00.000Z".into(),authorization:None};
    std::fs::create_dir_all(&c.home_dir).unwrap();let m=registry::handle(&c,"POST",None,&BTreeMap::new(),&json!({"name":"Workspace fixture"})).unwrap()["workspace"].clone();(t,c,m)
}
#[derive(Default)]
struct Owners{
    reopened: Option<Arc<codevalanche_agent_runtime::RuntimeStore>>,
    gone:Mutex<std::collections::BTreeSet<String>>,purged:Mutex<std::collections::BTreeSet<String>>,occupied:AtomicBool,start_valid:AtomicBool,wakes:AtomicUsize,status:Mutex<Option<QueueRunStatus>>,browser:Mutex<Vec<Value>>,kept_after_first_read:AtomicBool,agent_works:AtomicBool,preparing:undo_preparation::Asked,harness_reads:AtomicUsize}
struct TestAdmission;
impl workspace::ports::QueueAdmissionGuard for TestAdmission{}
impl workspace::ports::ConversationOwner for Owners{fn canonical_id(&self,_:&ProjectsContext,_:&Value,id:&str,_:bool)->ProjectsResult<String>{Ok(id.trim().into())}fn assert_not_purged(&self,_:&ProjectsContext,_:&Value,id:&str)->ProjectsResult<()>{if self.purged.lock().unwrap().contains(id){Err(codevalanche_projects::ProjectsError::new(404,"not_found","Not found."))}else{Ok(())}}}
impl workspace::ports::BrowserOwner for Owners{
    fn wait_commands(&self,_:&ProjectsContext,_:&Value,client:&str,wait:u64,_:&AtomicBool)->ProjectsResult<Option<Vec<Value>>>{if client=="held"{std::thread::sleep(std::time::Duration::from_millis(wait));return Ok(Some(vec![]));}Ok((client=="registered").then(||vec![]))}
    fn register(&self,_:&ProjectsContext,_:&Value,client:&str,screenshots:bool)->ProjectsResult<()>{self.browser.lock().unwrap().push(json!({"client":client,"screenshots":screenshots}));Ok(())}
    fn unregister(&self,_:&ProjectsContext,_:&Value,_:&str)->ProjectsResult<()>{Ok(())}
    fn hold(&self,_:&ProjectsContext,_:&Value,client:&str,tab:&str,held:bool)->ProjectsResult<bool>{self.browser.lock().unwrap().push(json!({"tab":tab,"held":held}));Ok(client=="registered")}
    fn begin(&self,_:&ProjectsContext,_:&Value,_:&str,command:&str)->ProjectsResult<bool>{Ok(command=="known")}
    fn complete(&self,_:&ProjectsContext,_:&Value,_:&str,_:&str,result:&Value)->ProjectsResult<bool>{self.browser.lock().unwrap().push(result.clone());Ok(true)}
}
impl workspace::ports::ComputerUseOwner for Owners{
    fn session(&self,_:&ProjectsContext,_:&Value)->ProjectsResult<Option<Value>>{Ok(None)}
    fn stop(&self,_:&ProjectsContext,_:&Value,_:&str)->ProjectsResult<Value>{Ok(json!({"ok":true,"stopped":true}))}
    fn decide(&self,_:&ProjectsContext,_:&Value,nonce:&str,_:workspace::ports::ComputerDecision)->ProjectsResult<Value>{Err(codevalanche_projects::ProjectsError::new(500,"",nonce))}
}
impl workspace::ports::HarnessTurnOwner for Owners{
    fn retained(&self,_:&workspace::ports::Scope<'_>)->ProjectsResult<workspace::ports::HarnessTurn>{let read=self.harness_reads.fetch_add(1,Ordering::SeqCst);if self.kept_after_first_read.load(Ordering::SeqCst)&&read>0{return Ok(workspace::ports::HarnessTurn{kept:true,run_id:Some("kept-run".into()),running:false});}Ok(workspace::ports::HarnessTurn{kept:false,run_id:None,running:false})}
    // As the native owner: a kept actor found by the second read is not dropped work.
    fn dropped(&self,_:&workspace::ports::Scope<'_>)->ProjectsResult<Option<workspace::ports::DroppedWork>>{if self.kept_after_first_read.load(Ordering::SeqCst){return Ok(None);}Ok(Some(workspace::ports::DroppedWork{run_id:"ended-run".into(),task_count:2,reason:"process_ended".into(),closure_confirmed:true,closure_assumed:false,resumed:false}))}
}
struct TestTurnGuard;
impl workspace::ports::TurnRecoveryGuard for TestTurnGuard{
 fn owner_is_dead(&self,store:&codevalanche_fs_journal::turn::TurnStore,turn:&codevalanche_fs_journal::turn::TurnRecord)->ProjectsResult<bool>{Ok(!store.owner_alive(turn).unwrap())}
}
impl workspace::ports::TurnMutationOwner for Owners{
    fn undo_blocked_by_overlap(&self, ctx: &ProjectsContext, m: &Value, run_id: &str) -> ProjectsResult<bool> {
        let Some(journal) = &self.reopened else { return Ok(run_id == "late-overlap") };
        Ok(workspace::turns::overlap_conversation(journal, ctx, m, run_id, false)?.is_some_and(|cid| {
            let store = codevalanche_conversations::Context::new(ctx.clone());
            codevalanche_conversations::conversations::get(&store, m["id"].as_str().unwrap(), &cid)
                .is_ok_and(|row| row.is_some())
        }))
    }
    fn commands_without_undo(&self, ctx: &ProjectsContext, m: &Value, run_id: &str, lost: bool) -> ProjectsResult<bool> {
        let Some(journal) = &self.reopened else { return Ok(false) };
        Ok(workspace::turns::commands_conversation(journal, ctx, m, run_id, lost)?.is_some())
    }
    fn undo_unavailable(&self, ctx: &ProjectsContext, m: &Value, run_id: &str, lost: bool) -> ProjectsResult<Option<&'static str>> {
        let Some(journal) = &self.reopened else { return Ok(None) };
        Ok(workspace::turns::unavailable_conversation(journal, ctx, m, run_id, lost)?.map(|(reason, _)| reason))
    }
    fn last_sign_ms(&self, turn: &str) -> ProjectsResult<Option<i64>> {
        match &self.reopened {
            Some(journal) => Ok(workspace::turns::last_sign_ms(journal, turn).unwrap()),
            None => Ok(Some(chrono::Utc::now().timestamp_millis())),
        }
    }
    fn quiet(&self) -> bool { self.preparing.ask(); !self.agent_works.load(Ordering::SeqCst) }
    fn spoke_only(&self, m: &Value, run_id: &str) -> bool {
        self.reopened.as_ref().is_some_and(|journal| workspace::turns::spoke_only(journal, m, run_id))
    }
    fn reserve_recovery<'a>(&'a self,_:&ProjectsContext,_:&Value)->ProjectsResult<Box<dyn workspace::ports::TurnRecoveryGuard+'a>>{Ok(Box::new(TestTurnGuard))}fn prepare_mutation(&self,_:&ProjectsContext,_:&Value,_:&codevalanche_fs_journal::turn::TurnStore,_:&str)->ProjectsResult<()>{Ok(())}}
impl workspace::ports::QueueRunOwner for Owners{
    fn admission_guard<'a>(&'a self,_:&workspace::ports::Scope<'_>)->ProjectsResult<Box<dyn workspace::ports::QueueAdmissionGuard+'a>>{Ok(Box::new(TestAdmission))}
    fn occupied(&self,_:&workspace::ports::Scope<'_>)->ProjectsResult<bool>{Ok(self.occupied.load(Ordering::SeqCst))}
    fn run_status(&self,_:&workspace::ports::Scope<'_>,_:&str,_:&str)->ProjectsResult<QueueRunStatus>{Ok(self.status.lock().unwrap().unwrap_or(QueueRunStatus::Unknown))}
    fn recovery_evidence(&self,_:&workspace::ports::Scope<'_>,_:&Value)->ProjectsResult<ClaimRecoveryEvidence>{Ok(ClaimRecoveryEvidence::Unknown)}
    fn verify_start_binding(&self,_:&workspace::ports::Scope<'_>,_:&Value,_:&str,_:&str)->ProjectsResult<bool>{Ok(self.start_valid.load(Ordering::SeqCst))}
    fn wake(&self,_:&workspace::ports::Scope<'_>){self.wakes.fetch_add(1,Ordering::SeqCst);}
    fn conversation_deleted(&self,scope:&workspace::ports::Scope<'_>)->ProjectsResult<bool>{Ok(self.gone.lock().unwrap().contains(scope.conversation_id))}
}
fn runtime(owner:Arc<Owners>)->workspace::WorkspaceRuntime{workspace::WorkspaceRuntime::new(workspace::WorkspaceServices{conversations:owner.clone(),browser:owner.clone(),computer:owner.clone(),harness:owner.clone(),turns:owner.clone(),queue:owner})}
fn request(m:&Value,method:&str,tail:&str,body:Value)->workspace::WorkspaceRequest{workspace::WorkspaceRequest{method:method.into(),workspace_id:m["id"].as_str().unwrap().into(),conversation_id:None,tail:tail.into(),query:BTreeMap::new(),body:workspace::BodyState::Json(body),cancelled:Arc::new(AtomicBool::new(false))}}

#[test]
fn queue_hash_omits_input_object_order_and_uses_canonical_capture_order(){
    let first=json!({"id":"p","body":"hello","createdAt":"2026-10-29T00:00:00.000Z","attachments":[],"modelId":"opaque/model","reasoningEffort":null,"mode":"write"});
    let second=json!({"mode":"write","body":"hello","modelId":"opaque/model","id":"p","reasoningEffort":null,"attachments":[],"createdAt":"2026-10-29T00:00:00.000Z"});
    assert_eq!(workspace::queue::payload_hash(&first),workspace::queue::payload_hash(&second));
}

#[test]
fn concurrent_review_edits_have_one_winner_and_never_overwrite_the_chain(){
    let(_t,c,m)=fixture();let(_,created)=workspace::review::write(&c,&m,&json!({"kind":"comment","runId":"run","path":"src/a.ts","scope":"hunk","hunkId":format!("hunk_{}","1".repeat(32)),"diffSha256":"a".repeat(64),"comment":"original"})).unwrap();
    std::thread::scope(|s|{let mut handles=vec![];for text in ["first","second"]{let(c,m,id)=(c.clone(),m.clone(),created["id"].clone());handles.push(s.spawn(move||workspace::review::write(&c,&m,&json!({"kind":"comment","op":"edit","commentId":id,"expectedRevision":1,"comment":text}))));}let results:Vec<_>=handles.into_iter().map(|h|h.join().unwrap()).collect();assert_eq!(results.iter().filter(|r|r.is_ok()).count(),1);assert_eq!(results.iter().find_map(|r|r.as_ref().err()).unwrap().status,409);});
    let rows=workspace::review::read(&c,&m).unwrap();assert_eq!(rows.as_array().unwrap().len(),2);assert_eq!(rows[1]["revision"],2);
}

#[test]
fn queue_durable_cas_retry_claim_binding_and_failure_pause(){
    let(_t,c,m)=fixture();let owner=Owners::default();let before=workspace::queue::read(&c,&m,"default").unwrap();let payload=json!({"id":"draft-1","conversationId":"default","body":"hello","createdAt":c.now,"attachments":[],"modelId":"opaque/model","reasoningEffort":null,"mode":"write"});
    let intent=json!({"kind":"enqueue","conversationId":"default","expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"],"idempotencyKey":"enqueue-1","priority":"back","payload":payload});
    let enqueued=workspace::queue::apply(&c,&m,"default",&intent,&owner).unwrap();assert_eq!(enqueued["snapshot"]["rows"].as_array().unwrap().len(),1);assert_eq!(workspace::queue::apply(&c,&m,"default",&intent,&owner).unwrap(),enqueued);
    let mut different=intent.clone();different["payload"]["body"]=json!("other words");assert_eq!(workspace::queue::apply(&c,&m,"default",&different,&owner).unwrap_err().message,"idempotency_conflict");
    let row=&enqueued["snapshot"]["rows"][0];let claim=json!({"kind":"claim","conversationId":"default","expectedGeneration":enqueued["snapshot"]["queueGeneration"],"expectedSequence":enqueued["snapshot"]["sequence"],"idempotencyKey":"claim-1","rowId":row["rowId"],"claimId":"claim-a","claimantId":"client-a"});
    owner.occupied.store(true,Ordering::SeqCst);assert_eq!(workspace::queue::apply(&c,&m,"default",&claim,&owner).unwrap_err().message,"conversation_run_active");owner.occupied.store(false,Ordering::SeqCst);let claimed=workspace::queue::apply(&c,&m,"default",&claim,&owner).unwrap();
    let start=json!({"kind":"start_claim","conversationId":"default","expectedGeneration":claimed["snapshot"]["queueGeneration"],"expectedSequence":claimed["snapshot"]["sequence"],"idempotencyKey":"start-1","rowId":row["rowId"],"claimId":"claim-a","claimantId":"client-a","serverRunId":"run-1","serverRunKind":"desktop_agent"});
    assert_eq!(workspace::queue::apply(&c,&m,"default",&start,&owner).unwrap_err().message,"run_binding_mismatch");owner.start_valid.store(true,Ordering::SeqCst);let started=workspace::queue::apply(&c,&m,"default",&start,&owner).unwrap();assert_eq!(started["snapshot"]["claims"][0]["delivery"]["serverRunId"],"run-1");
    let second=json!({"kind":"enqueue","conversationId":"default","expectedGeneration":started["snapshot"]["queueGeneration"],"expectedSequence":started["snapshot"]["sequence"],"idempotencyKey":"enqueue-2","priority":"back","payload":payload});let second=workspace::queue::apply(&c,&m,"default",&second,&owner).unwrap();
    *owner.status.lock().unwrap()=Some(QueueRunStatus::Failed);let release=json!({"kind":"release_claim","conversationId":"default","expectedGeneration":second["snapshot"]["queueGeneration"],"expectedSequence":second["snapshot"]["sequence"],"idempotencyKey":"release-1","rowId":row["rowId"],"claimId":"claim-a","claimantId":"client-a","serverRunId":"run-1"});let released=workspace::queue::apply(&c,&m,"default",&release,&owner).unwrap();assert_eq!(released["snapshot"]["dispatchPaused"],true);assert_eq!(released["snapshot"]["rows"].as_array().unwrap().len(),1);assert_eq!(workspace::queue::read(&c,&m,"default").unwrap(),released["snapshot"]);
}
#[test]
fn browser_computer_harness_and_turn_http_envelopes_preserve_refusals(){
    let(_t,c,m)=fixture();let owner=Arc::new(Owners::default());let runtime=runtime(owner.clone());
    let response=runtime.dispatch(&c,request(&m,"POST","browser-agent",json!({"clientId":"client","action":"begin","commandId":"../bad"})));assert_eq!(response.status,400);assert_eq!(response.body["error"],"browser_command_id_invalid");assert_eq!(response.headers["cache-control"],"no-store");
    let response=runtime.dispatch(&c,request(&m,"POST","browser-agent",json!({"clientId":"client","action":"complete","commandId":"known","response":{"ok":false,"error":"x".repeat(20_100),"unexpected":"ignored"}})));assert_eq!(response.status,200);assert_eq!(owner.browser.lock().unwrap()[0]["error"].as_str().unwrap().len(),20_000);
    for (nonce,expected) in [("computer_use_stale_nonce","computer_use_stale_nonce"),("private path with secrets","computer_use_decision_failed")]{let response=runtime.dispatch(&c,request(&m,"POST","activity/computer-use",json!({"action":"deny","nonce":nonce})));assert_eq!(response.status,409);assert_eq!(response.body["error"],expected);}
    let response=runtime.dispatch(&c,request(&m,"GET","harness-turn",Value::Null));assert_eq!(response.body,json!({"ok":true,"kept":false,"runId":null,"running":false,"dropped":{"runId":"ended-run","taskCount":2,"reason":"process_ended","closureConfirmed":true,"closureAssumed":false,"resumed":false}}));
    let mut req=request(&m,"GET","agent-turns",Value::Null);req.query.insert("runId".into(),"missing-turn".into());let response=runtime.dispatch(&c,req);assert_eq!(response.status,200);assert_eq!(response.body,json!({"ok":true,"turn":null,"needsRestore":false}));
    let response=runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"runId":"x","action":"undo","root":"forged"})));assert_eq!(response.status,400);
}
#[test]
fn preparing_undo_answers_at_once_and_the_first_turn_finds_the_copies(){
    let(_t,c,m)=fixture();let owner=Arc::new(Owners::default());let runtime=runtime(owner.clone());let root=c.root(&m).unwrap();
    std::fs::write(root.join("kept.txt"),"before").unwrap();owner.agent_works.store(true,Ordering::SeqCst);
    let forged=json!({"action":"prepare","root":"C:/other"});
    assert_eq!(runtime.dispatch(&c,request(&m,"POST","agent-turns",forged)).status,400);
    let mut unknown=request(&m,"POST","agent-turns",json!({"action":"prepare"}));unknown.workspace_id="missing".into();
    assert_eq!(runtime.dispatch(&c,unknown).status,404);
    let answer=runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"action":"prepare"})));
    assert_eq!((answer.status,answer.body),(202,json!({"ok":true})));
    let marked=||std::fs::read_dir(c.profile_dir.join("agent-turns")).is_ok_and(|mut states|states.any(|state|state.unwrap().path().join("prepared").exists()));
    // Asked a second time, it had left the first one without copying.
    assert!(owner.preparing.within(std::time::Duration::from_secs(20),|calls|calls.len()>1));assert!(!marked(),"it worked beside an agent");
    owner.agent_works.store(false,Ordering::SeqCst);
    // Whole, not just begun: the last mark written while the turn begins would stay beside it.
    let whole=||std::fs::read_dir(c.profile_dir.join("agent-turns")).is_ok_and(|mut states|states.any(|state|std::fs::read_to_string(state.unwrap().path().join("prepared")).is_ok_and(|mark|mark.ends_with(" whole"))));
    undo_preparation::until("nothing was prepared",whole);
    let store=codevalanche_fs_journal::turn::TurnStore::open(&root,&c.profile_dir).unwrap();
    store.begin("run",1).unwrap();assert!(!marked());
    std::fs::write(root.join("kept.txt"),"after").unwrap();store.finish("run",2).unwrap();store.undo("run",3).unwrap();
    assert_eq!(std::fs::read_to_string(root.join("kept.txt")).unwrap(),"before");
}
#[test]
fn public_invocation_records_forensic_history_and_preserves_error_as_200(){
    let(_t,c,m)=fixture();let root=c.root(&m).unwrap();std::fs::create_dir_all(root.join("src")).unwrap();std::fs::write(root.join("src").join("a.ts"),"hello\n").unwrap();let runtime=runtime(Arc::new(Owners::default()));
    let response=runtime.dispatch(&c,request(&m,"POST","agent-tools",json!({"toolName":"read_file","input":{"path":"src/a.ts","apiKey":"secret"}})));assert_eq!(response.status,200);assert_eq!(response.body["result"]["status"],"success");assert_eq!(response.body["result"]["data"]["content"],"hello\n");
    let response=runtime.dispatch(&c,request(&m,"POST","agent-tools",json!({"toolName":"read_file","input":{"path":"src/missing.ts"}})));assert_eq!(response.status,200);assert_eq!(response.body["result"]["status"],"error");
    let history=workspace::history::read(&c,&m).unwrap();assert_eq!(history["entries"].as_array().unwrap().len(),2);assert_eq!(history["entries"][0]["input"]["apiKey"],"[REDACTED]");assert_eq!(history["entries"][0]["actorUserId"],c.owner_id);
}

#[test]
fn undo_mutation_consumes_history_and_redo_uses_accepted_preimage(){
 use sha2::{Sha256,Digest};
 let(_t,c,m)=fixture();let root=c.root(&m).unwrap();std::fs::create_dir_all(root.join("src")).unwrap();std::fs::write(root.join("src/a.ts"),"after").unwrap();
 let hash=format!("{:x}",Sha256::digest(b"after"));let history=json!({"version":1,"entries":[{"id":"op-1","operationRunId":"run-1","workspaceId":m["id"],"operationKind":"WriteFile","path":"src/a.ts","status":"applied","reason":"Written","inverseOperations":[{"kind":"RestoreFile","path":"src/a.ts","content":"before"}],"postOperationState":[{"path":"src/a.ts","contentSha256":hash}],"createdAt":c.now}]});
 let meta=c.metadata_root(&m).unwrap();codevalanche_projects::fs::write_json(&meta.join(".creator/operation-history.json"),&history).unwrap();
 let response=workspace::undo::handle(&c,&m,&json!({})).unwrap();assert_eq!(response.status,200,"{:?}",response.body);assert_eq!(std::fs::read_to_string(root.join("src/a.ts")).unwrap(),"before");
 let doc:Value=serde_json::from_slice(&std::fs::read(meta.join(".creator/operation-history.json")).unwrap()).unwrap();assert_eq!(doc["entries"][0]["undoConsumedAt"],c.now);
 let redo=response.body["redoSnapshotId"].as_str().unwrap();let detail=codevalanche_projects::snapshots::read_detail(&c,&response.body["result"]["workspace"],redo,true).unwrap();assert_eq!(detail["files"][0]["content"],"after");
 let repeat=workspace::undo::handle(&c,&m,&json!({})).unwrap();assert_eq!(repeat.status,404);
}

struct DraftOwner(AtomicUsize);
impl workspace::ports::DraftConversationOwner for DraftOwner {fn create(&self,_:&ProjectsContext,_:&Value,_:&workspace::ports::DraftConversationRequest)->ProjectsResult<String>{self.0.fetch_add(1,Ordering::SeqCst);Ok("conversation-new".into())}}
#[test]
fn draft_transfer_replays_without_recreating_conversation(){
 let(_t,c,m)=fixture();let owner=Owners::default();let draft=DraftOwner(AtomicUsize::new(0));let before=workspace::queue::read(&c,&m,"draft-new").unwrap();
 let payload=json!({"id":"draft-1","conversationId":"draft-new","body":"hello","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"});
 let intent=json!({"kind":"enqueue","conversationId":"draft-new","expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"],"idempotencyKey":"one","priority":"back","payload":payload});let enqueued=workspace::queue::apply(&c,&m,"draft-new",&intent,&owner).unwrap();let snapshot=&enqueued["snapshot"];let generation=snapshot["queueGeneration"].as_str().unwrap();let sequence=snapshot["sequence"].as_u64().unwrap();
 assert_eq!(workspace::queue::materialize_draft(&c,&m,generation,sequence,&draft).unwrap(),"conversation-new");assert_eq!(workspace::queue::materialize_draft(&c,&m,generation,sequence,&draft).unwrap(),"conversation-new");assert_eq!(draft.0.load(Ordering::SeqCst),1);
 let target=workspace::queue::read(&c,&m,"conversation-new").unwrap();assert_eq!(target["rows"].as_array().unwrap().len(),1);assert_eq!(target["rows"][0]["materializedConversationId"],"conversation-new");
 let source=workspace::queue::read_observed(&c,&m,"draft-new",Some(generation)).unwrap();assert_eq!(source["draftTransfer"]["destinationConversationId"],"conversation-new");
}

#[test]
fn prompt_queue_reads_the_original_enqueue_receipt_without_posting_again() {
    const KEY: &str = "pqi_enqueue_abcdef012";
    const CLAIM_KEY: &str = "pqi_enqueue_badfeed09";
    const DRAFT_KEY: &str = "pqi_enqueue_123456789";
    let (_temp, ctx, manifest) = fixture();
    let owner = Arc::new(Owners::default());
    let runtime = runtime(owner.clone());
    let read = |ctx: &ProjectsContext, conversation: &str, generation: Option<&str>, key: Option<&str>| {
        let mut req = request(&manifest, "GET", "prompt-queue", Value::Null);
        req.query.insert("conversationId".into(), conversation.into());
        if let Some(generation) = generation {
            req.query.insert("observedGeneration".into(), generation.into());
        }
        if let Some(key) = key {
            req.query.insert("enqueueReceiptKey".into(), key.into());
        }
        runtime.dispatch(ctx, req)
    };
    let post = |ctx: &ProjectsContext, intent| runtime.dispatch(ctx, request(&manifest, "POST", "prompt-queue", intent));
    let queue_path = |conversation: &str| ctx.metadata_root(&manifest).unwrap().join(format!(
        ".creator/prompt-queues/{}.json", workspace::queue::path_segment(conversation).unwrap(),
    ));
    let payload = |conversation: &str| json!({
        "id":"draft-lost-receipt", "conversationId":conversation, "body":"Synthetic prompt", "createdAt":ctx.now,
        "attachments":[], "modelId":"fixture-model", "reasoningEffort":null, "mode":"chat"
    });
    let enqueue = |conversation: &str, key: &str, snapshot: &Value| json!({
        "kind":"enqueue", "conversationId":conversation, "idempotencyKey":key, "priority":"back", "payload":payload(conversation),
        "expectedGeneration":snapshot["queueGeneration"], "expectedSequence":snapshot["sequence"]
    });

    let before = read(&ctx, "default", None, None);
    assert!(before.body.get("enqueueReceipt").is_none());
    let mut read_only = ctx.clone();
    read_only.authorization = Some(Arc::new(DenyWrites));
    let intent = enqueue("default", KEY, &before.body["snapshot"]);
    let denied = post(&read_only, intent.clone());
    assert_eq!(denied.status, 403);
    assert_eq!(read(&ctx, "default", None, None).body, before.body);
    assert!(!queue_path("default").exists(), "a refused payload creates no ledger");
    let unconfirmed = read(&ctx, "default", None, Some(KEY));
    assert_eq!(unconfirmed.body.get("enqueueReceipt"), Some(&Value::Null));
    assert_eq!(unconfirmed.headers["cache-control"], "no-store");
    assert!(!queue_path("default").exists(), "a missing receipt read creates no ledger");
    assert_eq!(read(&ctx, "default", None, Some("pqi_enqueue_bad!key")).status, 400);
    assert_eq!(owner.wakes.load(Ordering::SeqCst), 0);

    // The response disappears before the renderer receives it. Only the
    // dispatcher reads the ordinary snapshot to process the committed row.
    assert_eq!(post(&ctx, intent).status, 200);
    let old = read(&ctx, "default", None, None).body["snapshot"].clone();
    let row_id = &old["rows"][0]["rowId"];
    let mut transition = json!({
        "kind":"claim", "conversationId":"default", "idempotencyKey":CLAIM_KEY, "rowId":row_id,
        "expectedGeneration":old["queueGeneration"], "expectedSequence":old["sequence"],
        "claimantId":"fixture-dispatcher", "claimId":"fixture-claim"
    });
    let claimed = post(&ctx, transition.clone());
    assert_eq!(claimed.status, 200, "{}", claimed.body);
    owner.start_valid.store(true, Ordering::SeqCst);
    transition["kind"] = json!("start_claim");
    transition["idempotencyKey"] = json!("fixture-start");
    transition["expectedSequence"] = claimed.body["snapshot"]["sequence"].clone();
    transition["serverRunId"] = json!("fixture-run");
    transition["serverRunKind"] = json!("desktop_agent");
    let started = post(&ctx, transition.clone());
    assert_eq!(started.status, 200, "{}", started.body);
    *owner.status.lock().unwrap() = Some(QueueRunStatus::Completed);
    transition["kind"] = json!("complete_claim");
    transition["idempotencyKey"] = json!("fixture-complete");
    transition["expectedSequence"] = started.body["snapshot"]["sequence"].clone();
    transition.as_object_mut().unwrap().remove("serverRunKind");
    let completed = post(&ctx, transition);
    assert_eq!(completed.status, 200, "{}", completed.body);
    for bucket in ["rows", "claims", "steering"] {
        assert_eq!(completed.body["snapshot"][bucket], json!([]));
    }
    let bytes = std::fs::read(queue_path("default")).unwrap();
    let wakes = owner.wakes.load(Ordering::SeqCst);
    let receipt = read(&ctx, "default", None, Some(KEY));
    assert_eq!(receipt.body["snapshot"], completed.body["snapshot"]);
    assert_eq!(receipt.body["enqueueReceipt"], json!({"sequence":old["sequence"]}));
    assert_eq!(read(&ctx, "default", None, Some(KEY)).body, receipt.body);
    assert_eq!(read(&ctx, "default", None, Some(CLAIM_KEY)).body.get("enqueueReceipt"), Some(&Value::Null));
    assert_eq!(read(&ctx, "different", None, Some(KEY)).body.get("enqueueReceipt"), Some(&Value::Null));
    assert_eq!(std::fs::read(queue_path("default")).unwrap(), bytes);
    assert_eq!(owner.wakes.load(Ordering::SeqCst), wakes);

    let draft_before = read(&ctx, "draft-new", None, None).body["snapshot"].clone();
    let draft = post(&ctx, enqueue("draft-new", DRAFT_KEY, &draft_before));
    assert_eq!(draft.status, 200, "{}", draft.body);
    let snapshot = &draft.body["snapshot"];
    let generation = snapshot["queueGeneration"].as_str().unwrap();
    let sequence = snapshot["sequence"].as_u64().unwrap();
    let draft_owner = DraftOwner(AtomicUsize::new(0));
    assert_eq!(workspace::queue::materialize_draft(&ctx, &manifest, generation, sequence, &draft_owner).unwrap(), "conversation-new");
    let transferred = read(&ctx, "draft-new", Some(generation), Some(DRAFT_KEY));
    assert_eq!(transferred.body["snapshot"]["rows"], json!([]));
    assert_eq!(transferred.body["snapshot"]["draftTransfer"]["destinationConversationId"], "conversation-new");
    assert_eq!(transferred.body["enqueueReceipt"], json!({"sequence":sequence}));
    assert_eq!(read(&ctx, "draft-new", None, Some(DRAFT_KEY)).status, 400);
    assert_eq!(read(&ctx, "draft-new", Some("pqg_abcd"), Some(DRAFT_KEY)).body.get("enqueueReceipt"), Some(&Value::Null));
    owner.purged.lock().unwrap().insert("conversation-new".into());
    let purged = read(&ctx, "draft-new", Some(generation), Some(DRAFT_KEY));
    assert_eq!(purged.status, 404);
    assert!(purged.body.get("enqueueReceipt").is_none());
}

#[test]
fn queue_concurrent_cas_accepts_one_writer_and_wakes_only_runnable_rows(){
 let(_t,c,m)=fixture();let owner=Owners::default();let snap=workspace::queue::read(&c,&m,"default").unwrap();
 let intent=|id:&str|json!({"kind":"enqueue","conversationId":"default","expectedGeneration":snap["queueGeneration"],"expectedSequence":snap["sequence"],"idempotencyKey":id,"priority":"back","payload":{"id":id,"conversationId":"default","body":"hello","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"}});
 let a=intent("a");let b=intent("b");let results=std::thread::scope(|s|{let first=s.spawn(||workspace::queue::apply(&c,&m,"default",&a,&owner));let second=s.spawn(||workspace::queue::apply(&c,&m,"default",&b,&owner));vec![first.join().unwrap(),second.join().unwrap()]});
 assert_eq!(results.iter().filter(|v|v.is_ok()).count(),1);assert_eq!(results.iter().find_map(|v|v.as_ref().err()).unwrap().message,"stale_sequence");assert_eq!(owner.wakes.load(Ordering::SeqCst),1);
 let snapshot=workspace::queue::read(&c,&m,"default").unwrap();let pause=json!({"kind":"pause","conversationId":"default","expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"],"idempotencyKey":"pause"});let paused=workspace::queue::apply(&c,&m,"default",&pause,&owner).unwrap();let mut next=intent("c");next["expectedSequence"]=paused["snapshot"]["sequence"].clone();workspace::queue::apply(&c,&m,"default",&next,&owner).unwrap();assert_eq!(owner.wakes.load(Ordering::SeqCst),1);
}

#[test]
fn corrupted_operation_history_does_not_forge_an_undo_plan(){
 let(_t,c,m)=fixture();let path=c.metadata_root(&m).unwrap().join(".creator/operation-history.json");
 for raw in ["{",r#"{"version":1,"entries":[{"id":"x","operationRunId":"r","workspaceId":"wrong","operationKind":"WriteFile","path":"x","status":"applied","reason":"ok","inverseOperations":[{"kind":"RestoreFile","path":"x"}],"createdAt":"now"}]}"#]{std::fs::write(&path,raw).unwrap();assert_eq!(workspace::undo::plan(&c,&m,None).unwrap()["mode"],"none");}
}

#[test]
fn undo_refuses_changed_poststate_without_consuming_history(){
 let(_t,c,m)=fixture();let root=c.root(&m).unwrap();std::fs::create_dir_all(root.join("src")).unwrap();std::fs::write(root.join("src/a.ts"),"someone else's edit").unwrap();
 let history=json!({"version":1,"entries":[{"id":"op-1","operationRunId":"run-1","workspaceId":m["id"],"operationKind":"WriteFile","path":"src/a.ts","status":"applied","reason":"Written","inverseOperations":[{"kind":"RestoreFile","path":"src/a.ts","content":"before"}],"postOperationState":[{"path":"src/a.ts","contentSha256":"a".repeat(64)}],"createdAt":c.now}]});let path=c.metadata_root(&m).unwrap().join(".creator/operation-history.json");codevalanche_projects::fs::write_json(&path,&history).unwrap();
 let result=workspace::undo::handle(&c,&m,&json!({})).unwrap();assert_eq!(result.status,409);assert_eq!(std::fs::read_to_string(root.join("src/a.ts")).unwrap(),"someone else's edit");assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(path).unwrap()).unwrap(),history);
}

#[test]
fn serialized_undo_callback_failure_reports_the_committed_mutation_receipt(){
 let(_t,c,m)=fixture();let root=c.root(&m).unwrap();std::fs::create_dir_all(root.join("src")).unwrap();std::fs::write(root.join("src/a.ts"),"after").unwrap();
 let error=codevalanche_projects::files::apply_mutation_serialized(&c,&m,"file_operation","undo",vec![("src/a.ts".into(),Some("before".into()),None)],Some("run"),"undo",||Ok(()),|_|Err(codevalanche_projects::ProjectsError::new(500,"commit_failed","history publication failed"))).unwrap_err();
 assert_eq!(error.code,"commit_failed");assert_eq!(std::fs::read_to_string(root.join("src/a.ts")).unwrap(),"before");let durable=&error.details.unwrap()["durableMutation"];assert!(durable["mutationReceipt"].is_object());assert_eq!(durable["preimageReceipt"]["files"][0]["content"],"after");
}

struct DenyWrites;
impl codevalanche_projects::WorkspaceAuthorization for DenyWrites {fn authorize(&self,_:&ProjectsContext,_:&Value,action:&str)->ProjectsResult<()>{if action=="workspace.read"{Ok(())}else{Err(codevalanche_projects::ProjectsError::new(403,"denied","denied"))}}}
#[test]
fn workspace_route_rechecks_live_authority_and_missing_roots_before_effects(){
 let(_t,mut c,m)=fixture();let owner=Arc::new(Owners::default());let runtime=runtime(owner.clone());c.authorization=Some(Arc::new(DenyWrites));
 let intent=json!({"kind":"pause","conversationId":"default","expectedGeneration":"pqg_0","expectedSequence":0,"idempotencyKey":"pause"});let denied=runtime.dispatch(&c,request(&m,"POST","prompt-queue",intent));assert_eq!(denied.status,403);assert_eq!(owner.wakes.load(Ordering::SeqCst),0);
 let dir=c.root(&m).unwrap();std::fs::remove_dir_all(&dir).unwrap();let missing=runtime.dispatch(&c,request(&m,"GET","agent-tools/manifest",Value::Null));assert_ne!(missing.status,200);
}

#[test]
fn prompt_queue_http_accepts_every_incumbent_intent_union_before_cas(){
 let(_t,c,m)=fixture();let runtime=runtime(Arc::new(Owners::default()));let payload=json!({"id":"p","conversationId":"default","body":"hello","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"});
 let variants=vec![json!({"kind":"pause"}),json!({"kind":"resume"}),json!({"kind":"clear"}),json!({"kind":"enqueue","priority":"back","payload":payload}),json!({"kind":"edit","rowId":"row","expectedRowRevision":1,"payload":payload}),json!({"kind":"remove","rowId":"row"}),json!({"kind":"move","rowId":"row","targetIndex":0}),json!({"kind":"promote","rowId":"row"}),json!({"kind":"retry","rowId":"row"}),json!({"kind":"claim","rowId":"row","claimId":"claim","claimantId":"client"}),json!({"kind":"renew_claim","rowId":"row","claimId":"claim","claimantId":"client"}),json!({"kind":"start_claim","rowId":"row","claimId":"claim","claimantId":"client","serverRunId":"run","serverRunKind":"desktop_agent"}),json!({"kind":"rebind_claim","rowId":"row","claimId":"claim","claimantId":"client","serverRunId":"run","serverRunKind":"agent_loop","previousServerRunId":"old","pausedRunId":"paused","resumeAttemptId":"attempt"}),json!({"kind":"release_claim","rowId":"row","claimId":"claim","claimantId":"client"}),json!({"kind":"complete_claim","rowId":"row","claimId":"claim","claimantId":"client","serverRunId":"run"}),json!({"kind":"cancel_conversation","serverRunId":"run","serverRunKind":"desktop_agent"}),json!({"kind":"import_legacy","rows":[payload]})];
 for mut intent in variants {intent["conversationId"]=json!("default");intent["expectedGeneration"]=json!("pqg_wrong");intent["expectedSequence"]=json!(0);intent["idempotencyKey"]=json!("key");let response=runtime.dispatch(&c,request(&m,"POST","prompt-queue",intent.clone()));assert_eq!(response.status,409,"{intent}: {:?}",response.body);assert_eq!(response.body["reason"],"stale_generation");}
}

#[test]
fn queue_replay_ignores_json_order_expectations_and_legacy_skills(){
 let(_t,c,m)=fixture();let owner=Owners::default();let snap=workspace::queue::read(&c,&m,"default").unwrap();
 let first=json!({"kind":"enqueue","conversationId":"default","expectedGeneration":snap["queueGeneration"],"expectedSequence":snap["sequence"],"idempotencyKey":"one","priority":"back","payload":{"id":"p","body":"hello","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"}});
 let accepted=workspace::queue::apply(&c,&m,"default",&first,&owner).unwrap();
 let mut reordered=json!({"payload":{"mode":"write","modelId":"model","reasoningEffort":null,"attachments":[],"createdAt":c.now,"body":"hello","id":"p","skills":{"untrusted":"ignored"}},"priority":"back","idempotencyKey":"one","expectedSequence":1,"expectedGeneration":"pqg_0","conversationId":"default","kind":"enqueue"});
 let replay=workspace::queue::apply(&c,&m,"default",&reordered,&owner).unwrap();assert_eq!(replay,accepted);reordered["payload"]["body"]=json!("different");assert_eq!(workspace::queue::apply(&c,&m,"default",&reordered,&owner).unwrap_err().message,"idempotency_conflict");
}
#[test]
fn queue_invalid_result_never_replaces_valid_durable_document(){
 let(_t,c,m)=fixture();let owner=Owners::default();let runtime=runtime(Arc::new(Owners::default()));let mut doc=workspace::queue::empty(&m["id"],"default",&c.now);let p=json!({"id":"p","body":"hello","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"});
 let rows:Vec<Value>=(0..21).map(|i|json!({"rowId":format!("pqr_{i}"),"revision":1,"snapshotSha256":"a".repeat(64),"actor":c.owner_id,"createdAt":c.now,"updatedAt":c.now,"idempotencyKey":format!("key{i}"),"payload":p,"delivery":if i<2{json!({"state":"steering","steerId":format!("s{i}"),"deliveryId":format!("d{i}"),"runId":"run","reservedAt":c.now,"outcome":"reserved"})}else{json!({"state":"pending"})}})).collect();doc["rows"]=json!(rows);
 let path=c.metadata_root(&m).unwrap().join(".creator/prompt-queues").join(format!("{}.json",workspace::queue::path_segment("default").unwrap()));codevalanche_projects::fs::write_json(&path,&doc).unwrap();let before=std::fs::read(&path).unwrap();
 let intent=json!({"kind":"enqueue","conversationId":"default","expectedGeneration":"pqg_0","expectedSequence":0,"idempotencyKey":"extra","priority":"back","payload":p});assert_ne!(runtime.dispatch(&c,request(&m,"POST","prompt-queue",intent)).status,200);assert_eq!(std::fs::read(&path).unwrap(),before);assert_eq!(workspace::queue::read(&c,&m,"default").unwrap()["rows"].as_array().unwrap().len(),19);
 let remove=json!({"kind":"remove","conversationId":"default","expectedGeneration":"pqg_0","expectedSequence":0,"idempotencyKey":"remove","rowId":"pqr_2"});assert_eq!(runtime.dispatch(&c,request(&m,"POST","prompt-queue",remove)).status,200);
 doc["sequence"]=json!(9007199254740991u64);doc["rows"]=json!([]);codevalanche_projects::fs::write_json(&path,&doc).unwrap();let before=std::fs::read(&path).unwrap();let pause=json!({"kind":"pause","conversationId":"default","expectedGeneration":"pqg_0","expectedSequence":9007199254740991u64,"idempotencyKey":"pause"});assert!(workspace::queue::apply(&c,&m,"default",&pause,&owner).is_err());assert_eq!(std::fs::read(&path).unwrap(),before);
}

#[test]
fn node_post_receipts_replay_across_native_with_reordered_json(){
 let(_t,c,m)=fixture();let runtime=runtime(Arc::new(Owners::default()));let fixture:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/workspace-queue-post-node.json")).unwrap();let path=c.metadata_root(&m).unwrap().join(".creator/prompt-queues").join(format!("{}.json",workspace::queue::path_segment("default").unwrap()));
 for (doc_key,request_key) in [("afterEnqueue","enqueue"),("afterClaim","claim")]{let mut doc=fixture[doc_key].clone();doc["workspaceId"]=m["id"].clone();codevalanche_projects::fs::write_json(&path,&doc).unwrap();let mut reversed=serde_json::Map::new();for (k,v) in fixture[request_key].as_object().unwrap().iter().rev(){reversed.insert(k.clone(),v.clone());}reversed.insert("expectedSequence".into(),json!(doc["sequence"]));if request_key=="enqueue"{reversed.get_mut("payload").unwrap()["skills"]=json!({"ignored":true});}let result=runtime.dispatch(&c,request(&m,"POST","prompt-queue",Value::Object(reversed)));assert_eq!(result.status,200,"{doc_key}: {:?}",result.body);assert_eq!(result.body["snapshot"]["sequence"],doc["sequence"]);assert_eq!(result.body["snapshot"]["rows"].as_array().unwrap().len()+result.body["snapshot"]["claims"].as_array().unwrap().len(),1);}
}

#[test]
fn turn_get_reports_dead_owner_and_only_restore_post_restores_files(){
 let(_t,c,m)=fixture();let root=c.root(&m).unwrap();std::fs::write(root.join("file.txt"),"before").unwrap();let store=codevalanche_fs_journal::turn::TurnStore::open(&root,&c.profile_dir).unwrap();store.begin_with_owner("dead-turn",1,u32::MAX-1).unwrap();std::fs::write(root.join("file.txt"),"after").unwrap();
 let runtime=runtime(Arc::new(Owners::default()));let mut req=request(&m,"GET","agent-turns",Value::Null);req.query.insert("runId".into(),"dead-turn".into());let response=runtime.dispatch(&c,req);assert_eq!(response.status,200);assert_eq!(response.body["turn"]["status"],"active");assert_eq!(response.body["needsRestore"],true);assert_eq!(std::fs::read_to_string(root.join("file.txt")).unwrap(),"after");
 let restored=runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"runId":"dead-turn","action":"restore"})));assert_eq!(restored.status,200,"{:?}",restored.body);assert_eq!(restored.body["turn"]["status"],"undone");assert_eq!(std::fs::read_to_string(root.join("file.txt")).unwrap(),"before");
}

#[test]
fn turn_get_reports_an_undo_cut_off_by_a_crash_and_the_action_ends_it() {
    use codevalanche_fs_journal::turn::{TurnObserver, TurnStore};
    // A file edited after the crash; Undo pressed again instead of Restore.
    for (edited, pressed) in [(false, false), (true, false), (false, true)] {
        let (_t, c, m) = fixture();
        let root = c.root(&m).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(root.join(name), "vechi").unwrap();
        }
        let mut store = TurnStore::open(&root, &c.profile_dir).unwrap();
        store.begin("taiat", 1).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(root.join(name), "nou").unwrap();
        }
        store.finish("taiat", 2).unwrap();
        store.set_observer(Some(TurnObserver::new(|point| assert!(point != "restore:remove:b", "crash"))));
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store.undo("taiat", 3).is_ok())).is_err());
        drop(store);
        if edited {
            std::fs::write(root.join("a"), "scris de om").unwrap();
        }
        let runtime = runtime(Arc::new(Owners::default()));
        let read = || {
            let mut get = request(&m, "GET", "agent-turns", json!({}));
            get.query.insert("runId".into(), "taiat".into());
            runtime.dispatch(&c, get).body
        };
        assert_eq!(read()["needsRestore"], json!(true), "the card offers to go on");
        let action = if pressed { "undo" } else { "restore" };
        let response = runtime.dispatch(&c, request(&m, "POST", "agent-turns", json!({"runId":"taiat","action":action})));
        assert_eq!(response.status, 200, "{:?}", response.body);
        assert_eq!(response.body["turn"]["status"], "undone");
        assert_eq!(read()["needsRestore"], json!(false));
        let text = |name: &str| std::fs::read_to_string(root.join(name)).unwrap();
        assert_eq!(text("a"), if edited { "scris de om" } else { "vechi" });
        assert_eq!((text("b"), text("c")), ("vechi".into(), "vechi".into()));
        TurnStore::open(&root, &c.profile_dir).unwrap().begin("urmatoarea", 4).unwrap();
    }
}
#[test]
fn turn_restore_replays_interrupted_undo_keeps_a_live_turn_and_restores_a_dead_owners_turn(){
 use codevalanche_fs_journal::turn::{TurnStore,TurnObserver};
 let(_t,c,m)=fixture();let root=c.root(&m).unwrap();std::fs::write(root.join("file"),"before").unwrap();let mut store=TurnStore::open(&root,&c.profile_dir).unwrap();store.begin("completed",1).unwrap();std::fs::write(root.join("file"),"after").unwrap();store.finish("completed",2).unwrap();store.set_observer(Some(TurnObserver::new(|point|if point=="restore:intent-durable"{panic!("injected process loss")})));let interrupted=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||store.undo("completed",3)));assert!(interrupted.is_err());drop(store);
 let runtime=runtime(Arc::new(Owners::default()));let mut req=request(&m,"GET","agent-turns",Value::Null);req.query.insert("runId".into(),"completed".into());let response=runtime.dispatch(&c,req);assert_eq!(response.status,200);assert_eq!(response.body["turn"]["status"],"complete");assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(),"after");
 let response=runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"runId":"completed","action":"restore"})));assert_eq!(response.status,200);assert_eq!(response.body["turn"]["status"],"undone");assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(),"before");
 let store=TurnStore::open(&root,&c.profile_dir).unwrap();store.begin("live",4).unwrap();std::fs::write(root.join("file"),"live edit").unwrap();let mut req=request(&m,"GET","agent-turns",Value::Null);req.query.insert("runId".into(),"live".into());let live=runtime.dispatch(&c,req).body;assert_eq!(live["turn"]["status"],"active");assert_eq!(live["needsRestore"],false);assert_eq!(runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"runId":"live","action":"restore"}))).status,409);assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(),"live edit");
 // A turn whose owner process is gone: the read reports it and changes
 // nothing; the person's restore puts the before-files back.
 store.finish("live",5).unwrap();store.begin_with_owner("orphan",6,u32::MAX-1).unwrap();std::fs::write(root.join("file"),"orphan edit").unwrap();let mut req=request(&m,"GET","agent-turns",Value::Null);req.query.insert("runId".into(),"orphan".into());let orphan=runtime.dispatch(&c,req).body;assert_eq!(orphan["turn"]["status"],"active");assert_eq!(orphan["needsRestore"],true);assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(),"orphan edit");
 let response=runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"runId":"orphan","action":"restore"})));assert_eq!(response.status,200);assert_eq!(response.body["turn"]["status"],"undone");assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(),"live edit");
    // A crash frees the owner's number: a running program that took it is not the owner.
    store.begin("stranger",7).unwrap();std::fs::write(root.join("file"),"stranger edit").unwrap();
    let manifest=std::fs::read_dir(c.profile_dir.join("agent-turns")).unwrap().map(|state|state.unwrap().path().join("turns/stranger.json")).find(|path|path.exists()).unwrap();
    let mut saved:Value=serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();saved["ownerStart"]=json!("0".repeat(64));std::fs::write(&manifest,saved.to_string()).unwrap();
    let mut req=request(&m,"GET","agent-turns",Value::Null);req.query.insert("runId".into(),"stranger".into());assert_eq!(runtime.dispatch(&c,req).body["needsRestore"],true);
    let response=runtime.dispatch(&c,request(&m,"POST","agent-turns",json!({"runId":"stranger","action":"restore"})));assert_eq!(response.status,200);assert_eq!(std::fs::read_to_string(root.join("file")).unwrap(),"live edit");
}

/// The route's answers as the oracle records them: the reducer's refusals by
/// `reason`, the schema door's 400 by status and message (its zod `issues` list
/// is not reproduced), acceptances by their counts.
fn brief(response:&codevalanche_projects::http::NativeResponse)->Value{
    let body=&response.body;
    if body["ok"]==true&&body["snapshot"].is_object(){return json!({"ok":true,"rows":body["snapshot"]["rows"].as_array().unwrap().len(),"claims":body["snapshot"]["claims"].as_array().unwrap().len(),"sequence":body["snapshot"]["sequence"]});}
    if body["ok"]==true{return body.clone();}
    if body["reason"].is_string(){return json!({"ok":false,"reason":body["reason"]});}
    json!({"ok":false,"error":body["error"]})
}

#[test]
fn node_deleted_conversation_refuses_claims_and_purged_is_a_404_door(){
    let oracle:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/workspace-queue-refusals-node.json")).unwrap();
    let(_t,c,m)=fixture();let owners=Arc::new(Owners::default());let runtime=runtime(owners.clone());
    let cases=oracle["conversationCases"].as_array().unwrap();assert_eq!(cases.len(),5);
    for case in cases{
        let conversation=case["conversationId"].as_str().unwrap();let mut snapshot=json!({"rows":[],"claims":[]});
        for step in case["steps"].as_array().unwrap(){
            if let Some(effect)=step["effect"].as_str(){match effect{"delete"=>{owners.gone.lock().unwrap().insert(conversation.into());},"purge"=>{owners.purged.lock().unwrap().insert(conversation.into());},other=>panic!("{other}")}continue;}
            let name=format!("{} {}",case["name"],step["intent"]["kind"]);
            let response=if step["get"].is_string(){let mut req=request(&m,"GET","prompt-queue",Value::Null);req.query.insert("conversationId".into(),conversation.into());runtime.dispatch(&c,req)}else{
                let mut intent=step["intent"].clone();intent["conversationId"]=json!(conversation);
                if intent["rowId"].is_string(){intent["rowId"]=snapshot["rows"][0]["rowId"].clone();if intent["rowId"].is_null(){intent["rowId"]=snapshot["claims"][0]["rowId"].clone();}}
                runtime.dispatch(&c,request(&m,"POST","prompt-queue",intent))};
            assert_eq!(response.status,step["status"].as_u64().unwrap() as u16,"{name}: {:?}",response.body);
            let seen=brief(&response);let expected=&step["body"];
            if expected["ok"]==true{assert_eq!((seen["rows"].clone(),seen["claims"].clone()),(expected["rows"].clone(),expected["claims"].clone()),"{name}");snapshot=response.body["snapshot"].clone();}
            else if let Some(reason)=expected["reason"].as_str(){assert_eq!(seen["reason"],reason,"{name}");}
            else{assert_eq!(seen["error"],expected["error"],"{name}");}
        }
    }
}

// 8 Nov 2026: a paused queue says WHY it is paused (stopped / could_not_start /
// previous_failed), so the person is never shown one bare "paused" for three causes.
fn pause_reason_payload(c:&ProjectsContext,id:&str)->Value{json!({"id":id,"conversationId":"default","body":"hello","createdAt":c.now,"attachments":[],"modelId":"opaque/model","reasoningEffort":null,"mode":"write"})}
fn pause_reason_step(c:&ProjectsContext,m:&Value,owner:&Owners,at:&Value,intent:Value)->Value{
    let mut intent=intent;intent["conversationId"]=json!("default");intent["expectedGeneration"]=at["queueGeneration"].clone();intent["expectedSequence"]=at["sequence"].clone();
    workspace::queue::apply(c,m,"default",&intent,owner).unwrap()["snapshot"].clone()
}
/// Two queued messages; the first is claimed and started as `run-1`. Returns the snapshot.
fn pause_reason_started(c:&ProjectsContext,m:&Value,owner:&Owners)->Value{
    let s=workspace::queue::read(c,m,"default").unwrap();
    let s=pause_reason_step(c,m,owner,&s,json!({"kind":"enqueue","idempotencyKey":"pr-e1","priority":"back","payload":pause_reason_payload(c,"draft-1")}));
    let s=pause_reason_step(c,m,owner,&s,json!({"kind":"enqueue","idempotencyKey":"pr-e2","priority":"back","payload":pause_reason_payload(c,"draft-2")}));
    let row=s["rows"][0]["rowId"].clone();
    let s=pause_reason_step(c,m,owner,&s,json!({"kind":"claim","idempotencyKey":"pr-c1","rowId":row,"claimId":"claim-a","claimantId":"client-a"}));
    owner.start_valid.store(true,Ordering::SeqCst);
    pause_reason_step(c,m,owner,&s,json!({"kind":"start_claim","idempotencyKey":"pr-s1","rowId":row,"claimId":"claim-a","claimantId":"client-a","serverRunId":"run-1","serverRunKind":"desktop_agent"}))
}
fn pause_reason_release(c:&ProjectsContext,m:&Value,owner:&Owners,s:&Value)->Value{
    let row=s["claims"][0]["rowId"].clone();
    pause_reason_step(c,m,owner,s,json!({"kind":"release_claim","idempotencyKey":"pr-r1","rowId":row,"claimId":"claim-a","claimantId":"client-a","serverRunId":"run-1"}))
}

#[test]
fn a_failed_run_pauses_the_queue_as_previous_failed_and_retry_clears_the_reason(){
    let(_t,c,m)=fixture();let owner=Owners::default();
    let started=pause_reason_started(&c,&m,&owner);assert!(started.get("dispatchPauseReason").is_none(),"{started}");
    for status in [QueueRunStatus::Failed,QueueRunStatus::Interrupted]{
        let(_t,c,m)=fixture();let owner=Owners::default();let started=pause_reason_started(&c,&m,&owner);
        *owner.status.lock().unwrap()=Some(status);
        let paused=pause_reason_release(&c,&m,&owner,&started);
        assert_eq!(paused["dispatchPaused"],true);assert_eq!(paused["dispatchPauseReason"],"previous_failed","{paused}");
        assert_eq!(workspace::queue::read(&c,&m,"default").unwrap()["dispatchPauseReason"],"previous_failed");
        let row=paused["rows"][0]["rowId"].clone();
        let retried=pause_reason_step(&c,&m,&owner,&paused,json!({"kind":"retry","idempotencyKey":"pr-retry","rowId":row}));
        assert_eq!(retried["dispatchPaused"],false);assert!(retried.get("dispatchPauseReason").is_none(),"{retried}");
    }
}

#[test]
fn a_legacy_failed_queue_without_the_original_row_can_send_its_head() {
    let (_temp, ctx, manifest) = fixture();
    let owner = Owners::default();
    let started = pause_reason_started(&ctx, &manifest, &owner);
    let file = ctx.metadata_root(&manifest).unwrap().join(".creator/prompt-queues")
        .join(format!("{}.json", workspace::queue::path_segment("default").unwrap()));
    let mut legacy: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    legacy["rows"].as_array_mut().unwrap().retain(|row| row["delivery"]["state"] == "pending");
    legacy["dispatchPaused"] = json!(true);
    legacy["dispatchPauseReason"] = json!("previous_failed");
    codevalanche_projects::fs::write_json(&file, &legacy).unwrap();

    let reopened = workspace::queue::read(&ctx, &manifest, "default").unwrap();
    assert!(reopened.get("previousFailure").is_none());
    let head = &started["rows"][0]["rowId"];
    let ready = pause_reason_step(&ctx, &manifest, &owner, &reopened, json!({"kind":"promote","idempotencyKey":"send-legacy","rowId":head}));
    assert_eq!(ready["dispatchPaused"], false);
    assert_eq!(&ready["rows"][0]["rowId"], head);
}

// Owner incident 12 Nov 2026 ("Fonctionnaient"): a hands-free turn failed and
// the five phrases said while it worked were held behind "an earlier message
// failed" -- nobody in a voice conversation presses Retry, so the agent never
// heard them. Spoken rows run next; typed rows and a Stop still pause.
fn spoken_started(c:&ProjectsContext,m:&Value,owner:&Owners,second:&str)->Value{
    let s=workspace::queue::read(c,m,"default").unwrap();
    let mut first=pause_reason_payload(c,"draft-1");first["body"]=json!(workspace::queue_coalesce::build_voice("Ce teste avem?"));
    let mut next=pause_reason_payload(c,"draft-2");next["body"]=json!(second);
    let s=pause_reason_step(c,m,owner,&s,json!({"kind":"enqueue","idempotencyKey":"sp-e1","priority":"back","payload":first}));
    let s=pause_reason_step(c,m,owner,&s,json!({"kind":"enqueue","idempotencyKey":"sp-e2","priority":"back","payload":next}));
    let row=s["rows"][0]["rowId"].clone();
    let s=pause_reason_step(c,m,owner,&s,json!({"kind":"claim","idempotencyKey":"sp-c1","rowId":row,"claimId":"claim-a","claimantId":"client-a"}));
    owner.start_valid.store(true,Ordering::SeqCst);
    pause_reason_step(c,m,owner,&s,json!({"kind":"start_claim","idempotencyKey":"sp-s1","rowId":row,"claimId":"claim-a","claimantId":"client-a","serverRunId":"run-1","serverRunKind":"desktop_agent"}))
}

#[test]
fn phrases_said_while_a_hands_free_turn_failed_are_not_held_and_run_next(){
    let spoken=workspace::queue_coalesce::build_voice("Trebuie să o eliminăm.");
    for status in [QueueRunStatus::Failed,QueueRunStatus::Interrupted]{
        let(_t,c,m)=fixture();let owner=Owners::default();let started=spoken_started(&c,&m,&owner,&spoken);
        *owner.status.lock().unwrap()=Some(status);
        let after=pause_reason_release(&c,&m,&owner,&started);
        assert_eq!(after["dispatchPaused"],false,"{after}");assert!(after.get("dispatchPauseReason").is_none(),"{after}");
        assert_eq!(after["rows"].as_array().unwrap().len(),1,"{after}");assert_eq!(after["rows"][0]["payload"]["body"],json!(spoken));
        let row=after["rows"][0]["rowId"].clone();
        let claimed=pause_reason_step(&c,&m,&owner,&after,json!({"kind":"claim","idempotencyKey":"sp-c2","rowId":row,"claimId":"claim-b","claimantId":"client-a"}));
        assert_eq!(claimed["claims"].as_array().unwrap().len(),1,"the spoken phrase is taken next: {claimed}");
    }
    // A typed message waiting behind keeps the pause: it is read on screen, with Retry.
    let(_t,c,m)=fixture();let owner=Owners::default();let started=spoken_started(&c,&m,&owner,"typed by hand");
    *owner.status.lock().unwrap()=Some(QueueRunStatus::Failed);
    let after=pause_reason_release(&c,&m,&owner,&started);
    assert_eq!(after["dispatchPaused"],true);assert_eq!(after["dispatchPauseReason"],"previous_failed","{after}");
    // A Stop is the person's own word: spoken rows wait for them.
    for status in [QueueRunStatus::Cancelled,QueueRunStatus::CancelRequested]{
        let(_t,c,m)=fixture();let owner=Owners::default();let started=spoken_started(&c,&m,&owner,&spoken);
        *owner.status.lock().unwrap()=Some(status);
        let after=pause_reason_release(&c,&m,&owner,&started);
        assert_eq!(after["dispatchPaused"],true);assert_eq!(after["dispatchPauseReason"],"stopped","{after}");
    }
}

/// 1.1.70 review #13/#14: Stop over messages held after a failed run makes
/// them the person's own Stop, and the held messages' resume (sent when a
/// late Steer answer came back) never lifts that Stop.
#[test]
fn n10_r6_a_resume_for_held_messages_never_lifts_a_later_stop(){
    let(_t,c,m)=fixture();let owner=Owners::default();let started=pause_reason_started(&c,&m,&owner);
    *owner.status.lock().unwrap()=Some(QueueRunStatus::Failed);
    let held=pause_reason_release(&c,&m,&owner,&started);
    assert_eq!(held["dispatchPauseReason"],"previous_failed","{held}");
    let stopped=pause_reason_step(&c,&m,&owner,&held,json!({"kind":"pause","idempotencyKey":"r6-stop"}));
    assert_eq!(stopped["dispatchPauseReason"],"stopped","{stopped}");
    let delayed_send = pause_reason_step(&c,&m,&owner,&stopped,json!({"kind":"promote","idempotencyKey":"r6-delayed-send","rowId":stopped["rows"][0]["rowId"]}));
    assert_eq!(delayed_send["dispatchPauseReason"],"stopped");
    assert!(delayed_send.get("previousFailure").is_none());
    let mut late=json!({"kind":"resume","onlyIfPausedFor":"previous_failed","idempotencyKey":"r6-late","conversationId":"default"});
    late["expectedGeneration"]=delayed_send["queueGeneration"].clone();late["expectedSequence"]=delayed_send["sequence"].clone();
    let refused=workspace::queue::apply(&c,&m,"default",&late,&owner).unwrap_err();
    assert_eq!(refused.message,"pause_reason_changed");
    let now=workspace::queue::read(&c,&m,"default").unwrap();
    assert_eq!(now["dispatchPaused"],true);assert_eq!(now["dispatchPauseReason"],"stopped","{now}");
    // Without a Stop, the same resume releases them.
    let(_t,c,m)=fixture();let owner=Owners::default();let started=pause_reason_started(&c,&m,&owner);
    *owner.status.lock().unwrap()=Some(QueueRunStatus::Failed);
    let held=pause_reason_release(&c,&m,&owner,&started);
    let released=pause_reason_step(&c,&m,&owner,&held,json!({"kind":"resume","onlyIfPausedFor":"previous_failed","idempotencyKey":"r6-ok"}));
    assert_eq!(released["dispatchPaused"],false,"{released}");
}

/// The screen may still see the turn that just failed as working. Its resume of
/// what waits behind the failure counts only once the person started a new turn.
#[test]
fn the_screens_resume_of_held_messages_waits_for_a_new_turn_of_the_persons(){
    let(_t,c,m)=fixture();let owner=Arc::new(Owners::default());let started=pause_reason_started(&c,&m,&owner);
    *owner.status.lock().unwrap()=Some(QueueRunStatus::Failed);
    let held=pause_reason_release(&c,&m,&owner,&started);
    assert_eq!(held["dispatchPauseReason"],"previous_failed","{held}");
    let runtime=runtime(owner.clone());
    let resume=|key:&str|json!({"kind":"resume","onlyIfPausedFor":"previous_failed","idempotencyKey":key,"conversationId":"default",
        "expectedGeneration":held["queueGeneration"],"expectedSequence":held["sequence"]});
    let refused=runtime.dispatch(&c,request(&m,"POST","prompt-queue",resume("screen-early")));
    assert_eq!((refused.status,&refused.body["reason"]),(422,&json!("pause_reason_changed")),"{:?}",refused.body);
    assert_eq!(workspace::queue::read(&c,&m,"default").unwrap()["dispatchPaused"],true);
    workspace::queue_tick::release_held_after(m["id"].as_str().unwrap(),"default","run_new");
    let released=runtime.dispatch(&c,request(&m,"POST","prompt-queue",resume("screen-new-turn")));
    assert_eq!(released.status,200,"{:?}",released.body);
    assert_eq!(released.body["snapshot"]["dispatchPaused"],false);
}

/// SOL-24n 0009 (drum-sol-b on 1.1.74.10): two grey "Paused" rows left by an
/// older build held a fresh message for 45 s and more. A new message never waits
/// behind a paused queue: the rows that waited are held (shown not sent, never
/// sent on their own), the new one goes, and Retry lifts a held row.
#[test]
fn sol_24n_a_new_message_does_not_wait_behind_rows_paused_earlier(){
    for legacy in [false,true]{
        let(_t,c,m)=fixture();let owner=Owners::default();
        let s=workspace::queue::read(&c,&m,"default").unwrap();
        let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"enqueue","idempotencyKey":"old-1","priority":"back","payload":pause_reason_payload(&c,"draft-old")}));
        // A start that could not run paused the queue (an older build's grey "Paused" rows).
        let pause_key=if legacy{"owner-pause-old"}else{"background-refusal:old"};
        let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"pause","idempotencyKey":pause_key}));
        let s=if legacy{
            // An older build wrote a bare pause, with no reason.
            let file=c.metadata_root(&m).unwrap().join(".creator/prompt-queues").join(format!("{}.json",workspace::queue::path_segment("default").unwrap()));
            let mut doc:Value=serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
            doc.as_object_mut().unwrap().shift_remove("dispatchPauseReason");
            codevalanche_projects::fs::write_json(&file,&doc).unwrap();
            workspace::queue::read(&c,&m,"default").unwrap()
        }else{s};
        assert_eq!(s["dispatchPaused"],true,"{s}");
        let old=s["rows"][0]["rowId"].clone();
        let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"enqueue","idempotencyKey":"new-1","priority":"back","payload":pause_reason_payload(&c,"draft-new-1")}));
        assert_eq!(s["dispatchPaused"],false,"the new message is not held: {s}");
        assert_eq!(s["rows"][0]["rowId"],old);assert_eq!(s["rows"][0]["held"],true,"the old row stays, not sent: {s}");
        assert!(s["rows"][1].get("held").is_none(),"{s}");
        let fresh=s["rows"][1]["rowId"].clone();
        // The old words are never sent on their own: only the new row can be claimed.
        let refused=workspace::queue::apply(&c,&m,"default",&json!({"kind":"claim","conversationId":"default","expectedGeneration":s["queueGeneration"],"expectedSequence":s["sequence"],"idempotencyKey":"claim-old","rowId":old,"claimId":"claim-old","claimantId":"client-a"}),&owner);
        assert!(refused.is_err()||refused.as_ref().unwrap()["ok"]==false,"{refused:?}");
        let s=workspace::queue::read(&c,&m,"default").unwrap();
        let claimed=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"claim","idempotencyKey":"claim-new","rowId":fresh,"claimId":"claim-new","claimantId":"client-a"}));
        assert_eq!(claimed["claims"][0]["rowId"],fresh,"{claimed}");
        // Retry is the person asking for the held row: it is lifted and goes next.
        let retried=pause_reason_step(&c,&m,&owner,&claimed,json!({"kind":"retry","idempotencyKey":"retry-old","rowId":old}));
        assert!(retried["rows"][0].get("held").is_none(),"{retried}");assert_eq!(retried["dispatchPaused"],false);
    }
}

#[test]
fn sol_24n_a_queue_paused_with_stop_still_holds_a_new_message(){
    let(_t,c,m)=fixture();let owner=Owners::default();
    let s=workspace::queue::read(&c,&m,"default").unwrap();
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"enqueue","idempotencyKey":"old-1","priority":"back","payload":pause_reason_payload(&c,"draft-old")}));
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"pause","idempotencyKey":"owner-stop"}));
    assert_eq!(s["dispatchPauseReason"],workspace::queue::PAUSE_STOPPED,"{s}");
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"enqueue","idempotencyKey":"new-1","priority":"back","payload":pause_reason_payload(&c,"draft-new-1")}));
    assert_eq!(s["dispatchPaused"],true,"{s}");
    assert!(s["rows"].as_array().unwrap().iter().all(|r|r.get("held").is_none()),"{s}");
}

#[test]
fn a_cancelled_run_pauses_the_queue_as_stopped(){
    for status in [QueueRunStatus::Cancelled,QueueRunStatus::CancelRequested]{
        let(_t,c,m)=fixture();let owner=Owners::default();let started=pause_reason_started(&c,&m,&owner);
        *owner.status.lock().unwrap()=Some(status);
        let paused=pause_reason_release(&c,&m,&owner,&started);
        assert_eq!(paused["dispatchPaused"],true);assert_eq!(paused["dispatchPauseReason"],"stopped","{paused}");
    }
}

#[test]
fn the_owners_pause_is_stopped_the_dispatchers_pause_is_could_not_start_and_resume_clears_it(){
    let(_t,c,m)=fixture();let owner=Owners::default();
    let s=workspace::queue::read(&c,&m,"default").unwrap();
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"enqueue","idempotencyKey":"pr-e1","priority":"back","payload":pause_reason_payload(&c,"draft-1")}));
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"pause","idempotencyKey":"owner-pause-1"}));
    assert_eq!(s["dispatchPaused"],true);assert_eq!(s["dispatchPauseReason"],"stopped","{s}");
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"resume","idempotencyKey":"owner-resume-1"}));
    assert_eq!(s["dispatchPaused"],false);assert!(s.get("dispatchPauseReason").is_none(),"{s}");
    let key=format!("{}row:sha",workspace::queue::BACKGROUND_REFUSAL_KEY_PREFIX);
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"pause","idempotencyKey":key}));
    assert_eq!(s["dispatchPaused"],true);assert_eq!(s["dispatchPauseReason"],"could_not_start","{s}");
    // A paused queue left with nothing to hold unpauses itself, and forgets why.
    let row=s["rows"][0]["rowId"].clone();
    let s=pause_reason_step(&c,&m,&owner,&s,json!({"kind":"remove","idempotencyKey":"pr-rm","rowId":row}));
    assert_eq!(s["dispatchPaused"],false);assert!(s.get("dispatchPauseReason").is_none(),"{s}");
}

#[test]
fn a_harness_turn_read_that_races_a_kept_answer_reports_the_new_state(){
    // S37-04: the first read sees no kept CLI, then the turn's answer keeps it. The GET reports it kept, with nothing dropped.
    let(_t,c,m)=fixture();let owner=Arc::new(Owners::default());owner.kept_after_first_read.store(true,Ordering::SeqCst);let runtime=runtime(owner.clone());
    let response=runtime.dispatch(&c,request(&m,"GET","harness-turn",Value::Null));
    assert_eq!(response.body,json!({"ok":true,"kept":true,"runId":"kept-run","running":false,"dropped":null}));
    assert_eq!(owner.harness_reads.load(Ordering::SeqCst),2);
}

/// The bodies `useCodevalancheEmbeddedBrowserAgent.ts` posts for "Take over" and "Give back".
#[test]
fn taking_over_and_giving_back_a_browser_tab_reach_its_owner(){
    let (_t,c,m)=fixture();let owner=Arc::new(Owners::default());let runtime=runtime(owner.clone());
    let post=|body:Value|runtime.dispatch(&c,request(&m,"POST","browser-agent",body));
    for (action,held) in [("hold",true),("release",false)]{
        let response=post(json!({"action":action,"tabId":"tab-1","clientId":"registered"}));
        assert_eq!((response.status,&response.body),(200,&json!({"ok":true})),"{action}");
        assert_eq!(owner.browser.lock().unwrap().pop(),Some(json!({"tab":"tab-1","held":held})));
    }
    assert_eq!(post(json!({"action":"hold","tabId":"tab-1","clientId":"replaced"})).status,409);
    assert_eq!(post(json!({"action":"hold","clientId":"registered"})).status,400);
}

/// n10 H3.3 (H3, test 06): a browser agent's command read is held on
/// purpose (up to 25 s, until a command comes). The route marks its answer
/// at the source, so the slow-answer trace skips it; an answer at once is
/// not marked.
#[test]
fn n10_h3_06_long_poll_not_logged_as_slow(){
    let(_t,c,m)=fixture();let owner=Arc::new(Owners::default());let runtime=runtime(owner.clone());
    let read=|client:&str,wait:&str|{let mut r=request(&m,"GET","browser-agent",Value::Null);r.query.insert("clientId".into(),client.into());r.query.insert("waitMs".into(),wait.into());r};
    let began=std::time::Instant::now();
    let held=runtime.dispatch(&c,read("held","25000"));
    assert!(began.elapsed()>=std::time::Duration::from_secs(25),"{:?}",began.elapsed());
    assert_eq!(held.status,200,"{:?}",held.body);
    assert!(held.held_on_purpose(),"a 25 s browser read is held on purpose");
    let at_once=runtime.dispatch(&c,read("registered","0"));
    assert_eq!(at_once.status,200);
    assert!(!at_once.held_on_purpose(),"an answer that did not wait is not held");
    // Every other route answers unmarked.
    let other=runtime.dispatch(&c,request(&m,"POST","browser-agent",json!({"clientId":"client","action":"begin","commandId":"../bad"})));
    assert!(!other.held_on_purpose());
}

/// 1.1.70 Astra #1: one damaged entry (or a damaged file) never wipes the
/// Undo history on the next write; the original is kept aside.
#[test]
fn n10_r9_01_a_damaged_history_entry_never_wipes_the_undo_history(){
 let(_t,c,m)=fixture();let meta=c.metadata_root(&m).unwrap();let path=meta.join(".creator/operation-history.json");
 let good=json!({"id":"old:a","operationRunId":"old","workspaceId":m["id"],"operationKind":"EditText","path":"a","status":"applied","reason":"Written","inverseOperations":[{"kind":"RestoreFile","path":"a","content":"x"}],"postOperationState":[{"path":"a","contentSha256":"b".repeat(64)}],"createdAt":c.now});
 let mut bad=good.clone();bad["id"]=json!("old:b");bad["extra"]=json!(1);
 let state=json!({"toolCalls":[{"toolCallId":"t1","capabilityId":"external_agent.run","status":"resolved","output":{"undoPreimage":{"files":[{"path":"n.txt","previousContent":"before","contentSha256":"c".repeat(64)}],"unrecoverablePaths":[]}}}]});
 let asides=||std::fs::read_dir(meta.join(".creator")).unwrap().filter_map(|e|e.ok()).filter(|e|e.file_name().to_string_lossy().starts_with("operation-history.corrupt-")).map(|e|std::fs::read_to_string(e.path()).unwrap()).collect::<Vec<_>>();
 let original=serde_json::to_string(&json!({"version":1,"entries":[good,bad]})).unwrap();std::fs::write(&path,&original).unwrap();
 workspace::undo_record::record_native_turn(&c,m["id"].as_str().unwrap(),&state,&c.now).unwrap();
 let doc:Value=serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
 let ids:Vec<&str>=doc["entries"].as_array().unwrap().iter().map(|e|e["id"].as_str().unwrap()).collect();assert_eq!(ids,["old:a","t1:n.txt"],"the valid entry survives the write");
 assert_eq!(asides(),[original],"the damaged file is kept aside");
 // A file that does not parse at all is copied aside before the write.
 let(_t2,c,m)=fixture();let meta=c.metadata_root(&m).unwrap();std::fs::write(meta.join(".creator/operation-history.json"),"{\"version\":1,\"entr").unwrap();
 workspace::undo_record::record_native_turn(&c,m["id"].as_str().unwrap(),&state,&c.now).unwrap();
 let found:Vec<String>=std::fs::read_dir(meta.join(".creator")).unwrap().filter_map(|e|e.ok()).filter(|e|e.file_name().to_string_lossy().starts_with("operation-history.corrupt-")).map(|e|std::fs::read_to_string(e.path()).unwrap()).collect();
 assert_eq!(found,["{\"version\":1,\"entr"]);
}

/// 1.1.70.4 Astra #2: after Stop, a message still in the queue is never
/// reserved for (and so never sent into) the stopped run.
#[test]
fn n10_r10_02_after_stop_a_queued_message_is_not_reserved_for_the_run(){
 let(_t,c,m)=fixture();let owner=Owners::default();let snap=workspace::queue::read(&c,&m,"default").unwrap();
 let step=|at:&Value,mut intent:Value|{intent["conversationId"]=json!("default");intent["expectedGeneration"]=at["queueGeneration"].clone();intent["expectedSequence"]=at["sequence"].clone();workspace::queue::apply(&c,&m,"default",&intent,&owner)};
 let enq=step(&snap,json!({"kind":"enqueue","idempotencyKey":"b","priority":"back","payload":{"id":"pb","conversationId":"default","body":"B","createdAt":c.now,"attachments":[],"modelId":"model","reasoningEffort":null,"mode":"write"}})).unwrap();
 let row=enq["snapshot"]["rows"][0]["rowId"].clone();
 let stopped=step(&enq["snapshot"],json!({"kind":"pause","idempotencyKey":"stop"})).unwrap();
 assert_eq!(stopped["snapshot"]["dispatchPauseReason"],"stopped");
 let refused=step(&stopped["snapshot"],json!({"kind":"reserve_steer","rowId":row,"promptId":"pb","steerId":"pqs_1","deliveryId":"d1","runId":"run-1","idempotencyKey":"reserve"})).unwrap_err();
 assert_eq!(refused.message,"queue_paused");
 let after=workspace::queue::read(&c,&m,"default").unwrap();assert_eq!(after["rows"][0]["rowId"],row,"B stays in the queue");assert!(after["steering"].as_array().unwrap().is_empty());
}

/// 1.1.70.4 Astra #1 (rest): a history file cut short keeps its complete
/// entries for Undo; only the cut one is lost (and the bytes are kept aside).
#[test]
fn n10_r10_01_a_truncated_history_keeps_its_complete_entries(){
 let(_t,c,m)=fixture();let path=c.metadata_root(&m).unwrap().join(".creator/operation-history.json");
 let entry=|id:&str|json!({"id":id,"operationRunId":id,"workspaceId":m["id"],"operationKind":"EditText","path":"a","status":"applied","reason":"Written","inverseOperations":[{"kind":"RestoreFile","path":"a","content":"x"}],"postOperationState":[{"path":"a","contentSha256":"b".repeat(64)}],"createdAt":c.now});
 let full=serde_json::to_string(&json!({"version":1,"entries":[entry("A"),entry("B"),entry("C")]})).unwrap();
 let cut=&full[..full.len()-40];std::fs::write(&path,cut).unwrap();
 let plan=workspace::undo::plan(&c,&m,Some("B")).unwrap();assert_eq!(plan["mode"],"operation","B is still undoable: {plan}");
 assert_eq!(workspace::undo::plan(&c,&m,Some("A")).unwrap()["mode"],"operation");
 assert_ne!(workspace::undo::plan(&c,&m,Some("C")).unwrap()["mode"],"operation","the cut entry is gone");
}

#[path = "support/turn_after_crash.rs"]
mod turn_after_crash;
#[path = "support/turn_summary_probe.rs"]
mod turn_summary_probe;
#[path = "support/turn_proof.rs"]
mod turn_proof;
#[path = "support/turn_restore_scope.rs"]
mod turn_restore_scope;

#[path = "support/turn_selective_undo.rs"]
mod turn_selective_undo;

#[path = "support/queue_edit.rs"]
mod queue_edit;

#[path = "support/undo_file_limit.rs"]
mod undo_file_limit;

#[path = "support/undo_preparation.rs"]
mod undo_preparation;

#[path = "support/undo_retry.rs"]
mod undo_retry;
