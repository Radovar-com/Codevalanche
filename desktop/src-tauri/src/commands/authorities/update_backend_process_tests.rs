//! Owned synthetic children only. The creation barrier is after OS suspended
//! creation and before registration/resume, not an emulated PID observation.
use super::*;
use super::super::backend_owned_process::{BackendOwnedProcess,NativeSpawnRequest,NativeCancelRequest,NativeIoRequest,NativeIoCommand,NativeIoLane};
use super::super::update_backend_operations::{OperationRequest,OperationCommand,OperationScope,OperationOrigin,OperationPhase,Settlement};
use std::sync::{Arc,Barrier};

fn fixture(marker:&std::path::Path)->(Arc<UpdateAuthorityImpl>,OperationRequest,String,NativeSpawnRequest){
    fixture_with_owner(marker, None)
}
fn fixture_with_owner(marker:&std::path::Path, owner: Option<uuid::Uuid>)->(Arc<UpdateAuthorityImpl>,OperationRequest,String,NativeSpawnRequest){
    fixture_with_run(marker, owner, "run")
}
fn fixture_with_run(marker:&std::path::Path, owner: Option<uuid::Uuid>, run_id: &str)->(Arc<UpdateAuthorityImpl>,OperationRequest,String,NativeSpawnRequest){
    let authority=Arc::new(UpdateAuthorityImpl::new(UpdateConfig {proxy_origin:String::new(),user_data_path:Default::default(),current_version:"fixture".into(),handoff:None}));
    authority.set_activity(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(authority.register_backend_generation_for_process("generation-a",owner)["ok"],true);
    let reserve=OperationRequest {protocol_version:1,generation:"generation-a".into(),operation_id:"owned-operation".into(),sequence:0,
        command:OperationCommand::Reserve {scope:OperationScope {tenant_id:"tenant".into(),user_id:"user".into(),workspace_id:"workspace".into(),conversation_id:"default".into(),origin:OperationOrigin::Studio,admission_request_id:"admission".into(),request_sha256:"a".repeat(64)}}};
    let permit=authority.apply_backend_operation(&reserve)["permitNonce"].as_str().unwrap().to_owned();
    let mutation=|sequence,command|OperationRequest {sequence,command,..reserve.clone()};
    assert_eq!(authority.apply_backend_operation(&mutation(1,OperationCommand::BindDurableRun {permit_nonce:permit.clone(),run_id:run_id.into(),journal_log_id:"journal".into()}))["ok"],true);
    assert_eq!(authority.apply_backend_operation(&mutation(2,OperationCommand::Phase {permit_nonce:permit.clone(),phase:OperationPhase::Executing}))["ok"],true);
    let node=std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
    let request=NativeSpawnRequest {custody_root:None,agent_turn_custody:None,agent_turn_owner_pid:None,generation:reserve.generation.clone(),operation_id:reserve.operation_id.clone(),permit_nonce:permit.clone(),run_id:run_id.into(),request_sha256:"a".repeat(64),attempt_id:uuid::Uuid::new_v4(),executable:node.to_string_lossy().into(),
        args:vec!["-e".into(),format!("require('node:fs').appendFileSync({},'executed\\n');setInterval(()=>{{}},1000)",serde_json::to_string(&marker.to_string_lossy()).unwrap())],cwd:marker.parent().unwrap().to_string_lossy().into(),
        env:crate::contained_process::test_child_environment()};
    (authority,reserve,permit,request)
}

/// What the child itself said, for a failure message: its exit code and the
/// output it wrote. Read on the output lane, so the shared lane's sequence is untouched.
fn child_story(authority:&UpdateAuthorityImpl,request:&NativeSpawnRequest,permit:&str,spawned:&Value)->String{
    use base64::Engine as _;
    let Some(identity)=spawned["processIdentity"].as_str().and_then(|id|uuid::Uuid::parse_str(id).ok()) else {return format!("no owned process: {spawned}")};
    let io=NativeIoRequest {generation:request.generation.clone(),operation_id:request.operation_id.clone(),permit_nonce:permit.into(),process_identity:identity,sequence:0,command:NativeIoCommand::Poll{wait_ms:500},lane:NativeIoLane::Output};
    let reply=authority.backend_process_io(&io);
    let text=|stream:&str|reply["chunks"].as_array().into_iter().flatten().filter(|chunk|chunk["stream"]==stream).filter_map(|chunk|chunk["data"].as_str())
        .map(|data|String::from_utf8_lossy(&base64::engine::general_purpose::STANDARD.decode(data).unwrap_or_default()).into_owned()).collect::<String>();
    format!("child exitCode={} stdout={:?} stderr={:?} (reply ok={})",reply["exitCode"],text("stdout"),text("stderr"),reply["ok"])
}

#[test]
fn u05_cancelled_native_operation_cannot_authorize_another_provider_entry() {
    let root = tempfile::tempdir().unwrap();
    let (authority, request, permit, _) = fixture(&root.path().join("unused"));
    assert!(authority.validate_backend_execution(&request.generation, &request.operation_id, &permit, "run", &"a".repeat(64)));
    let cancelled = authority.cancel_backend_process(&NativeCancelRequest {
        generation: request.generation.clone(), target_generation: request.generation.clone(),
        operation_id: request.operation_id.clone(), permit_nonce: permit.clone(), process_identity: None, cancel_operation: true,
    });
    assert_eq!(cancelled["ok"], true);
    assert!(!authority.validate_backend_execution(&request.generation, &request.operation_id, &permit, "run", &"a".repeat(64)));
}

#[test]
fn u05_unpublished_recovery_requires_containment_exact_scope_and_no_execution() {
    use super::super::update_backend_operations::UnpublishedSettlementRequest;
    let root = tempfile::tempdir().unwrap();
    let node = std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
    let env = crate::contained_process::test_child_environment();
    let mut sidecar = crate::contained_process::spawn_contained(&node, &["-e".into(),"setInterval(()=>{},1000)".into()],root.path(),&env).unwrap();
    let a = UpdateAuthorityImpl::new(UpdateConfig { proxy_origin:String::new(),user_data_path:Default::default(),current_version:"fixture".into(),handoff:None });
    a.set_activity(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(a.register_backend_generation_for_process("old",Some(sidecar.identity()))["ok"],true);
    let mut proofs = Vec::new();
    for index in 0..4 {
        let scope = OperationScope { tenant_id:"tenant".into(),user_id:"user".into(),workspace_id:"workspace".into(),conversation_id:"default".into(),
            origin:OperationOrigin::Queue,admission_request_id:format!("admission-{index}"),request_sha256:"a".repeat(64) };
        let operation_id = format!("op-{index}"); let run_id = format!("run-{index}");
        let request = OperationRequest { protocol_version:1,generation:"old".into(),operation_id:operation_id.clone(),sequence:0,
            command:OperationCommand::ReserveRun { scope:scope.clone(),run_id:run_id.clone(),journal_log_id:"journal".into() } };
        let reserved = a.apply_backend_operation(&request); assert_eq!(reserved["ok"],true);
        if index == 3 {
            assert_eq!(a.apply_backend_operation(&OperationRequest { sequence:1,command:OperationCommand::Phase {
                permit_nonce:reserved["permitNonce"].as_str().unwrap().into(),phase:OperationPhase::Executing },..request })["ok"],true);
        }
        proofs.push(UnpublishedSettlementRequest {generation:"new".into(),target_generation:"old".into(),operation_id,run_id,journal_log_id:"journal".into(),scope,
            committed_head_mac:"a".repeat(64),committed_event_count:0});
    }
    a.retire_backend_generation("old"); a.register_backend_generation("new");
    assert_eq!(a.settle_unpublished_backend_operation(&proofs[0])["error"],"backend_recovery_containment_required");
    assert_eq!(a.unpublished_backend_operations("new",None)["bindings"].as_array().unwrap().len(),0);
    let receipt = sidecar.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
    assert_eq!(a.record_backend_containment(&receipt)["ok"],true);
    let first = a.unpublished_backend_operations("new",None);
    assert_eq!(first["bindings"].as_array().unwrap().len(),2);
    let cursor:(String,String)=serde_json::from_value(first["nextCursor"].clone()).unwrap();
    let last=a.unpublished_backend_operations("new",Some(&cursor));
    assert_eq!(last["bindings"].as_array().unwrap().len(),1);
    assert!(last["nextCursor"].is_null());
    let mut foreign=proofs[0].clone(); foreign.scope.user_id="foreign".into();
    assert_eq!(a.settle_unpublished_backend_operation(&foreign)["error"],"backend_recovery_binding_mismatch");
    assert_eq!(a.settle_unpublished_backend_operation(&proofs[3])["error"],"backend_unpublished_execution_not_excluded");
    let settled=a.settle_unpublished_backend_operation(&proofs[0]); assert_eq!(settled["ok"],true);
    proofs[0].committed_event_count=10; proofs[0].committed_head_mac="b".repeat(64);
    assert_eq!(a.settle_unpublished_backend_operation(&proofs[0]),settled);
    assert_eq!(a.read_activity().unwrap()["activeTaskCount"],3);
}

#[test]
fn u05_delayed_settlement_survives_retired_history_rollover() {
    use super::super::update_backend_operations::ContainedSettlementRequest;

    let root = tempfile::tempdir().unwrap();
    let node = std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|path| path.join("node.exe"))
        .find(|path| path.is_file())
        .unwrap();
    let env = crate::contained_process::test_child_environment();
    let mut sidecar = crate::contained_process::spawn_contained(
        &node,
        &["-e".into(), "setInterval(()=>{},1000)".into()],
        root.path(),
        &env,
    )
    .unwrap();
    let authority = UpdateAuthorityImpl::new(UpdateConfig {
        proxy_origin: String::new(),
        user_data_path: Default::default(),
        current_version: "fixture".into(),
        handoff: None,
    });
    authority.set_activity(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(
        authority.register_backend_generation_for_process("generation-a", Some(sidecar.identity()))["ok"],
        true,
    );
    let scope = OperationScope {
        tenant_id: "tenant".into(),
        user_id: "user".into(),
        workspace_id: "workspace".into(),
        conversation_id: "conversation".into(),
        origin: OperationOrigin::Queue,
        admission_request_id: "late-settlement-admission".into(),
        request_sha256: "a".repeat(64),
    };
    let reservation = OperationRequest {
        protocol_version: 1,
        generation: "generation-a".into(),
        operation_id: "late-settlement-operation".into(),
        sequence: 0,
        command: OperationCommand::ReserveRun {
            scope: scope.clone(),
            run_id: "late-settlement-run".into(),
            journal_log_id: "late-settlement-journal".into(),
        },
    };
    let reserved = authority.apply_backend_operation(&reservation);
    assert_eq!(reserved["ok"], true, "{reserved}");
    let permit = reserved["permitNonce"].as_str().unwrap().to_owned();
    for (sequence, phase) in [
        (1, OperationPhase::Executing),
        (2, OperationPhase::Persisting),
        (3, OperationPhase::Releasing),
    ] {
        assert_eq!(
            authority.apply_backend_operation(&OperationRequest {
                sequence,
                command: OperationCommand::Phase {
                    permit_nonce: permit.clone(),
                    phase,
                },
                ..reservation.clone()
            })["ok"],
            true,
        );
    }
    let settlement = ContainedSettlementRequest {
        generation: "generation-a".into(),
        target_generation: "generation-a".into(),
        operation_id: reservation.operation_id.clone(),
        run_id: "late-settlement-run".into(),
        journal_log_id: "late-settlement-journal".into(),
        scope,
        terminal_sequence: 2,
        terminal_event_sha256: "b".repeat(64),
        committed_head_mac: "c".repeat(64),
        committed_event_count: 2,
        projection_message_sha256: "d".repeat(64),
        cleanup_readback_sha256: "e".repeat(64),
    };
    let settled = authority.settle_current_backend_operation(&settlement);
    assert_eq!(settled["ok"], true, "{settled}");

    authority
        .activity
        .lock()
        .unwrap()
        .backend
        .force_retired_history_saturation_for_test();
    assert_eq!(authority.retire_backend_generation("generation-a")["ok"], true);
    assert_eq!(authority.register_backend_generation("generation-b")["ok"], true);
    assert_eq!(
        authority.apply_backend_operation(&reservation)["error"],
        "backend_generation_stale",
    );
    let containment = sidecar
        .terminate_and_confirm_empty(Duration::from_secs(2))
        .unwrap();
    assert_eq!(authority.record_backend_containment(&containment)["ok"], true);

    let mut late = settlement.clone();
    late.generation = "generation-b".into();
    assert_eq!(
        authority.settle_contained_backend_operation(&late),
        settled,
        "exact old-generation settlement receipt must survive probabilistic-history rollover",
    );
    let mut forged = late;
    forged.scope.user_id = "foreign-user".into();
    assert_eq!(
        authority.settle_contained_backend_operation(&forged)["error"],
        "backend_recovery_binding_mismatch",
    );
}

#[test]
fn u05_confirmed_sidecar_and_provider_stop_releases_power_but_not_unsettled_restart_work() {
    let root = tempfile::tempdir().unwrap();
    let node = std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
    let env = crate::contained_process::test_child_environment();
    let mut sidecar = crate::contained_process::spawn_contained(&node, &["-e".into(), "setInterval(()=>{},1000)".into()], root.path(), &env).unwrap();
    let (authority,reservation,permit,mut request) = fixture_with_owner(&root.path().join("provider"), Some(sidecar.identity()));
    let ready = root.path().join("output-ready");
    request.args = vec!["-e".into(), format!("process.stdout.write('A');require('node:fs').writeFileSync({},'ready');process.stdout.write(Buffer.alloc(128*1024,65));setInterval(()=>{{}},1000)", serde_json::to_string(&ready.to_string_lossy()).unwrap())];
    let spawned = authority.spawn_backend_process(&request);
    assert_eq!(spawned["ok"], true);
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while !ready.exists() && std::time::Instant::now() < deadline { std::thread::sleep(Duration::from_millis(5)); }
    assert!(ready.exists(), "the provider never wrote its ready file: {}", child_story(&authority, &request, &permit, &spawned));
    assert_eq!(authority.backend_power_activity().active_task_count, 1);
    assert_eq!(authority.retire_backend_generation("generation-a")["ok"], true);
    assert_eq!(authority.backend_power_activity().active_task_count, 1);
    let receipt = sidecar.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
    assert_eq!(authority.record_backend_containment(&receipt)["ok"], true);
    assert_eq!(authority.backend_power_activity().active_task_count, 0);
    assert_eq!(authority.read_activity().unwrap()["activeTaskCount"], 1, "journal settlement remains required for restart");
    assert_eq!(authority.register_backend_generation("generation-b")["ok"], true);
    let OperationCommand::Reserve { scope } = reservation.command else { unreachable!() };
    let mut settlement = super::super::update_backend_operations::ContainedSettlementRequest {
        generation: "generation-b".into(), target_generation: "generation-a".into(), operation_id: reservation.operation_id,
        run_id: "run".into(), journal_log_id: "journal".into(), scope,
        terminal_sequence: 2, committed_event_count: 2, terminal_event_sha256: "a".repeat(64),
        committed_head_mac: "b".repeat(64), projection_message_sha256: "c".repeat(64), cleanup_readback_sha256: "d".repeat(64),
    };
    let process = authority.activity.lock().unwrap().backend.contained_settlement_process(&settlement).unwrap().unwrap();
    assert!(!process.output_complete(), "old runtime never consumed its pipe EOF");
    assert_eq!(authority.activity.lock().unwrap().backend.settle_contained(&settlement).0["error"],
        "backend_recovery_native_process_pending", "the old settlement-only path cannot finish abandoned pipes");
    let mut foreign = settlement.clone(); foreign.scope.user_id = "foreign".into();
    assert_eq!(authority.settle_contained_backend_operation(&foreign)["error"], "backend_recovery_binding_mismatch");
    assert!(!process.output_complete(), "foreign settlement cannot discard output");
    let stale = authority.settle_contained_with_output_drain(&settlement, |process| {
        assert!(authority.activity.try_lock().is_ok(), "drain cannot hold admission");
        assert_eq!(authority.register_backend_generation("generation-c")["ok"], true);
        process.drain_retired_output(Duration::from_secs(2))
    });
    assert_eq!(stale["error"], "backend_generation_stale");
    assert_eq!(authority.read_activity().unwrap()["activeTaskCount"], 1);
    settlement.generation = "generation-c".into();
    let settled = authority.settle_contained_backend_operation(&settlement);
    assert_eq!(settled["ok"], true, "{settled}");
    assert_eq!(settled["discardedRetiredOutput"], true);
    assert!(process.physical_settled());
    assert_eq!(authority.read_activity().unwrap()["activeTaskCount"], 0);
    assert_eq!(authority.settle_contained_backend_operation(&settlement), settled);
}

#[test]
fn u05_suspended_creation_serializes_release_freeze_generation_change_and_cancel(){
    for transition in ["release","freeze","generation","cancel"] {
        let root=tempfile::tempdir().unwrap();let marker=root.path().join("executed");
        let (authority,reserve,permit,request)=fixture(&marker);
        let barrier=Arc::new(Barrier::new(2));let barrier_worker=barrier.clone();let (sender,receiver)=std::sync::mpsc::channel();
        let worker_authority=authority.clone();let worker_request=request.clone();
        let worker=std::thread::spawn(move||worker_authority.spawn_backend_process_with(&worker_request,|cancel|{
            let piped=crate::contained_process::create_contained_suspended_piped(std::path::Path::new(&worker_request.executable),&worker_request.args,std::path::Path::new(&worker_request.cwd),&worker_request.env).map_err(|error|error.to_string())?;
            sender.send(()).unwrap();barrier_worker.wait();Ok(BackendOwnedProcess::new(piped,cancel))
        }));
        receiver.recv_timeout(Duration::from_secs(5)).unwrap();assert!(!marker.exists());
        assert_eq!(authority.read_activity().unwrap()["activeTaskCount"],1);
        // A read and each transition must be able to take activity while the OS
        // creation worker is deliberately paused with its owned child suspended.
        match transition {
            "release"=>{
                for (sequence,phase) in [(3,OperationPhase::Persisting),(4,OperationPhase::Releasing)]{
                    assert_eq!(authority.apply_backend_operation(&OperationRequest {sequence,command:OperationCommand::Phase {permit_nonce:permit.clone(),phase},..reserve.clone()})["ok"],true);
                }
                assert_eq!(authority.apply_backend_operation(&OperationRequest {sequence:5,command:OperationCommand::Release {permit_nonce:permit.clone(),settlement:Settlement::Committed {receipt_sha256:"b".repeat(64)}},..reserve.clone()})["error"],"backend_process_settlement_required");
            },
            "freeze"=>{let epoch=authority.activity.lock().unwrap().epoch;let cut=authority.begin_backend_freeze(epoch).unwrap();assert!(!authority.backend_freeze_drained(&cut));},
            "generation"=>{assert_eq!(authority.register_backend_generation("generation-b")["ok"],true);},
            "cancel"=>{assert_eq!(authority.cancel_backend_process(&NativeCancelRequest {generation:request.generation.clone(),target_generation:request.generation.clone(),operation_id:request.operation_id.clone(),permit_nonce:permit.clone(),process_identity:None,cancel_operation:true})["contained"],false);},
            _=>unreachable!(),
        }
        barrier.wait();let response=worker.join().unwrap();assert_eq!(response["ok"],false);assert_eq!(response["contained"],true);
        assert!(!marker.exists(),"retired/cancelled suspended child never executed: {transition}");
        assert_eq!(authority.read_activity().unwrap()["activeTaskCount"],1,"physical cancellation is not durable settlement");
    }
}

#[test]
fn u05_cancelled_baseline_keeps_the_stopped_child_available_for_settlement() {
    use super::super::agent_turn_custody::{CustodyBinding, CustodyRef};
    use crate::native_composition::agents_owners_write_safety;

    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("executed");
    let (authority, _, permit, mut request) = fixture_with_run(&marker, None, "baseline-stop-native");
    request.agent_turn_custody = Some(CustodyRef {
        turn_id: "baseline-cancel-test".into(),
        ticket: "baseline-cancel-test".into(),
        kind: "fixture".into(),
        binding: CustodyBinding {
            generation: request.generation.clone(),
            operation_id: request.operation_id.clone(),
            run_id: request.run_id.clone(),
            request_sha256: request.request_sha256.clone(),
        },
    });
    assert!(agents_owners_write_safety::capture_for_run(&request.run_id, root.path()));
    let (created, wait_created) = std::sync::mpsc::channel();
    let (proceed, wait_proceed) = std::sync::mpsc::channel();
    let worker_authority = authority.clone();
    let worker_request = request.clone();
    let worker = std::thread::spawn(move || {
        worker_authority.spawn_backend_process_with(&worker_request, |cancel| {
            let piped = crate::contained_process::create_contained_suspended_piped(
                std::path::Path::new(&worker_request.executable),
                &worker_request.args,
                std::path::Path::new(&worker_request.cwd),
                &worker_request.env,
            ).map_err(|error| error.to_string())?;
            created.send(()).unwrap();
            wait_proceed.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(BackendOwnedProcess::new(piped, cancel))
        })
    });
    wait_created.recv_timeout(Duration::from_secs(5)).unwrap();
    let mut stop = NativeCancelRequest {
        generation: request.generation.clone(),
        target_generation: request.generation.clone(),
        operation_id: request.operation_id.clone(),
        permit_nonce: permit.clone(),
        process_identity: None,
        cancel_operation: true,
    };
    assert_eq!(authority.cancel_backend_process(&stop)["pendingCreation"], true);
    proceed.send(()).unwrap();
    let stopped = worker.join().unwrap();
    agents_owners_write_safety::discard_failed_launch(&request.run_id);
    assert_eq!(stopped["error"], "backend_process_creation_retired", "{stopped}");
    assert_eq!(stopped["contained"], true, "{stopped}");
    assert!(!marker.exists(), "the suspended process wrote after Stop");

    let process_identity = serde_json::from_value(stopped["processIdentity"].clone()).unwrap();
    stop.process_identity = Some(process_identity);
    stop.cancel_operation = false;
    let stopped_again = authority.cancel_backend_process(&stop);
    assert_eq!(stopped_again["contained"], true, "{stopped_again}");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    for sequence in 0.. {
        let output = authority.backend_process_io(&NativeIoRequest {
            generation: request.generation.clone(),
            operation_id: request.operation_id.clone(),
            permit_nonce: permit.clone(),
            process_identity,
            sequence,
            command: NativeIoCommand::Poll { wait_ms: 100 },
            lane: NativeIoLane::Output,
        });
        assert_eq!(output["ok"], true, "{output}");
        if output["contained"] == true && output["outputComplete"] == true {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{output}");
    }
}

#[test]
fn u05_foreground_stop_does_not_wait_for_pending_git() {
    use super::super::agent_turn_custody::{CustodyBinding, CustodyRef};
    use crate::native_composition::agents_owners_write_safety;
    use std::sync::{atomic::{AtomicBool, Ordering}, mpsc};

    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("executed");
    let (authority, _, _, mut request) = fixture_with_run(&marker, None, "baseline-stop-foreground");
    request.agent_turn_custody = Some(CustodyRef {
        turn_id: "baseline-foreground-test".into(),
        ticket: "baseline-foreground-test".into(),
        kind: "fixture".into(),
        binding: CustodyBinding {
            generation: request.generation.clone(),
            operation_id: request.operation_id.clone(),
            run_id: request.run_id.clone(),
            request_sha256: request.request_sha256.clone(),
        },
    });
    let (release_capture, holding_capture) = mpsc::channel();
    agents_owners_write_safety::hold_for_test(&request.run_id, holding_capture);
    let foreground_stop = Arc::new(AtomicBool::new(false));
    let observed_stop = foreground_stop.clone();
    let (created, wait_created) = mpsc::channel();
    let (finish, wait_finish) = mpsc::channel();
    let worker_request = request.clone();
    let worker = std::thread::spawn(move || {
        let reply = authority.spawn_backend_process_with_custody(
            &worker_request,
            || observed_stop.load(Ordering::Acquire),
            |cancel| {
                let piped = crate::contained_process::create_contained_suspended_piped(
                    std::path::Path::new(&worker_request.executable),
                    &worker_request.args,
                    std::path::Path::new(&worker_request.cwd),
                    &worker_request.env,
                ).map_err(|error| error.to_string())?;
                created.send(()).unwrap();
                Ok(agent_turn_custody_control::TurnNativeCreation {
                    process: BackendOwnedProcess::new(piped, cancel), custody: None, lease: None,
                })
            },
        );
        let _ = finish.send(reply);
    });
    wait_created.recv_timeout(Duration::from_secs(5)).unwrap();
    foreground_stop.store(true, Ordering::Release);
    let before_capture_completed = wait_finish.recv_timeout(Duration::from_secs(2));
    let _ = release_capture.send(());
    worker.join().unwrap();
    agents_owners_write_safety::discard_failed_launch(&request.run_id);
    let response = before_capture_completed.expect("foreground Stop must settle before Git completes");
    assert_eq!(response["error"], "backend_process_creation_retired", "{response}");
    assert_eq!(response["contained"], true, "{response}");
    assert!(!marker.exists(), "the suspended process wrote after foreground Stop");
}

#[test]
fn u05_duplicate_native_spawn_is_one_owned_child_and_exact_stop_waits_for_empty(){
    let root=tempfile::tempdir().unwrap();let marker=root.path().join("executed");let (authority,_,permit,request)=fixture(&marker);
    let response=authority.spawn_backend_process(&request);assert_eq!(response["ok"],true);
    assert_eq!(authority.spawn_backend_process(&request),response);
    let mut conflict=request.clone();conflict.args.push("foreign".into());assert_eq!(authority.spawn_backend_process(&conflict)["error"],"backend_process_replay_conflict");
    let deadline=std::time::Instant::now()+Duration::from_secs(5);while !marker.exists(){assert!(std::time::Instant::now()<deadline,"the child never wrote its marker: {}",child_story(&authority,&request,&permit,&response));std::thread::sleep(Duration::from_millis(5));}
    assert_eq!(std::fs::read_to_string(&marker).unwrap(),"executed\n");
    let identity=uuid::Uuid::parse_str(response["processIdentity"].as_str().unwrap()).unwrap();
    let stop=NativeCancelRequest {generation:request.generation.clone(),target_generation:request.generation.clone(),operation_id:request.operation_id.clone(),permit_nonce:permit.clone(),process_identity:Some(identity),cancel_operation:false};
    assert_eq!(authority.cancel_backend_process(&stop)["contained"],true);assert_eq!(authority.cancel_backend_process(&stop)["contained"],true);
    let mut sequence=0;
    loop {let io=NativeIoRequest {generation:request.generation.clone(),operation_id:request.operation_id.clone(),permit_nonce:permit.clone(),process_identity:identity,sequence,command:NativeIoCommand::Poll{wait_ms:0},lane:Default::default()};
        let response=authority.backend_process_io(&io);assert_eq!(authority.backend_process_io(&io),response);if response["outputComplete"]==true{break;}sequence+=1;assert!(std::time::Instant::now()<deadline);std::thread::sleep(Duration::from_millis(5));}
    // Stopping one physical attempt does not revoke the run's nonce: a native
    // approval/question continuation can start another owned attempt.
    let mut continuation=request.clone();continuation.attempt_id=uuid::Uuid::new_v4();let next=authority.spawn_backend_process(&continuation);assert_eq!(next["ok"],true);
    let mut stop=stop;stop.process_identity=Some(uuid::Uuid::parse_str(next["processIdentity"].as_str().unwrap()).unwrap());
    assert_eq!(authority.cancel_backend_process(&stop)["contained"],true);
}

#[test]
fn u05_native_refusal_poll_activity_and_replayed_receipts_never_publish_secret_launch_data(){
    let root=tempfile::tempdir().unwrap();let marker=root.path().join("executed");let (authority,_,permit,mut request)=fixture(&marker);
    let canary=format!("synthetic-secret-{}",uuid::Uuid::new_v4());request.env.insert("U05_PROVIDER_TOKEN".into(),canary.clone());request.args.push(canary.clone());
    let profile=root.path().join("selected-profile").to_string_lossy().into_owned();request.env.insert("CODEX_HOME".into(),profile.clone());
    request.args[1]=format!("if(process.env.CODEX_HOME!=={}||process.env.U05_PROVIDER_TOKEN!=={})process.exit(41);{}",serde_json::to_string(&profile).unwrap(),serde_json::to_string(&canary).unwrap(),request.args[1]);
    let safe=|value:&Value|assert!(!serde_json::to_string(value).unwrap().contains(&canary));
    let mut refused=request.clone();refused.cwd="relative".into();safe(&authority.spawn_backend_process(&refused));safe(&authority.read_activity().unwrap());
    let spawned=authority.spawn_backend_process(&request);assert_eq!(spawned["ok"],true);safe(&spawned);safe(&authority.spawn_backend_process(&request));safe(&authority.read_activity().unwrap());
    let execution_deadline=std::time::Instant::now()+Duration::from_secs(5);while !marker.exists(){assert!(std::time::Instant::now()<execution_deadline,"explicit profile/environment was not honored (exit 41 means a variable was missing): {}",child_story(&authority,&request,&permit,&spawned));std::thread::sleep(Duration::from_millis(5));}
    let identity=uuid::Uuid::parse_str(spawned["processIdentity"].as_str().unwrap()).unwrap();
    let stop=authority.cancel_backend_process(&NativeCancelRequest {generation:request.generation.clone(),target_generation:request.generation.clone(),operation_id:request.operation_id.clone(),permit_nonce:permit.clone(),process_identity:Some(identity),cancel_operation:true});safe(&stop);assert_eq!(stop["contained"],true);
    let deadline=std::time::Instant::now()+Duration::from_secs(5);let mut sequence=0;
    loop{let io=NativeIoRequest {generation:request.generation.clone(),operation_id:request.operation_id.clone(),permit_nonce:permit.clone(),process_identity:identity,sequence,command:NativeIoCommand::Poll{wait_ms:0},lane:Default::default()};
        let response=authority.backend_process_io(&io);safe(&response);safe(&authority.backend_process_io(&io));if response["outputComplete"]==true{break;}sequence+=1;assert!(std::time::Instant::now()<deadline);std::thread::sleep(Duration::from_millis(5));}
}

/// #81: a Claude run that kept its process (F3) settles its journal like any
/// run; only the idle process lives on. Built here as that run is: a live owned
/// child, the run's phases to Releasing, then its verified settlement.
fn parked_fixture(root:&std::path::Path)->(Arc<UpdateAuthorityImpl>,super::super::update_backend_operations::ContainedSettlementRequest,NativeIoRequest){
    let (authority,reserve,permit,request)=fixture(&root.join("executed"));
    let spawned=authority.spawn_backend_process(&request);assert_eq!(spawned["ok"],true,"{spawned}");
    for (sequence,phase) in [(3,OperationPhase::Persisting),(4,OperationPhase::Releasing)]{
        assert_eq!(authority.apply_backend_operation(&OperationRequest {sequence,command:OperationCommand::Phase {permit_nonce:permit.clone(),phase},..reserve.clone()})["ok"],true);
    }
    let OperationCommand::Reserve { scope } = reserve.command.clone() else { unreachable!() };
    let settlement=super::super::update_backend_operations::ContainedSettlementRequest {generation:"generation-a".into(),target_generation:"generation-a".into(),operation_id:reserve.operation_id.clone(),
        run_id:"run".into(),journal_log_id:"journal".into(),scope,terminal_sequence:2,committed_event_count:2,terminal_event_sha256:"a".repeat(64),
        committed_head_mac:"b".repeat(64),projection_message_sha256:"c".repeat(64),cleanup_readback_sha256:"d".repeat(64)};
    let identity=uuid::Uuid::parse_str(spawned["processIdentity"].as_str().unwrap()).unwrap();
    let io=NativeIoRequest {generation:request.generation,operation_id:request.operation_id,permit_nonce:permit,process_identity:identity,sequence:0,command:NativeIoCommand::Poll{wait_ms:0},lane:Default::default()};
    (authority,settlement,io)
}

#[test]
fn u05_parked_run_keeps_nothing_awake_and_releases_when_its_kept_process_closes(){
    let root=tempfile::tempdir().unwrap();let (authority,settlement,io)=parked_fixture(root.path());
    assert_eq!(authority.backend_power_activity().active_task_count,1);
    let parked=authority.settle_current_backend_operation(&settlement);
    assert_eq!(parked["ok"],true,"{parked}");assert_eq!(parked["phase"],"parked");
    assert_eq!(authority.settle_current_backend_operation(&settlement),parked,"the same settlement parks again, nothing more");
    assert_eq!(authority.backend_power_activity().active_task_count,0,"an idle kept process keeps nothing awake");
    assert_eq!(authority.read_activity().unwrap()["activeTaskCount"],0,"nor holds a restart");
    {let state=authority.activity.lock().unwrap();assert_eq!(state.backend.outstanding(),0);assert!(!state.backend.has_unknown());}
    let mut write=io.clone();write.command=NativeIoCommand::Write{data_base64:"aGkK".into()};
    assert_eq!(authority.backend_process_io(&write)["ok"],true,"a later turn still writes into the kept process");
    let stop=NativeCancelRequest {generation:io.generation.clone(),target_generation:io.generation.clone(),operation_id:io.operation_id.clone(),permit_nonce:io.permit_nonce.clone(),process_identity:Some(io.process_identity),cancel_operation:false};
    assert_eq!(authority.cancel_backend_process(&stop)["contained"],true);
    let deadline=std::time::Instant::now()+Duration::from_secs(5);let mut poll=io;poll.sequence=1;
    while authority.backend_process_io(&poll)["outputComplete"]!=true {assert!(std::time::Instant::now()<deadline);poll.sequence+=1;std::thread::sleep(Duration::from_millis(5));}
    let released=authority.settle_current_backend_operation(&settlement);
    assert_eq!(released["ok"],true,"{released}");assert_eq!(released["phase"],"released","the run's close settles it with the evidence it parked with");
    assert!(authority.activity.lock().unwrap().backend.records.is_empty());
    assert_eq!(authority.settle_current_backend_operation(&settlement),released);
}

#[test]
fn u05_parked_run_never_blocks_a_replacement_sidecar_or_an_update_freeze(){
    let root=tempfile::tempdir().unwrap();let (authority,settlement,_)=parked_fixture(root.path());
    assert_eq!(authority.settle_current_backend_operation(&settlement)["phase"],"parked");
    assert_eq!(authority.retire_backend_generation("generation-a")["ok"],true);
    assert_eq!(authority.register_backend_generation("generation-b")["ok"],true);
    {let state=authority.activity.lock().unwrap();
        assert!(!state.backend.has_unknown(),"a settled run is nothing to reconcile");
        assert!(state.backend.records.is_empty(),"the replaced sidecar's kept process was ended and its settled run released");}
    let OperationCommand::Reserve { scope } = settlement_scope_reserve(&settlement) else { unreachable!() };
    let fresh=OperationRequest {protocol_version:1,generation:"generation-b".into(),operation_id:"next-operation".into(),sequence:0,command:OperationCommand::Reserve {scope}};
    assert_eq!(authority.apply_backend_operation(&fresh)["ok"],true,"new runs are admitted at once");

    let root=tempfile::tempdir().unwrap();let (authority,settlement,io)=parked_fixture(root.path());
    assert_eq!(authority.settle_current_backend_operation(&settlement)["phase"],"parked");
    let epoch=authority.activity.lock().unwrap().epoch;let cut=authority.begin_backend_freeze(epoch).unwrap();
    authority.seal_backend_freeze(&cut,Duration::from_secs(10)).unwrap();
    assert!(authority.activity.lock().unwrap().backend.records.is_empty(),"the update ended the kept process, like a Stop, before it sealed");
    let mut poll=io;poll.sequence=0;assert_eq!(authority.backend_process_io(&poll)["error"],"backend_operation_missing");
    assert_eq!(authority.settle_current_backend_operation(&settlement)["phase"],"released","the run's own late settlement replays");
}

fn settlement_scope_reserve(settlement:&super::super::update_backend_operations::ContainedSettlementRequest)->OperationCommand{
    let mut scope=settlement.scope.clone();scope.admission_request_id="next-admission".into();OperationCommand::Reserve {scope}
}

#[test]
fn the_gate_refuses_a_hidden_drive_record_and_admits_the_request_that_leaves_it_out() {
    use super::super::update_backend_operations::NativeSpawnBegin;
    let root = tempfile::tempdir().unwrap();
    let (authority, _, _, request) = fixture(&root.path().join("unused"));
    // The environment of an app opened from the Start menu, as Rust lists it.
    let mut raw = request.clone();
    raw.env.insert("=::".into(), "::/".into());
    let refused = authority.activity.lock().unwrap().backend.begin_native_spawn(&raw, false).err().expect("the gate stays strict");
    assert_eq!(refused["error"], "backend_process_launch_invalid");
    let mut command = std::process::Command::new(&raw.executable);
    command.env_clear().envs(&raw.env);
    let mut admitted = request;
    admitted.env = super::fn3::spawn_environment(&command).unwrap();
    assert!(matches!(authority.activity.lock().unwrap().backend.begin_native_spawn(&admitted, false), Ok(NativeSpawnBegin::Create(_))));
}

#[test]
fn u05_pending_git_capture_does_not_hold_workspace_custody() {
    use crate::native_composition::agents_owners_write_safety as safety;
    use std::sync::{atomic::{AtomicBool, Ordering}, mpsc};
    use std::time::Instant;

    let evidence_root = std::env::var_os("FN3_TEST_ROOT").expect("explicit E: fixture root");
    let root = tempfile::tempdir_in(evidence_root).unwrap();
    let workspace = root.path().join("workspace");
    let other_workspace = root.path().join("other-workspace");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::create_dir(&other_workspace).unwrap();
    let profile = root.path().join("profile");
    let authority = Arc::new(UpdateAuthorityImpl::new(UpdateConfig {
        proxy_origin: String::new(),
        user_data_path: profile.clone(),
        current_version: "fixture".into(),
        handoff: None,
    }));
    authority.set_activity(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(authority.register_backend_generation("generation-a")["ok"], true);
    let node = std::env::var_os("FN3_TEST_NODE").expect("explicit E: fixture Node");
    let prepare = |name: &str, folder: &std::path::Path, scope_id: &str| {
        let scope = OperationScope {
            tenant_id: "tenant".into(),
            user_id: "user".into(),
            workspace_id: scope_id.into(),
            conversation_id: format!("conversation-{name}"),
            origin: OperationOrigin::Studio,
            admission_request_id: format!("fresh-custody-admission-{name}"),
            request_sha256: "a".repeat(64),
        };
        let run_id = format!("fresh-custody-run-{name}");
        let reserve = OperationRequest {
            protocol_version: 1,
            generation: "generation-a".into(),
            operation_id: format!("fresh-custody-operation-{name}"),
            sequence: 0,
            command: OperationCommand::ReserveRun {
                scope,
                run_id: run_id.clone(),
                journal_log_id: "custody-lock-witness-journal".into(),
            },
        };
        let permit = authority.apply_backend_operation(&reserve)["permitNonce"].as_str().unwrap().to_owned();
        assert_eq!(authority.apply_backend_operation(&OperationRequest {
            sequence: 1,
            command: OperationCommand::Phase { permit_nonce: permit.clone(), phase: OperationPhase::Executing },
            ..reserve.clone()
        })["ok"], true);
        agent_turn_custody_control::PrepareRequest {
            generation: reserve.generation,
            operation_id: reserve.operation_id,
            permit_nonce: permit,
            run_id,
            request_sha256: "a".repeat(64),
            workspace_root: folder.to_path_buf(),
            turn_id: format!("fresh-custody-turn-{name}"),
            owner_pid: std::process::id(),
        }
    };
    let launch = |prepared: &agent_turn_custody_control::PrepareRequest, custody: Value, marker: &std::path::Path| {
        assert_eq!(custody["ok"], true, "{custody}");
        NativeSpawnRequest {
            custody_root: None,
            agent_turn_custody: Some(serde_json::from_value(custody["custody"].clone()).unwrap()),
            agent_turn_owner_pid: Some(std::process::id()),
            generation: prepared.generation.clone(),
            operation_id: prepared.operation_id.clone(),
            permit_nonce: prepared.permit_nonce.clone(),
            run_id: prepared.run_id.clone(),
            request_sha256: prepared.request_sha256.clone(),
            attempt_id: uuid::Uuid::new_v4(),
            executable: node.to_string_lossy().into(),
            args: vec!["-e".into(), format!(
                "require('node:fs').writeFileSync({},'executed')",
                serde_json::to_string(&marker.to_string_lossy()).unwrap(),
            )],
            cwd: prepared.workspace_root.to_string_lossy().into(),
            env: crate::contained_process::test_child_environment(),
        }
    };

    let first = prepare("first", &workspace, "workspace");
    let second = prepare("second", &workspace, "workspace");
    let other = prepare("other", &other_workspace, "other-workspace");
    let first_marker = workspace.join("first-executed");
    let first_request = launch(&first, authority.prepare_turn_custody(&first), &first_marker);
    let (release_capture, holding_capture) = mpsc::channel();
    safety::hold_for_test_for(&first_request.run_id, holding_capture, Duration::from_secs(30));
    let stop = Arc::new(AtomicBool::new(false));
    let first_stop = stop.clone();
    let spawn_held = |request: NativeSpawnRequest, stop: Arc<AtomicBool>| {
        let authority = authority.clone();
        let (staged, staged_seen) = mpsc::channel();
        let (result, done) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let reply = authority.spawn_backend_process_with_custody(
                &request,
                || stop.load(Ordering::Acquire),
                |cancel| {
                    let creation = authority.create_turn_owned_process(&request, cancel)?;
                    assert!(creation.process.is_suspended());
                    assert!(creation.custody.is_some());
                    assert!(creation.lease.is_none());
                    staged.send(()).unwrap();
                    Ok(creation)
                },
            );
            result.send(reply).unwrap();
        });
        staged_seen.recv_timeout(Duration::from_secs(8)).expect("child physically suspended");
        (worker, done)
    };
    let (first_worker, first_done) = spawn_held(first_request, first_stop);

    let second_authority = authority.clone();
    let (second_result, second_done) = mpsc::channel();
    let second_worker = std::thread::spawn(move || {
        let started = Instant::now();
        let reply = second_authority.prepare_turn_custody(&second);
        second_result.send((second, started.elapsed(), reply)).unwrap();
    });
    let outside_start = Instant::now();
    let outside = authority.prepare_turn_custody(&other);
    let outside_elapsed = outside_start.elapsed();

    let (second, second_elapsed, ready) = second_done.recv_timeout(Duration::from_secs(20)).unwrap();
    let second_marker = workspace.join("second-executed");
    let peer_receipt = if ready["ok"] == true {
        let peer = launch(&second, ready.clone(), &second_marker);
        Some(authority.spawn_backend_process(&peer))
    } else {
        None
    };
    let finish_by = Instant::now() + Duration::from_secs(5);
    while peer_receipt.is_some() && !second_marker.exists() && Instant::now() < finish_by {
        std::thread::sleep(Duration::from_millis(20));
    }
    let peer_executed_before_stop = second_marker.exists();
    let first_still_pending = first_done.try_recv().is_err();
    let first_executed_before_stop = first_marker.exists();
    stop.store(true, Ordering::Release);
    let first_stopped = first_done.recv_timeout(Duration::from_secs(4));
    let retry_started = Instant::now();
    let retry = authority.prepare_turn_custody(&second);
    let retry_elapsed = retry_started.elapsed();
    let _ = release_capture.send(());
    first_worker.join().unwrap();
    second_worker.join().unwrap();
    safety::discard_failed_launch(&first.run_id);

    let first_stopped = first_stopped.expect("foreground Stop must settle before Git releases");
    assert_eq!(outside["ok"], true, "{outside}");
    assert!(outside_elapsed < Duration::from_secs(3), "unrelated workspace must not wait: {outside_elapsed:?}");
    assert!(first_still_pending && !first_executed_before_stop);
    assert_eq!(ready["ok"], true, "peer was blocked for {second_elapsed:?}: {ready}");
    assert!(second_elapsed < Duration::from_secs(3), "unrelated turn waited on Git: {second_elapsed:?}");
    let peer_receipt = peer_receipt.expect("peer must be able to launch while first capture is pending");
    assert_eq!(peer_receipt["ok"], true, "{peer_receipt}");
    assert!(peer_receipt["agentTurnCustody"].is_object(), "peer must launch captured");
    assert!(peer_executed_before_stop, "peer must execute before first capture is released");
    assert_eq!(first_stopped["error"], "backend_process_creation_retired", "{first_stopped}");
    assert_eq!(first_stopped["contained"], true, "{first_stopped}");
    assert!(!first_marker.exists(), "canceled suspended child must never execute");
    assert_eq!(retry["ok"], true, "{retry}");
    assert!(retry_elapsed < Duration::from_secs(3), "released lock must no longer stall peer: {retry_elapsed:?}");

    assert_eq!(std::fs::read_to_string(second_marker).unwrap(), "executed");

    // Live app proof cannot claim closure while this native creation is
    // pending. If a durable close has won by the time arming starts, the
    // exact receipt still refuses both resume and an uncaptured retry.
    use super::super::agent_turn_custody::{CustodyRef, CustodyStore};
    let sealed = prepare("sealed", &workspace, "workspace");
    let sealed_marker = workspace.join("sealed-executed");
    let sealed_request = launch(&sealed, authority.prepare_turn_custody(&sealed), &sealed_marker);
    let sealed_reference: CustodyRef = sealed_request.agent_turn_custody.clone().unwrap();
    let (release_sealed, holding_sealed) = mpsc::channel();
    safety::hold_for_test_for(&sealed.run_id, holding_sealed, Duration::from_secs(30));
    let (sealed_worker, sealed_done) = spawn_held(sealed_request, Arc::new(AtomicBool::new(false)));
    let live_proof = authority.prove_turn_custody(&agent_turn_custody_control::ProveRequest {
        workspace_root: workspace.clone(),
        turn_id: sealed_reference.turn_id.clone(),
        binding: sealed_reference.binding.clone(),
        seal_current: true,
        permit_nonce: Some(sealed.permit_nonce.clone()),
    });
    let store = CustodyStore::open(&profile, &workspace).unwrap();
    let definitive_close = store.prove(&sealed_reference.turn_id, &sealed_reference.binding, |_, _| {
        panic!("no executable attempt should be armed during the baseline wait")
    }).unwrap();
    let _ = release_sealed.send(());
    let refused = sealed_done.recv_timeout(Duration::from_secs(5)).unwrap();
    sealed_worker.join().unwrap();
    safety::discard_failed_launch(&sealed.run_id);
    assert_eq!(live_proof["error"], "turn_custody_producer_active", "{live_proof}");
    assert!(definitive_close.attempts.is_empty());
    assert_eq!(refused["error"], "backend_process_creation_failed", "{refused}");
    assert_eq!(refused["reason"], "turn_custody_closed", "{refused}");
    assert!(!sealed_marker.exists(), "proof-sealed child must not execute or retry");
    assert_eq!(store.read(&sealed_reference.turn_id).unwrap().phase, "closed");

    println!(
        "same_workspace_ms={} other_workspace_ms={} first_executed={} peer_captured_and_executed_during_hold=true sealed_child_executed={}",
        second_elapsed.as_millis(), outside_elapsed.as_millis(), first_marker.exists(), sealed_marker.exists(),
    );
}
