use super::*;
use std::sync::{Arc,atomic::{AtomicUsize,Ordering}};
#[derive(Debug)]
struct Guard(Arc<AtomicUsize>);
impl Drop for Guard {fn drop(&mut self) {self.0.fetch_add(1,Ordering::SeqCst);}}
fn reply()->Reply {Reply {token:"secure-token".into(),binding:json!({"contextWindowTokens":32768}),model_id:"model-a".into(),artifact_sha256:"a".repeat(64),loaded_generation:7}}
#[test]
fn l1_rpc_duplicate_acquire_retains_one_guard_and_release_drops_exactly_once() {
    let drops=Arc::new(AtomicUsize::new(0));let mut registry=Registry::default();
    assert!(matches!(registry.begin("run-a","exact-a",None).unwrap(),Begin::New));
    assert_eq!(registry.begin("run-a","exact-a",None).err().unwrap().code,"round_acquisition_pending");
    registry.publish("run-a","exact-a",Guard(Arc::clone(&drops)),reply()).unwrap();
    assert!(matches!(registry.begin("run-a","exact-a",None).unwrap(),Begin::Existing(value) if value==reply()));
    assert_eq!(registry.begin("run-a","different-artifact",None).err().unwrap().code,"round_acquisition_conflict");
    assert_eq!(drops.load(Ordering::SeqCst),0);
    assert_eq!(registry.release("run-a",Some("wrong-token"),None).err().unwrap().http_status,403);
    assert_eq!(drops.load(Ordering::SeqCst),0);
    drop(registry.release("run-a",Some("secure-token"),None).unwrap());
    drop(registry.release("run-a",Some("secure-token"),None).unwrap());
    assert_eq!(drops.load(Ordering::SeqCst),1);
    assert_eq!(registry.begin("run-a","exact-a",None).err().unwrap().code,"round_acquisition_terminal");
}
#[test]
fn l1_rpc_cancel_before_reply_and_before_request_never_leaks_or_revives_a_claim() {
    let drops=Arc::new(AtomicUsize::new(0));let mut registry=Registry::default();
    registry.begin("run-a","exact-a",None).unwrap();
    drop(registry.release("run-a",None,None).unwrap());
    assert!(registry.publish("run-a","exact-a",Guard(Arc::clone(&drops)),reply()).is_err());
    assert_eq!(drops.load(Ordering::SeqCst),1);
    drop(registry.release("run-b",None,None).unwrap());
    assert!(registry.begin("run-b","exact-b",None).is_err());
    assert_eq!(drops.load(Ordering::SeqCst),1);
}
#[test]
fn l1_rpc_one_model_release_cannot_drop_another_round() {
    let drops=Arc::new(AtomicUsize::new(0));let mut registry=Registry::default();
    for (id,scope) in [("run-a","model-a"),("run-b","model-b")] {
        registry.begin(id,scope,None).unwrap();registry.publish(id,scope,Guard(Arc::clone(&drops)),reply()).unwrap();
    }
    drop(registry.release("run-a",None,None).unwrap());assert_eq!(drops.load(Ordering::SeqCst),1);
    assert!(matches!(registry.begin("run-b","model-b",None).unwrap(),Begin::Existing(_)));
    drop(registry);assert_eq!(drops.load(Ordering::SeqCst),2);
}
#[test]
fn l1_rpc_ids_are_exact_opaque_correlations_and_binding_is_returned_unchanged() {
    for id in ["a".repeat(32),"b".repeat(64),"c44ee47a-b573-415a-a2c2-90ab889a392b".into()] {assert!(acquisition_id(&json!({"acquisitionId":id})).is_ok());}
    for id in ["","model-a","../../profile","A123",&"a".repeat(65)] {assert!(acquisition_id(&json!({"acquisitionId":id})).is_err());}
    assert_eq!(reply().document("run-a")["instanceBinding"],reply().binding);
}

#[test]
fn l1_rpc_release_can_cancel_while_runtime_admission_is_outside_the_transport_lock() {
    let drops=Arc::new(AtomicUsize::new(0));
    let registry=Arc::new(std::sync::Mutex::new(Registry::default()));
    let (started,observe_started)=std::sync::mpsc::channel();
    let (continue_admission,admitted)=std::sync::mpsc::channel();
    let worker_registry=Arc::clone(&registry);let worker_drops=Arc::clone(&drops);
    let worker=std::thread::spawn(move || {
        worker_registry.lock().unwrap().begin("run-a","exact-a",None).unwrap();
        started.send(()).unwrap();admitted.recv().unwrap();
        let result=worker_registry.lock().unwrap().publish("run-a","exact-a",Guard(worker_drops),reply());
        assert!(result.is_err());drop(result);
    });
    observe_started.recv().unwrap();
    drop(registry.lock().unwrap().release("run-a",None,None).unwrap());
    continue_admission.send(()).unwrap();worker.join().unwrap();
    assert_eq!(drops.load(Ordering::SeqCst),1,"cancel drops the late guard exactly once");
}

