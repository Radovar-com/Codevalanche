//! The run host's owners over synthetic profiles: the real
//! `UpdateAuthorityImpl`, a real run journal and FN-4's real ledgers. No
//! provider, CLI or account is touched.
use super::*;
use crate::commands::authorities::update::UpdateConfig;
use crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization;
use codevalanche_agent_runtime::JournalConfig;
use codevalanche_projects::registry;
use std::{path::PathBuf, sync::mpsc, time::Duration};

const TENANT: &str = "local-dev";
const USER: &str = "local-user";

struct Fixture {
    _temp: tempfile::TempDir,
    profile: PathBuf,
    storage: PathBuf,
    home: PathBuf,
    workspace: String,
    root: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let (profile, storage, home) = (base.join("profile"), base.join("workspaces"), base.join("home"));
        for dir in [&profile, &storage, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let mut ctx = ProjectsContext {
            storage_root: storage.clone(),
            profile_dir: profile.clone(),
            home_dir: home.clone(),
            tenant_id: TENANT.into(),
            owner_id: USER.into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: None,
        };
        let made = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Host fixture"})).unwrap();
        ctx.authorization = None;
        let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
        let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
        Self { _temp: temp, profile, storage, home, workspace, root }
    }
    fn projects(&self) -> ProjectsContext {
        ProjectsContext {
            storage_root: self.storage.clone(),
            profile_dir: self.profile.clone(),
            home_dir: self.home.clone(),
            tenant_id: TENANT.into(),
            owner_id: USER.into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: Some(Arc::new(LocalDevWorkspaceAuthorization)),
        }
    }
    fn ctx(&self) -> AgentContext {
        AgentContext { projects: self.projects(), request_id: "req_fixture".into(), now: "2026-10-29T10:00:00.000Z".into() }
    }
    fn scope(&self, conversation: &str) -> RunScope {
        RunScope {
            tenant_id: TENANT.into(),
            actor_id: USER.into(),
            workspace_id: self.workspace.clone(),
            workspace_root: self.root.clone(),
            conversation_id: conversation.into(),
        }
    }
    fn request(&self, conversation: &str, requested: Option<&str>) -> AdmissionRequest {
        AdmissionRequest {
            scope: self.scope(conversation),
            run_id: "run_fixture".into(),
            requested_run_id: requested.map(str::to_owned),
            admission_request_id: format!("adm_{conversation}_{}", requested.unwrap_or("direct")),
            request_sha256: "a".repeat(64),
            by_owner: false,
        }
    }
    fn purge(&self, conversation: &str) {
        let manifest = self.projects().manifest(&self.workspace).unwrap();
        let root = self.projects().metadata_root(&manifest).unwrap();
        std::fs::create_dir_all(root.join(".creator")).unwrap();
        std::fs::write(
            root.join(".creator/archive-deletions.json"),
            serde_json::to_vec(&json!([{ "conversationId": conversation, "projectId": self.workspace, "deletedAt": "2026-10-29T09:00:00.000Z", "runIds": [] }])).unwrap(),
        )
        .unwrap();
    }
    fn authority(&self) -> Arc<UpdateAuthorityImpl> {
        let authority = self.authority_before_generation();
        assert_eq!(authority.register_backend_generation("9b0f7d0e-6c43-4c55-9f7a-3b1f2f1f2a10")["ok"], true);
        authority
    }
    fn authority_before_generation(&self) -> Arc<UpdateAuthorityImpl> {
        let authority = Arc::new(UpdateAuthorityImpl::new(UpdateConfig {
            proxy_origin: String::new(),
            user_data_path: self.profile.clone(),
            current_version: "fn3-host-fixture".into(),
            handoff: None,
        }));
        authority.set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
        authority
    }
    fn store(&self) -> Arc<RuntimeStore> {
        RuntimeStore::open(JournalConfig {
            root_dir: self.profile.join("journal"),
            owner_id: "fn3-host-fixture".into(),
            external_key: None,
            created_at: "2026-10-29T10:00:00.000Z".into(),
        })
        .unwrap()
    }
}
fn admission() -> Fn4RunAdmission {
    Fn4RunAdmission { contexts: Arc::new(RunContexts::default()) }
}

