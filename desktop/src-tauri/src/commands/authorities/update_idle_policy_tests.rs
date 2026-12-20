use super::*;

pub(super) struct ActualUpdateAdapter<'a>(pub(super) &'a UpdateAuthorityImpl);
impl crate::commands::update::UpdateAuthority for ActualUpdateAdapter<'_> {
    fn invoke(&self, path: &str, request: &Value) -> Value { self.0.invoke(path, request) }
}

fn quiet() -> Value { json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}) }
fn queue_reservation() -> super::super::super::update_backend_operations::OperationRequest {
    use super::super::super::update_backend_operations::*;
    OperationRequest { protocol_version:1, generation:"generation-a".into(), operation_id:"queue-op-a".into(), sequence:0,
        command:OperationCommand::Reserve { scope:OperationScope {tenant_id:"tenant-a".into(), user_id:"user-a".into(), workspace_id:"workspace-a".into(), conversation_id:"conversation-a".into(), origin:OperationOrigin::Queue, admission_request_id:"admission-queue-a".into(), request_sha256:"a".repeat(64)} } }
}

#[test]
fn r2_global_unknown_busy_and_invalid_never_reach_handoff() {
    for census in [json!(null), json!({}), { let mut v=idle_global_fixture();v["status"]=json!("busy");v["runnableQueues"]=json!(1);v }, {let mut v=idle_global_fixture();v["status"]=json!("unknown");v["pausedQueues"]=json!(1);v}] {
        let root=tempdir().unwrap(); let (authority,reached)=counting_handoff_authority(root.path());authority.set_activity(quiet());
        authority.set_global_idle_observer(std::sync::Arc::new(move||Ok(census.clone())));
        assert_eq!(authority.invoke("updates.installAndRestart",&json!({"version":"0.2.0"}))["ok"],json!(false));assert_eq!(handoffs(&reached),0);assert!(!authority.activity.lock().unwrap().quiescing);
    }
}

#[test]
fn r2_final_census_busy_releases_own_cut_without_installing() {
    let root=tempdir().unwrap();let (authority,reached)=counting_handoff_authority(root.path());authority.set_activity(quiet());
    let calls=std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));let c=calls.clone();
    authority.set_global_idle_observer(std::sync::Arc::new(move||{let mut v=idle_global_fixture();if c.fetch_add(1,std::sync::atomic::Ordering::SeqCst)>0 {v["status"]=json!("busy");v["runnableQueues"]=json!(1);}Ok(v)}));
    assert_eq!(authority.invoke("updates.installAndRestart",&json!({"version":"0.2.0"}))["error"],json!(idle::BUSY));assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst),2);assert_eq!(handoffs(&reached),0);assert!(!authority.activity.lock().unwrap().quiescing);
}

#[test]
fn r2_preexisting_queue_reservation_blocks_before_global_census() {
    let root=tempdir().unwrap();let (authority,reached)=counting_handoff_authority(root.path());authority.set_activity(quiet());authority.register_backend_generation("generation-a");
    assert_eq!(authority.apply_backend_operation(&queue_reservation())["ok"],json!(true));
    authority.set_global_idle_observer(std::sync::Arc::new(||panic!("native publication still outstanding")));
    assert_eq!(authority.invoke("updates.installAndRestart",&json!({"version":"0.2.0"}))["error"],json!(idle::BUSY));assert_eq!(handoffs(&reached),0);
}

#[test]
fn r2_queue_reservation_is_refused_inside_final_global_census_cut() {
    let root=tempdir().unwrap();let (base,reached)=counting_handoff_authority(root.path());let authority=std::sync::Arc::new(base);authority.set_activity(quiet());authority.register_backend_generation("generation-a");
    let weak=std::sync::Arc::downgrade(&authority);let calls=std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));let c=calls.clone();
    authority.set_global_idle_observer(std::sync::Arc::new(move||{if c.fetch_add(1,std::sync::atomic::Ordering::SeqCst)>0 {let result=weak.upgrade().unwrap().apply_backend_operation(&queue_reservation());assert_eq!(result["ok"],json!(false));assert_eq!(result["error"],json!("update_restart_quiescing"));}Ok(idle_global_fixture())}));
    assert_eq!(authority.invoke("updates.installAndRestart",&json!({"version":"0.2.0"}))["ok"],json!(true));assert_eq!(handoffs(&reached),1);
}