#[test]
fn l1_rpc_stop_reload_between_admission_and_publication_cannot_borrow_the_new_generation() {
    let epoch=std::cell::Cell::new(1);
    let old_epoch=epoch.get();
    let result=observed_round_generation(
        || {epoch.set(2);json!({"modelReady":true,"tag":"model-a","modelGeneration":9})},
        ||old_epoch==epoch.get(),"model-a");
    assert_eq!(result.err().expect("a ready reloaded model cannot make the old guard valid").code,"local_engine_instance_changed");
    let new_epoch=epoch.get();
    assert_eq!(observed_round_generation(||json!({"modelReady":true,"tag":"model-a","modelGeneration":9}),||new_epoch==epoch.get(),"model-a").unwrap(),9);
}

#[test]
fn l1_rpc_publication_still_requires_ready_exact_model_and_positive_generation() {
    for snapshot in [json!({"modelReady":false,"tag":"model-a","modelGeneration":9}),
        json!({"modelReady":true,"tag":"different-model","modelGeneration":9}),
        json!({"modelReady":true,"tag":"model-a","modelGeneration":0}),
        json!({"modelReady":true,"tag":"model-a"})] {
        assert!(observed_round_generation(||snapshot,||true,"model-a").is_err());
    }
}

// V4-02: owner-death recovery and bounded tombstones.
const OLD:Owner=Owner {pid:4242,started:100};
const NEW:Owner=Owner {pid:4242,started:200}; // same pid, later process: a new owner generation
fn reply_with(token:&str)->Reply {Reply {token:token.into(),..reply()}}
#[test]
fn v4_02_dead_owner_claim_is_recoverable_and_cannot_revive() {
    let drops=Arc::new(AtomicUsize::new(0));
    let registry=std::sync::Mutex::new(Registry::default());
    {
        let mut held=registry.lock().unwrap();
        held.begin(&"a".repeat(32),"exact-a",Some(OLD)).unwrap();
        held.publish(&"a".repeat(32),"exact-a",Guard(Arc::clone(&drops)),reply()).unwrap();
        held.begin(&"c".repeat(32),"exact-a",Some(OLD)).unwrap(); // still pending when the owner dies
        held.begin(&"b".repeat(32),"exact-b",Some(NEW)).unwrap();
        held.publish(&"b".repeat(32),"exact-b",Guard(Arc::clone(&drops)),reply_with("new-token")).unwrap();
    }
    // Undecidable liveness never releases anything.
    assert_eq!(reclaim_dead_owners(&registry,|_|Liveness::Unknown),0);
    assert_eq!(drops.load(Ordering::SeqCst),0);
    assert_eq!(reclaim_dead_owners(&registry,|owner|if owner==OLD {Liveness::Gone} else {Liveness::Alive}),1);
    assert_eq!(drops.load(Ordering::SeqCst),1,"only the dead owner's active guard is dropped");
    let mut held=registry.lock().unwrap();
    assert_eq!(held.begin(&"a".repeat(32),"exact-a",Some(OLD)).err().unwrap().code,"round_acquisition_terminal");
    assert_eq!(held.begin(&"a".repeat(32),"exact-a",Some(NEW)).err().unwrap().code,"round_acquisition_terminal");
    let late=held.publish(&"c".repeat(32),"exact-a",Guard(Arc::clone(&drops)),reply());
    assert!(late.is_err(),"a late admission of the dead owner cannot publish");
    drop(late);
    assert_eq!(drops.load(Ordering::SeqCst),2,"the rejected late guard is dropped by the caller");
    assert!(matches!(held.begin(&"b".repeat(32),"exact-b",Some(NEW)).unwrap(),Begin::Existing(_)),"the live owner's claim is untouched");
    assert_eq!(held.live_owners(),vec![NEW]);
}
#[test]
fn v4_02_stale_owner_generation_cannot_release_or_adopt_a_newer_claim() {
    let drops=Arc::new(AtomicUsize::new(0));let mut registry=Registry::default();
    registry.begin("run-old","exact-a",Some(OLD)).unwrap();
    registry.publish("run-old","exact-a",Guard(Arc::clone(&drops)),reply_with("old-token")).unwrap();
    drop(registry.reclaim_owner(OLD));
    assert_eq!(drops.load(Ordering::SeqCst),1);
    registry.begin("run-new","exact-a",Some(NEW)).unwrap();
    // Tokenless cancel of a pending claim by another owner generation is refused.
    assert_eq!(registry.release("run-new",None,Some(OLD)).err().unwrap().code,"round_owner_mismatch");
    assert_eq!(registry.release("run-new",None,None).err().unwrap().code,"round_owner_mismatch");
    registry.publish("run-new","exact-a",Guard(Arc::clone(&drops)),reply_with("new-token")).unwrap();
    assert_eq!(registry.release("run-new",None,Some(OLD)).err().unwrap().code,"round_owner_mismatch");
    assert_eq!(registry.release("run-new",Some("old-token"),Some(OLD)).err().unwrap().code,"round_lease_token_mismatch");
    assert_eq!(registry.begin("run-new","exact-a",Some(OLD)).err().unwrap().code,"round_acquisition_conflict","a stale owner cannot adopt the reply/token");
    // The stale owner's own late release stays a harmless no-op.
    assert!(registry.release("run-old",Some("old-token"),Some(OLD)).unwrap().is_none());
    assert_eq!(drops.load(Ordering::SeqCst),1,"the newer claim was never dropped");
    drop(registry.release("run-new",Some("new-token"),Some(OLD)).unwrap()); // the token itself is proof
    assert_eq!(drops.load(Ordering::SeqCst),2);
    registry.begin("run-own","exact-a",Some(NEW)).unwrap();
    registry.publish("run-own","exact-a",Guard(Arc::clone(&drops)),reply()).unwrap();
    drop(registry.release("run-own",None,Some(NEW)).unwrap()); // the exact owner may cancel without a token
    assert_eq!(drops.load(Ordering::SeqCst),3);
}
#[test]
fn v4_02_terminal_replay_is_refused_within_the_tombstone_bound() {
    let mut registry:Registry<Guard>=Registry::with_tombstone_cap(3);
    registry.begin("run-1","exact-a",Some(OLD)).unwrap();
    drop(registry.release("run-1",None,Some(OLD)).unwrap());
    drop(registry.release("run-2",None,None).unwrap()); // release before acquire
    drop(registry.reclaim_owner(OLD));
    drop(registry.release("run-3",None,None).unwrap());
    for id in ["run-1","run-2","run-3"] {
        assert_eq!(registry.begin(id,"exact-a",Some(OLD)).err().unwrap().code,"round_acquisition_terminal","{id} replay inside the bound");
    }
    drop(registry.release("run-4",None,None).unwrap());
    assert_eq!(registry.tombstone_count(),3);
    for id in ["run-2","run-3","run-4"] {assert!(registry.begin(id,"exact-a",None).is_err(),"{id} is still retained");}
}
#[test]
fn v4_02_tombstone_count_is_bounded_for_a_long_lived_engine() {
    let drops=Arc::new(AtomicUsize::new(0));let mut registry=Registry::default();
    for round in 0..(TOMBSTONE_CAP*3) {
        let id=format!("{round:032x}");
        if round%2==0 {
            registry.begin(&id,"exact-a",Some(NEW)).unwrap();
            registry.publish(&id,"exact-a",Guard(Arc::clone(&drops)),reply()).unwrap();
            drop(registry.release(&id,Some("secure-token"),Some(NEW)).unwrap());
        } else {
            drop(registry.release(&id,None,None).unwrap());
        }
        assert!(registry.tombstone_count()<=TOMBSTONE_CAP);
    }
    assert_eq!(registry.tombstone_count(),TOMBSTONE_CAP);
    assert_eq!(registry.records.len(),TOMBSTONE_CAP,"no other record survives");
    assert_eq!(registry.tombstones.len(),TOMBSTONE_CAP);
    assert_eq!(drops.load(Ordering::SeqCst),TOMBSTONE_CAP*3/2,"each active guard dropped exactly once");
    let newest=format!("{:032x}",TOMBSTONE_CAP*3-1);
    assert_eq!(registry.begin(&newest,"exact-a",None).err().unwrap().code,"round_acquisition_terminal");
}
#[test]
fn v4_02_owner_pid_is_validated_and_a_gone_owner_cannot_acquire() {
    let running=|_|ProcessProbe::Running(77);
    assert_eq!(request_owner(&json!({}),running).unwrap(),None,"legacy clients keep working");
    assert_eq!(request_owner(&json!({"ownerPid":9}),running).unwrap(),Some(Owner {pid:9,started:77}));
    for bad in [json!("9"),json!(0),json!(-1),json!(1.5),json!(u64::from(u32::MAX)+1),Value::Null] {
        assert_eq!(request_owner(&json!({"ownerPid":bad}),running).err().unwrap().code,"round_owner_invalid");
    }
    assert_eq!(request_owner(&json!({"ownerPid":9}),|_|ProcessProbe::Gone).err().unwrap().code,"round_owner_gone");
    assert_eq!(request_owner(&json!({"ownerPid":9}),|_|ProcessProbe::Unknown).unwrap(),None);
}
#[cfg(windows)]
#[test]
fn v4_02_os_owner_identity_detects_exit_and_pid_reuse() {
    use std::process::{Command,Stdio};
    let ProcessProbe::Running(started)=process_started(std::process::id()) else {panic!("own process must be observable")};
    assert_eq!(owner_liveness(Owner {pid:std::process::id(),started}),Liveness::Alive);
    assert_eq!(owner_liveness(Owner {pid:std::process::id(),started:started+1}),Liveness::Gone,"same pid, other creation time = a different process");
    // A child blocked on stdin is a live owner until its stdin closes.
    let mut child=Command::new("cmd").args(["/D","/C","set /p line="]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let pid=child.id();
    let ProcessProbe::Running(child_started)=process_started(pid) else {let _=child.kill();panic!("a blocked child must be observable")};
    let owner=Owner {pid,started:child_started};
    assert_eq!(owner_liveness(owner),Liveness::Alive);
    drop(child.stdin.take());
    child.wait().unwrap();
    // Our Child handle still keeps the pid object alive: an exited owner is still gone.
    assert_eq!(owner_liveness(owner),Liveness::Gone,"an exited owner is gone even while a handle keeps its pid");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod posix_owner_tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    struct OwnedChild(Child);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn observable_owner(pid: u32) -> Owner {
        let ProcessProbe::Running(started) = process_started(pid) else {
            panic!("a live POSIX owner must have an OS creation identity: {pid}")
        };
        assert!(started > 0);
        Owner { pid, started }
    }

    #[test]
    fn live_owner_is_recorded_and_a_different_generation_cannot_adopt_it() {
        let owner = observable_owner(std::process::id());
        assert_eq!(process_started(owner.pid), ProcessProbe::Running(owner.started));
        assert_eq!(request_owner(&json!({"ownerPid": owner.pid}), process_started).unwrap(), Some(owner));
        assert_eq!(owner_liveness(owner), Liveness::Alive);
        assert_eq!(owner_liveness(Owner { started: owner.started + 1, ..owner }), Liveness::Gone);
        assert_eq!(process_started(0), ProcessProbe::Unknown);
    }

    #[test]
    fn actual_dead_child_owner_is_reclaimed_while_the_live_owners_claim_survives() {
        let mut child = OwnedChild(Command::new("/bin/sh").args(["-c", "read line"])
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
        let child_owner = observable_owner(child.0.id());
        let live_owner = observable_owner(std::process::id());
        let drops = Arc::new(AtomicUsize::new(0));
        let registry = Mutex::new(Registry::default());
        {
            let mut held = registry.lock().unwrap();
            for (id, owner) in [("dead-child", child_owner), ("live-parent", live_owner)] {
                held.begin(id, "exact-model", Some(owner)).unwrap();
                held.publish(id, "exact-model", Guard(Arc::clone(&drops)), reply()).unwrap();
            }
            held.begin("pending-child", "exact-model", Some(child_owner)).unwrap();
            assert_eq!(held.release("dead-child", None, Some(live_owner)).err().unwrap().code, "round_owner_mismatch");
        }
        assert_eq!(reclaim_dead_owners(&registry, owner_liveness), 0);
        assert_eq!(drops.load(Ordering::SeqCst), 0);
        child.0.kill().unwrap();
        // Observe exit without reaping, retaining the PID while testing zombie
        // liveness. Drop always kills/waits if an assertion or timeout fails.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe { libc::waitid(libc::P_PID, child_owner.pid, &mut status,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
            assert_eq!(result, 0);
            if unsafe { status.si_pid() } == child_owner.pid as i32 { break; }
            assert!(Instant::now() < deadline, "owned child did not exit");
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(process_started(child_owner.pid), ProcessProbe::Gone, "a zombie cannot own a claim");
        assert_eq!(reclaim_dead_owners(&registry, owner_liveness), 1);
        assert_eq!(drops.load(Ordering::SeqCst), 1);
        {
            let mut held = registry.lock().unwrap();
            assert_eq!(held.live_owners(), vec![live_owner]);
            for id in ["dead-child", "pending-child"] {
                assert_eq!(held.begin(id, "exact-model", Some(child_owner)).err().unwrap().code, "round_acquisition_terminal");
            }
            assert!(matches!(held.begin("live-parent", "exact-model", Some(live_owner)).unwrap(), Begin::Existing(_)));
        }
        child.0.wait().unwrap();
        assert_eq!(process_started(child_owner.pid), ProcessProbe::Gone);
        assert_eq!(request_owner(&json!({"ownerPid": child_owner.pid}), process_started).err().unwrap().code, "round_owner_gone");
        assert_eq!(reclaim_dead_owners(&registry, owner_liveness), 0, "no second release");
        drop(registry);
        assert_eq!(drops.load(Ordering::SeqCst), 2);
    }
}