fn client_evidence_fixture(variant: &str, finished: bool) -> (Fixture, Arc<codevalanche_agent_runtime::runtime::NativeRuntime>, String, String) {
    use codevalanche_agent_runtime::runtime::{NativeRuntime, RuntimeServices};
    let fixture = Fixture::new();
    let context = codevalanche_conversations::Context::new(fixture.projects());
    let cid = codevalanche_conversations::conversations::create(&context, &fixture.workspace, &json!({})).unwrap()["id"].as_str().unwrap().to_owned();
    let store = fixture.store();
    let owners = super::super::agents::tests::complete_owners(&fixture.profile, &fixture.profile.join("journal"));
    let runtime = NativeRuntime::new(store.clone(), RuntimeServices {
        ai: owners.ai.unwrap(), host: owners.host.unwrap(), conversations: Arc::new(super::super::agents_owners::Fn4RunConversations),
        queue: owners.queue.unwrap(), plans: owners.plans.unwrap(), actors: owners.actors.unwrap(),
        receipts: (owners.receipts.unwrap())().unwrap(), effects: owners.effects.unwrap(), artifacts: owners.artifacts.unwrap(),
        quota: owners.quota.unwrap(), materials: owners.materials.unwrap(),
    }, Arc::new(codevalanche_agent_runtime::RealClock));
    let run = "run_client_evidence".to_owned();
    let binding = json!({"generation":"9b0f7d0e-6c43-4c55-9f7a-3b1f2f1f2a10","operationId":"op_client","runId":run,"journalLogId":store.last_committed_head().unwrap().log_id(),"tenantId":TENANT,"userId":USER,"workspaceId":fixture.workspace,"conversationId":cid,"origin":"studio","admissionRequestId":"adm_client","requestSha256":"a".repeat(64)});
    let mut payload = json!({"runtimeContractVersion":1,"admissionRequestId":"adm_client","admissionRequestHash":"a".repeat(64),"nativeRunBinding":binding,"correlationId":"correlation_client","parentRunId":null,"actor":{"id":USER,"kind":"local_user"},"workspace":{"id":fixture.workspace,"rootRef":format!("local:{}",fixture.root.display()),"conversationId":cid},"goal":{"id":"goal_client","objective":"fixture objective","conversationId":cid,"statusAtStart":"active","evidencePolicyVersion":1},"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null,"retryOfRunId":null});
    match variant {
        "actor" => payload["actor"]["id"] = json!("another-user"),
        "tenant" => payload["nativeRunBinding"]["tenantId"] = json!("another-tenant"),
        "binding-user" => payload["nativeRunBinding"]["userId"] = json!("another-user"),
        "binding-workspace" => payload["nativeRunBinding"]["workspaceId"] = json!("another-workspace"),
        "binding-conversation" => payload["nativeRunBinding"]["conversationId"] = json!("another-conversation"),
        "binding-run" => payload["nativeRunBinding"]["runId"] = json!("another-run"),
        "journal" => payload["nativeRunBinding"]["journalLogId"] = json!("another-journal"),
        "request" => payload["nativeRunBinding"]["requestSha256"] = json!("b".repeat(64)),
        "root" => payload["workspace"]["rootRef"] = json!(format!("local:{}",fixture.profile.display())),
        _ => (),
    }
    store.append(&run,"run.started",&payload,"2026-10-29T10:00:01.000Z").unwrap();
    if finished { store.append(&run,"run.finished",&json!({"reason":"completed"}),"2026-10-29T10:00:02.000Z").unwrap(); }
    (fixture,runtime,cid,run)
}

#[test]
fn client_evidence_stamps_only_verified_native_status_and_strips_forged_provenance() {
    use codevalanche_conversations::messages;
    let (fixture,runtime,cid,run)=client_evidence_fixture("valid",true);
    let context=codevalanche_conversations::Context::new(fixture.projects());
    let owner=super::super::fn4_run_evidence::ActorRunEvidence::new(context.clone(),Arc::new(move||Ok(runtime.clone())));
    let row:messages::Message=serde_json::from_value(json!({"id":"client-assistant-evidence","conversationId":cid,"role":"assistant","title":"fixture","body":"persisted answer","createdAt":"2026-10-29T10:00:02.000Z","modelId":"fixture-model","runId":run,"runStatus":"failed","runtimeProvenance":{"projectionCompleted":true}})).unwrap();
    let written=messages::append_client(&context,&fixture.workspace,&cid,&[row],&owner).unwrap();
    assert_eq!(written.len(),1);
    assert_eq!(written[0].run_status.as_deref(),Some("completed"));
    assert!(!written[0].extra.contains_key("runtimeProvenance"));
    let again=messages::append_client(&context,&fixture.workspace,&cid,&written,&owner).unwrap();
    assert_eq!(again.len(),1,"an acknowledgement replay remains idempotent");
}

#[test]
fn client_evidence_refuses_cross_actor_binding_root_and_conversation() {
    use codevalanche_conversations::messages::{self, RuntimeMessageEvidence};
    for variant in ["actor","tenant","binding-user","binding-workspace","binding-conversation","binding-run","journal","request","root"] {
        let (fixture,runtime,cid,run)=client_evidence_fixture(variant,true);
        let context=codevalanche_conversations::Context::new(fixture.projects());
        let owner=super::super::fn4_run_evidence::ActorRunEvidence::new(context.clone(),Arc::new(move||Ok(runtime.clone())));
        let before=messages::list_raw(&context,&fixture.workspace,&cid).unwrap();
        let row:messages::Message=serde_json::from_value(json!({"id":"foreign-evidence","conversationId":cid,"role":"assistant","title":"fixture","body":"must not be appended","createdAt":"2026-10-29T10:00:02.000Z","modelId":"fixture-model","runId":run})).unwrap();
        assert!(messages::append_client(&context,&fixture.workspace,&cid,&[row],&owner).is_err(),"{variant}");
        assert_eq!(messages::list_raw(&context,&fixture.workspace,&cid).unwrap(),before,"{variant} changed the message ledger");
        assert!(owner.run_status_for_conversation(&fixture.workspace,&cid,&run).is_err(),"{variant}");
    }
    let (fixture,runtime,_cid,run)=client_evidence_fixture("valid",true);
    let owner=super::super::fn4_run_evidence::ActorRunEvidence::new(codevalanche_conversations::Context::new(fixture.projects()),Arc::new(move||Ok(runtime.clone())));
    assert!(owner.run_status_for_conversation(&fixture.workspace,"another-conversation",&run).is_err());
    assert!(owner.run_status(&fixture.workspace,&run).is_err(),"no destination means no authority");
}

#[test]
fn client_evidence_preserves_terminal_binding_and_withholds_unfinished_success() {
    use codevalanche_conversations::{goals::{GoalEvidence,RunEvidenceRequest},messages::RuntimeMessageEvidence};
    for finished in [false,true] {
        let (fixture,runtime,cid,run)=client_evidence_fixture("valid",finished);
        let context=codevalanche_conversations::Context::new(fixture.projects());
        let owner=super::super::fn4_run_evidence::ActorRunEvidence::new(context,Arc::new(move||Ok(runtime.clone())));
        assert_eq!(owner.run_status_for_conversation(&fixture.workspace,&cid,&run).unwrap().as_deref(),finished.then_some("completed"));
        let settlement=owner.terminal_settlement(&fixture.workspace,&cid,&run).unwrap();
        assert_eq!(settlement.is_some(),finished);
        if let Some(settlement)=settlement { assert_eq!(settlement.terminal_sequence,2);assert_eq!(settlement.terminal_event_sha256.len(),64); }
        let manifest=fixture.projects().manifest(&fixture.workspace).unwrap();
        let physical_root=fixture.projects().root(&manifest).unwrap();
        let request=RunEvidenceRequest{workspace_id:&fixture.workspace,conversation_id:&cid,workspace_root:&physical_root,goal_id:"goal_client",objective:"fixture objective",run_id:&run};
        let observed=owner.observe_run(&request).unwrap();
        assert_eq!(observed.is_some(),finished);
        if let Some(observed)=observed { assert!(observed.candidate_observed);assert!(observed.evidence_refs.contains(&format!("run_event:{run}:2:finished"))); }
        let wrong=RunEvidenceRequest{objective:"another objective",..request};
        assert!(owner.observe_run(&wrong).unwrap().is_none());
    }
}

#[test]
fn the_initial_policy_is_the_desktop_start_journal_defaults() {
    let fixture = Fixture::new();
    let grant = admission().grant(&fixture.ctx(), &fixture.request("c1", None)).unwrap();
    // Node's `startRun` with no policy on the desktop start payload.
    assert_eq!(
        grant.initial_policy().unwrap().to_string(),
        r#"{"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null}"#
    );
}

#[test]
fn origin_is_queue_only_for_the_queued_start() {
    let fixture = Fixture::new();
    let owner = admission();
    assert_eq!(owner.origin(&fixture.ctx(), &fixture.request("c1", None)).unwrap(), "studio");
    assert_eq!(owner.origin(&fixture.ctx(), &fixture.request("c1", Some("run_q"))).unwrap(), "queue");
}

#[test]
fn the_admission_key_is_the_incumbents() {
    assert_eq!(
        ConversationRunAdmission::key("t", "w", "  "),
        r#"conversation-run-admission:["t","w",""]"#
    );
    assert_eq!(
        ConversationRunAdmission::key("t", "w", " c1 "),
        r#"conversation-run-admission:["t","w","c1"]"#
    );
}

#[test]
fn the_admission_lock_nests_on_its_thread_and_excludes_others() {
    let lock = Arc::new(ConversationRunAdmission::default());
    let outer = lock.acquire("k".into()).unwrap();
    let inner = lock.acquire("k".into()).unwrap();
    let other = lock.acquire("other".into()).unwrap();
    let (sent, got) = mpsc::channel();
    let waiter = {
        let lock = lock.clone();
        std::thread::spawn(move || {
            let _held = lock.acquire("k".into()).unwrap();
            sent.send(()).unwrap();
        })
    };
    assert!(got.recv_timeout(Duration::from_millis(150)).is_err(), "another thread waits");
    drop(inner);
    assert!(got.recv_timeout(Duration::from_millis(150)).is_err(), "still nested");
    drop(outer);
    got.recv_timeout(Duration::from_secs(5)).expect("released to the waiter");
    waiter.join().unwrap();
    drop(other);
}

#[test]
fn archive_and_new_admission_exclude_each_other_on_the_real_conversation_gate() {
    use codevalanche_missions::{model::{Lifecycle, NewProject}, store::MissionsStore};
    let fixture = Fixture::new();
    let path = crate::native_composition::missions::database_path(&fixture.profile);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let (store, _) = codevalanche_store::Store::open(path, Default::default()).unwrap();
    let store = MissionsStore::new(Arc::new(store));
    store.ensure_project(NewProject {
        workspace_id: fixture.workspace.clone(), tenant_id: TENANT.into(), owner_id: USER.into(),
        coordinator_conversation_id: "coordinator".into(), model_id: None, settings: Default::default(), migrated_from: None,
    }).unwrap();
    let lock = ConversationRunAdmission::shared();
    let key = ConversationRunAdmission::key(TENANT, &fixture.workspace, "coordinator");
    let entered = lock.acquire(key.clone()).unwrap();
    assert!(lock.try_acquire_for_archive(key.clone()).is_none());
    drop(entered);
    let archiving = lock.try_acquire_for_archive(key.clone()).unwrap();
    let (ready, started) = mpsc::channel();
    let (admitted, observed) = mpsc::channel();
    let ctx = fixture.ctx();
    let pending = fixture.request("coordinator", None);
    let join = std::thread::spawn(move || {
        ready.send(()).unwrap();
        let native = admission();
        let _guard = native.lock(&ctx, &pending.scope).unwrap();
        admitted.send(native.grant(&ctx, &pending).err().map(|e| e.code)).unwrap();
    });
    started.recv().unwrap();
    assert!(observed.recv_timeout(Duration::from_millis(100)).is_err());
    store.update_project(&fixture.workspace, |p| { p.lifecycle=Lifecycle::Archived; Ok(()) }).unwrap();
    drop(archiving);
    assert_eq!(observed.recv_timeout(Duration::from_secs(3)).unwrap().as_deref(), Some("missions_conversation_archived"));
    join.join().unwrap();
    let enter_as = |conversation, by_owner| {
        let native = admission();
        let ctx = fixture.ctx();
        let request = AdmissionRequest { by_owner, ..fixture.request(conversation, None) };
        let _guard = native.lock(&ctx, &request.scope).unwrap();
        native.grant(&ctx, &request).err().map(|e| e.code)
    };
    let enter = |conversation| enter_as(conversation, false);
    assert_eq!(enter("coordinator").as_deref(), Some("missions_conversation_archived"), "a fresh retry");
    // N31: the owner's own message is received; it is the recorded turn that turns the coordinator on.
    assert_eq!(enter_as("coordinator", true), None);
    assert_eq!(store.project(&fixture.workspace).unwrap().unwrap().lifecycle, Lifecycle::Archived);
    assert_eq!(enter("ordinary-chat"), None);
    store.update_project(&fixture.workspace, |p| { p.lifecycle=Lifecycle::Active; Ok(()) }).unwrap();
    assert_eq!(enter("coordinator"), None);
}

#[test]
fn admission_refuses_an_unnamed_or_purged_conversation() {
    let fixture = Fixture::new();
    let owner = admission();
    let ctx = fixture.ctx();
    assert!(owner.assert_current(&ctx, &fixture.scope("c1")).is_ok());
    let unnamed = owner.assert_current(&ctx, &fixture.scope("  ")).unwrap_err();
    assert_eq!(unnamed.code, "backend_admission_conversation_required");
    assert!(owner.lock(&ctx, &fixture.scope("")).is_err());
    let grant = owner.grant(&ctx, &fixture.request("c1", None)).unwrap();
    assert!(grant.assert_current().is_ok());
    fixture.purge("c1");
    let purged = owner.assert_current(&ctx, &fixture.scope("c1")).unwrap_err();
    assert_eq!((purged.status, purged.code.as_str(), purged.message.as_str()), (404, "not_found", "Conversation not found."));
    // The grant rechecks the ledger on every use.
    assert_eq!(grant.assert_current().unwrap_err().code, "not_found");
    assert!(owner.assert_current(&ctx, &fixture.scope("c2")).is_ok());
}

#[test]
fn a_passive_wake_is_not_permission_to_use_a_deleted_conversation() {
    let fixture = Fixture::new();
    let grant = admission().grant(&fixture.ctx(), &fixture.request("c1", None)).unwrap();
    grant.assert_current().unwrap();
    grant.idle_revocation().unwrap().unwrap();
    fixture.purge("c1");
    assert_eq!(grant.assert_current().unwrap_err().code, "not_found");
    grant.revoke().unwrap();
    assert_eq!(grant.idle_revocation().unwrap().unwrap_err().code, "fn3_grant_revoked");
}

#[test]
fn a_grant_for_another_caller_is_refused() {
    let fixture = Fixture::new();
    let mut ctx = fixture.ctx();
    ctx.projects.owner_id = "someone-else".into();
    let refused = admission().grant(&ctx, &fixture.request("c1", None)).err().expect("refused");
    assert_eq!(refused.code, "backend_admission_durable_context_required");
}

#[test]
fn stop_withdraws_foreground_rights_and_revoke_ends_the_grant() {
    let fixture = Fixture::new();
    let grant = admission().grant(&fixture.ctx(), &fixture.request("c1", None)).unwrap();
    assert!(grant.reserve_setup().is_ok());
    assert!(grant.authorize_effect("native.tool.call", &json!({})).is_ok());
    grant.stop(false).unwrap();
    assert_eq!(grant.authorize_effect("native.tool.call", &json!({})).unwrap_err().code, "fn3_foreground_stopped");
    assert_eq!(grant.reserve_setup().err().unwrap().code, "fn3_foreground_stopped");
    // Existing identity survives Stop.
    assert!(grant.assert_current().is_ok());
    grant.revoke().unwrap();
    assert_eq!(grant.assert_current().unwrap_err().code, "fn3_grant_revoked");
}

#[test]
fn a_send_before_backend_registration_is_proven_unissued() {
    use codevalanche_agent_runtime::runtime::SendReservationError;
    let fixture = Fixture::new();
    let authority = fixture.authority_before_generation();
    let host = desktop_run_host(authority.clone(), fixture.store());
    let ctx = fixture.ctx();
    let request = fixture.request("c1", None);
    assert!(matches!(host.reserve_send(&ctx, &request, &|| panic!("preflight must precede the issue marker")),
        Err(SendReservationError::Unissued(error)) if error.code == "backend_lifecycle_not_ready"));
    assert_eq!(authority.register_backend_generation("9b0f7d0e-6c43-4c55-9f7a-3b1f2f1f2a10")["ok"], true);
    let reservation = host.reserve_send(&ctx, &request, &|| Ok(())).ok().expect("ready host reserves the same request");
    let replay = host.reserve_send(&ctx, &request, &|| Ok(())).ok().expect("same binding");
    assert_eq!(reservation.binding(), replay.binding());
}

#[test]
fn the_desktop_host_reserves_a_run_through_the_update_authority() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let host = desktop_run_host(fixture.authority(), store.clone());
    let ctx = fixture.ctx();
    let guard = host.lock_admission(&ctx, &fixture.scope("c1")).expect("admission");
    let reservation = host.reserve(&ctx, &fixture.request("c1", None)).expect("reserved");
    let binding = reservation.binding();
    assert_eq!(binding["origin"], "studio");
    assert_eq!(binding["conversationId"], "c1");
    assert_eq!(binding["workspaceId"], fixture.workspace.as_str());
    assert_eq!(binding["journalLogId"], store.last_committed_head().unwrap().log_id());
    assert!(binding["runId"].as_str().unwrap().starts_with("run_"));
    assert_eq!(
        reservation.initial_policy().unwrap(),
        json!({"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null})
    );
    // An exact replay returns the same reservation.
    let again = host.reserve(&ctx, &fixture.request("c1", None)).expect("replayed");
    assert_eq!(again.binding(), binding);
    drop(guard);
    // A purged conversation is refused before any reservation.
    fixture.purge("c2");
    assert!(host.lock_admission(&ctx, &fixture.scope("c2")).is_err());
    assert!(host.reserve(&ctx, &fixture.request("c2", None)).is_err());
}

#[test]
fn settlement_readbacks_read_as_the_granted_caller_only() {
    let fixture = Fixture::new();
    let contexts = Arc::new(RunContexts::default());
    let owner = Fn4RunAdmission { contexts: contexts.clone() };
    let request = fixture.request("c1", None);
    owner.grant(&fixture.ctx(), &request).unwrap();
    let readbacks = Fn4SettlementReadbacks { store: fixture.store(), contexts };
    let mut binding = json!({"admissionRequestId": request.admission_request_id, "tenantId": TENANT, "userId": "intruder", "runId": "run_x", "workspaceId": fixture.workspace, "conversationId": "c1"});
    assert_eq!(readbacks.projection_and_cleanup(&binding).unwrap_err().code, "native_settlement_caller_mismatch");
    binding["userId"] = json!(USER);
    // The caller matches; the run has no journal, so nothing is attested.
    assert_eq!(readbacks.projection_and_cleanup(&binding).unwrap_err().code, "native_settlement_terminal_missing");
    binding["admissionRequestId"] = json!("never-granted");
    assert_eq!(readbacks.projection_and_cleanup(&binding).unwrap_err().code, "native_settlement_caller_mismatch");
}

#[test]
fn cleanup_records_are_the_turns_recorded_undo_group_or_refused_without_it() {
    let fixture = Fixture::new();
    let projects = fixture.projects();
    let ws = fixture.workspace.as_str();
    assert_eq!(undo_record::cleanup_records(&projects, ws, &json!({"toolCalls": []})).unwrap(), "[]");
    let hash = "a".repeat(64);
    let with_undo = json!({"toolCalls": [{"toolCallId":"tc1","capabilityId":"external_agent.run","status":"resolved","output":{"undoPreimage":{"format":"codevalanche.external_agent.undo_preimage.v1","unrecoverablePaths":[],"files":[{"path":"a.txt","previousContent":"before\n","contentSha256":hash}]}}}]});
    // A typed Undo whose history records are missing is not settled.
    assert_eq!(undo_record::cleanup_records(&projects, ws, &with_undo).unwrap_err().code, "native_settlement_cleanup_incomplete");
    undo_record::record_native_turn(&projects, ws, &with_undo, "2026-10-29T10:00:01.000Z").unwrap();
    // Idempotent: the persist path may replay the same finished turn.
    undo_record::record_native_turn(&projects, ws, &with_undo, "2026-10-29T10:00:09.000Z").unwrap();
    let expected = format!(
        r#"[{{"id":"tc1:a.txt","operationRunId":"tc1","workspaceId":"{ws}","operationKind":"EditText","path":"a.txt","status":"applied","reason":"A native harness turn wrote this file.","inverseOperations":[{{"kind":"RestoreFile","path":"a.txt","content":"before\n"}}],"postOperationState":[{{"path":"a.txt","contentSha256":"{hash}"}}],"createdAt":"2026-10-29T10:00:01.000Z"}}]"#
    );
    assert_eq!(undo_record::cleanup_records(&projects, ws, &with_undo).unwrap(), expected);
    let unrecoverable = json!({"toolCalls": [{"toolCallId":"tc2","capabilityId":"external_agent.run","status":"resolved","output":{"undoPreimage":{"files":[],"unrecoverablePaths":["b.bin"]}}}]});
    assert_eq!(undo_record::cleanup_records(&projects, ws, &unrecoverable).unwrap(), "[]");
    assert_eq!(sha256_hex("[]"), "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945");
}

#[test]
fn the_late_host_refuses_as_an_absent_host_until_bound() {
    // Process-global: only meaningful while no test has bound the host.
    if bound_host().is_err() {
        let fixture = Fixture::new();
        let error = LateRunHost.lock_admission(&fixture.ctx(), &fixture.scope("c1")).err().unwrap();
        assert_eq!((error.status, error.code.as_str()), (503, "native_owner_unavailable"));
    }
}

#[test]
fn restarted_queue_host_renews_custody_but_settles_the_original_signed_admission() {
    use crate::commands::authorities::update_backend_operations::{OperationCommand, OperationOrigin, OperationRequest, OperationScope};
    use codevalanche_agent_runtime::runtime::{ConversationOwner, TranscriptWrite};
    let fixture = Fixture::new();
    let store = fixture.store();
    let ctx = fixture.ctx();
    let conversations = codevalanche_conversations::Context::new(fixture.projects());
    let cid = codevalanche_conversations::conversations::create(&conversations, &fixture.workspace, &json!({})).unwrap()["id"].as_str().unwrap().to_owned();
    let run = "run_queue_before_cut";
    let mut request = fixture.request(&cid, Some(run));
    request.run_id = run.into();
    let previous = desktop_run_host(fixture.authority(), store.clone());
    let original = previous.reserve(&ctx, &request).unwrap().binding();
    let log_id = store.last_committed_head().unwrap().log_id().to_owned();
    assert_eq!(original["journalLogId"], log_id);
    assert_eq!(original["runId"], run);
    assert_eq!(original["origin"], "queue");
    let queue_claim = json!({"rowId":"pqr_host_fixture","claimantId":"backend-prompt-queue","claimId":"claim_fixture","snapshotSha256":"b".repeat(64)});
    let at = "2026-10-29T10:00:01.000Z";
    store.append(run, "run.started", &json!({"runtimeContractVersion":1,"admissionRequestId":request.admission_request_id,"admissionRequestHash":request.request_sha256,"nativeRunBinding":original,"correlationId":"correlation_queue","parentRunId":null,"actor":{"id":USER,"kind":"local_user"},"workspace":{"id":fixture.workspace,"rootRef":format!("local:{}", fixture.root.display()),"conversationId":cid,"queueClaim":queue_claim},"goal":"hello","permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null,"retryOfRunId":null,"admittedVia":"owner_route"}), at).unwrap();
    drop(previous);

    let authority = fixture.authority_before_generation();
    let fresh_generation = "9b0f7d0e-6c43-4c55-9f7a-3b1f2f1f2a11";
    assert_eq!(authority.register_backend_generation(fresh_generation)["ok"], true);
    let current = desktop_run_host(authority.clone(), store.clone());
    assert_eq!(current.recover(&ctx, &request.scope, &original).err().unwrap().code, "fn3_reservation_not_owned");
    let mut foreign = original.clone();
    foreign["journalLogId"] = json!("another-log");
    assert!(current.renew_unstarted_queue_reservation(&ctx, &request, &foreign).is_err());
    foreign = original.clone();
    foreign["userId"] = json!("another-user");
    assert!(current.renew_unstarted_queue_reservation(&ctx, &request, &foreign).is_err());
    foreign = original.clone();
    foreign["generation"] = json!(fresh_generation);
    assert!(current.renew_unstarted_queue_reservation(&ctx, &request, &foreign).is_err());

    let renewed = current.renew_unstarted_queue_reservation(&ctx, &request, &original).unwrap();
    assert_eq!(renewed.binding(), original);
    let again = current.renew_unstarted_queue_reservation(&ctx, &request, &original).unwrap();
    assert!(Arc::ptr_eq(&renewed, &again), "renewal replays the one in-memory reservation");
    assert!(Arc::ptr_eq(&renewed, &current.recover(&ctx, &request.scope, &original).unwrap()));
    assert_eq!(current.snapshot_root(&ctx, &request.scope, run).unwrap(), dunce::canonicalize(&fixture.root).unwrap());

    let operation_id = format!("op_{}", sha256_hex(&serde_json::to_string(&json!([
        "native-run-reservation/v1", fresh_generation, log_id, TENANT, USER, fixture.workspace, cid,
        "queue", request.admission_request_id,
    ])).unwrap()));
    assert_ne!(original["operationId"], operation_id);
    let wrong_digest = authority.apply_backend_operation(&OperationRequest {
        protocol_version: 1, generation: fresh_generation.into(), operation_id, sequence: 0,
        command: OperationCommand::ReserveRun {
            scope: OperationScope {
                tenant_id: TENANT.into(), user_id: USER.into(), workspace_id: fixture.workspace.clone(),
                conversation_id: cid.clone(), origin: OperationOrigin::Queue,
                admission_request_id: request.admission_request_id.clone(), request_sha256: "c".repeat(64),
            },
            run_id: run.into(), journal_log_id: log_id,
        },
    });
    assert_eq!(wrong_digest["error"], "backend_operation_replay_conflict", "the current generation reserved exactly the derived operation");
    renewed.assert_current().unwrap();

    store.append(run, "run.finished", &json!({"reason":"completed"}), at).unwrap();
    super::super::agents_owners::Fn4RunConversations.persist(&ctx, &TranscriptWrite {
        scope: request.scope.clone(), run_id: run.into(), message_id: format!("desktop-run-assistant:{run}"),
        role: "assistant".into(), text: "Recovered queue reply".into(), created_at: at.into(),
        metadata: json!({"modelId":"fixture-model","status":"finished","recoveredReplyOnlyIfMissing":true}),
    }).unwrap();
    renewed.settle(true, false).expect("the original signed binding still proves terminal settlement");
    let rows = codevalanche_conversations::messages::list(&conversations, &fixture.workspace, &cid).unwrap();
    let answer = rows.iter().find(|row| row.id == format!("desktop-run-assistant:{run}")).unwrap();
    assert_eq!(answer.extra["runtimeProvenance"]["nativeSettlement"]["binding"], original);
}

#[test]
fn settlement_evidence_reads_the_journal_terminal_and_fn4s_receipt() {
    use crate::commands::authorities::update::fn3::NativeRunEvidence;
    use codevalanche_agent_runtime::runtime::{ConversationOwner, TranscriptWrite};
    let fixture = Fixture::new();
    let store = fixture.store();
    let ctx = fixture.ctx();
    let conversations = codevalanche_conversations::Context::new(fixture.projects());
    let conversation = codevalanche_conversations::conversations::create(&conversations, &fixture.workspace, &json!({})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let contexts = Arc::new(RunContexts::default());
    let owner = Fn4RunAdmission { contexts: contexts.clone() };
    let request = fixture.request(&conversation, None);
    owner.grant(&ctx, &request).unwrap();
    let run = "run_settle_fixture";
    let binding = json!({"generation":"9b0f7d0e-6c43-4c55-9f7a-3b1f2f1f2a10","operationId":"op_settle","runId":run,"journalLogId":store.last_committed_head().unwrap().log_id(),"tenantId":TENANT,"userId":USER,"workspaceId":fixture.workspace,"conversationId":conversation,"origin":"studio","admissionRequestId":request.admission_request_id,"requestSha256":request.request_sha256});
    let at = "2026-10-29T10:00:01.000Z";
    store
        .append(run, "run.started", &json!({"runtimeContractVersion":1,"admissionRequestId":request.admission_request_id,"admissionRequestHash":request.request_sha256,"nativeRunBinding":binding,"correlationId":"correlation_1","parentRunId":null,"actor":{"id":USER,"kind":"local_user"},"workspace":{"id":fixture.workspace,"rootRef":format!("local:{}", fixture.root.display()),"conversationId":conversation},"goal":"hello","permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null,"retryOfRunId":null}), at)
        .unwrap();
    store.append(run, "run.finished", &json!({"reason":"completed"}), at).unwrap();
    let evidence = StoreRunEvidence::new(store.clone(), Arc::new(Fn4SettlementReadbacks { store: store.clone(), contexts }));
    // No answer row yet: the projection is incomplete, nothing is attested.
    assert_eq!(evidence.settlement(&binding).err().unwrap().code, "native_settlement_cleanup_incomplete");
    // The production conversation owner writes the run's answer row.
    super::super::agents_owners::Fn4RunConversations
        .persist(&ctx, &TranscriptWrite {
            scope: fixture.scope(&conversation),
            run_id: run.into(),
            message_id: format!("desktop-run-assistant:{run}"),
            role: "assistant".into(),
            text: "Done.".into(),
            created_at: at.into(),
            metadata: json!({"modelId":"fixture-model","status":"finished"}),
        })
        .unwrap();
    let settled = evidence.settlement(&binding).expect("attested");
    assert_eq!(settled.terminal_sequence, 2);
    assert_eq!(settled.cleanup_readback_sha256, sha256_hex("[]"));
    assert_eq!(settled.projection_message_sha256.len(), 64);
    // The receipt is stamped once; a second reading attests the same row.
    let rows = codevalanche_conversations::messages::list(&conversations, &fixture.workspace, &conversation).unwrap();
    let answer = rows.iter().find(|m| m.id == format!("desktop-run-assistant:{run}")).unwrap();
    assert_eq!(answer.extra["runtimeProvenance"]["nativeSettlement"]["terminalSequence"], 2);
    assert_eq!(answer.extra["runtimeProvenance"]["projectionCompleted"], true);
}