#[test]
fn r2_closed_census_schema_rejects_forged_idle_and_unsafe_counts() {
    for (field,value) in [("liveWorkers",json!(1)),("unknownWorkers",json!(1)),("runnableQueues",json!(1)),("unknownSources",json!(1)),("liveWorkers",json!(-1)),("liveWorkers",json!(1.5)),("liveWorkers",json!(9007199254740992u64)),("liveWorkers",json!("0")),("extra",json!(0))] {
        let mut census=idle_global_fixture();census[field]=value;assert_eq!(idle::require_idle(&census),Err(idle::UNKNOWN));
    }
    assert_eq!(idle::require_idle(&idle_global_fixture()),Ok(()));
}

#[test]
fn r2_acknowledgement_cannot_install_over_live_work() {
    let root = tempdir().unwrap();
    let (authority, reached) = counting_handoff_authority(root.path());
    authority.set_activity(one_running_agent());
    let observation = authority.invoke("updates.observeRestart", &json!({"version":"0.2.0","rollback":false}))["observation"].clone();
    let answer = authority.invoke("updates.installAndRestart", &json!({"version":"0.2.0","acknowledgement":observation}));
    assert_eq!(answer["ok"], json!(false));
    assert_eq!(handoffs(&reached), 0);
}

#[test]
fn r2_open_installer_is_not_a_busy_or_developer_bypass() {
    let root = tempdir().unwrap();
    let (authority, reached) = counting_handoff_authority(root.path());
    authority.set_activity(one_running_agent());
    for request in [json!({"version":"0.2.0"}), json!({"version":"0.2.0","dev":true,"unsigned":true})] {
        assert_eq!(authority.invoke("updates.openStagedInstaller", &request)["ok"], json!(false));
    }
    assert_eq!(handoffs(&reached), 0);
}

#[test]
fn r2_confirmed_quit_never_arms_an_update_over_live_work() {
    let root = tempdir().unwrap();
    let authority = configured_handoff_authority(root.path());
    authority.set_activity(one_running_agent());
    let answer = authority.arm_install_on_quit_at(&json!({"version":"0.2.0","quitConfirmed":true}), 123, |_,_| Ok(()));
    assert_eq!(answer["ok"], json!(false));
    assert!(authority.quit_install.lock().unwrap().is_none());
}

/// L3b (#171): the native runtime's kept Claude children are live workers in
/// the census, as Node's `countClaudeCliParkedWork` is added to its own.
#[test]
fn native_parked_claude_children_make_an_idle_census_busy() {
    let idle_census = idle_global_fixture();
    assert_eq!(idle::with_native_parked_work(idle_census.clone(), 0), idle_census);
    let busy = idle::with_native_parked_work(idle_census.clone(), 2);
    assert_eq!((busy["status"].as_str(), busy["liveWorkers"].as_u64()), (Some("busy"), Some(2)));
    assert_eq!(idle::global_count(&busy), Ok(2));
    assert_eq!(idle::require_idle(&busy), Err(idle::BUSY));
    let mut queued = idle_census.clone(); queued["status"] = json!("busy"); queued["runnableQueues"] = json!(1);
    assert_eq!(idle::global_count(&idle::with_native_parked_work(queued, 1)), Ok(2));
    let mut unknown = idle_census.clone(); unknown["status"] = json!("unknown"); unknown["unknownSources"] = json!(1);
    assert_eq!(idle::with_native_parked_work(unknown.clone(), 1), unknown, "unknown stays unknown");
    let mut full = idle_census.clone(); full["status"] = json!("busy"); full["liveWorkers"] = json!(9_007_199_254_740_991u64);
    assert_eq!(idle::global_count(&idle::with_native_parked_work(full, 1)), Err(idle::UNKNOWN));
    // An update that waits for a quiet moment waits for them.
    let root=tempdir().unwrap(); let (authority,reached)=counting_handoff_authority(root.path());authority.set_activity(quiet());
    authority.set_global_idle_observer(std::sync::Arc::new(move||Ok(idle::with_native_parked_work(idle_global_fixture(), 1))));
    assert_eq!(authority.invoke("updates.installAndRestart",&json!({"version":"0.2.0"}))["error"],json!(idle::BUSY));assert_eq!(handoffs(&reached),0);
}
