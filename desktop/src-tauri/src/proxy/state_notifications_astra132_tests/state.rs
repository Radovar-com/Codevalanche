use crate::proxy::state_notifications::{StateNotifications, WatchSpec, TREE_EVERY};
use std::{fs, path::PathBuf, sync::atomic::{AtomicUsize, Ordering}, thread, time::{Duration, Instant}};
/// Lets `count` more scans finish; each publishes what it saw before it counts.
fn scans(b: &StateNotifications, count: u64) { assert!(b.wait_scans(count, Duration::from_secs(5)), "the scanner stopped"); }
/// Past one tree period (TREE_EVERY scans of SCAN_MS) plus the scan in flight:
/// a tree walk that would see the change has run and published.
fn past_a_tree_period(b: &StateNotifications) { scans(b, TREE_EVERY + 2) }
static NEXT: AtomicUsize = AtomicUsize::new(0);
struct Fixture(PathBuf);
impl Fixture { fn new() -> Self { let p=std::env::temp_dir().join(format!("astra132-{}-{}",std::process::id(),NEXT.fetch_add(1,Ordering::Relaxed)));fs::create_dir_all(&p).unwrap();Self(p) } }
impl Drop for Fixture { fn drop(&mut self) {let _=fs::remove_dir_all(&self.0);} }
#[test] fn inventory_metadata_does_not_synthesize_a_settings_consent_change() {
    use std::collections::BTreeMap;
    let f=Fixture::new();let signals=f.0.join(".state-notifications");fs::create_dir(&signals).unwrap();
    fs::write(signals.join("producer-health.json"),serde_json::json!({"pid":std::process::id(),"failed":false}).to_string()).unwrap();
    let env=BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),f.0.to_string_lossy().into_owned()),("CODEVALANCHE_WORKSPACE_ROOT".into(),f.0.join("workspaces").to_string_lossy().into_owned()),("CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(),f.0.join("agent").to_string_lossy().into_owned())]);
    let broker=StateNotifications::for_profile(&env,&f.0.join("settings.json")).unwrap();
    let before=broker.versions().unwrap();fs::write(f.0.join("runtime-inventory-cache.json"),b"inventory observation").unwrap();
    past_a_tree_period(&broker);assert_eq!(broker.versions().unwrap(),before,"a metadata refresh is not a settings write");
}
fn await_change(b: &StateNotifications, source: usize, previous: u64) {
    let deadline=Instant::now()+Duration::from_secs(2);
    while Instant::now()<deadline { if b.versions().unwrap()[source]>previous {return;} b.wait_scans(1,deadline.saturating_duration_since(Instant::now())); }
    panic!("source {source} did not change");
}
#[test] fn every_source_observes_create_replace_and_delete_without_reading_node() {
    for source in 0..6 {
        let f=Fixture::new(); let file=f.0.join("state.json");
        let broker=StateNotifications::start(vec![WatchSpec::file(file.clone(),vec![source])]).unwrap();
        let before=broker.versions().unwrap()[source];fs::write(&file,b"first").unwrap();await_change(&broker,source,before);
        let before=broker.versions().unwrap()[source];let tmp=f.0.join("stage");fs::write(&tmp,b"other").unwrap();fs::rename(tmp,&file).unwrap();await_change(&broker,source,before);
        let before=broker.versions().unwrap()[source];fs::remove_file(&file).unwrap();await_change(&broker,source,before);
    }
}
#[test] fn reads_and_temporary_locks_do_not_create_notification_loops() {
    let f=Fixture::new();fs::create_dir(f.0.join(".creator")).unwrap();
    let file=f.0.join(".creator/conversations.json");fs::write(&file,b"[]").unwrap();
    let broker=StateNotifications::start(vec![WatchSpec::tree(f.0.clone(),vec![2])]).unwrap();
    let before=broker.versions().unwrap();
    fs::read(&file).unwrap();fs::write(f.0.join(".creator/conversations.json.write.lock"),b"lock").unwrap();
    // A lock directory with its owner record (`processGenerationLock`): JSON
    // the census would hash if it walked into names holding `.lock`.
    fs::create_dir(f.0.join(".creator/conversations.json.lock")).unwrap();fs::write(f.0.join(".creator/conversations.json.lock/owner.json"),b"{}").unwrap();
    fs::create_dir(f.0.join(".tmp-private")).unwrap();fs::write(f.0.join(".tmp-private/transient.json"),b"pending").unwrap();
    past_a_tree_period(&broker);assert_eq!(broker.versions().unwrap(),before);
}
#[test] fn missing_tree_creation_and_recreation_are_observed() {
    let f=Fixture::new();let root=f.0.join("later");
    let broker=StateNotifications::start(vec![WatchSpec::tree(root.clone(),vec![2,4])]).unwrap();
    fs::create_dir(&root).unwrap();fs::write(root.join("conversations.json"),b"[]").unwrap();await_change(&broker,2,0);
    let before=broker.versions().unwrap()[2];fs::remove_dir_all(&root).unwrap();await_change(&broker,2,before);
    let before=broker.versions().unwrap()[2];fs::create_dir(&root).unwrap();fs::write(root.join("conversations.json"),b"[1]").unwrap();await_change(&broker,2,before);
}
#[test] fn invalid_watch_specs_refuse_instead_of_claiming_notification_coverage() {
    assert!(StateNotifications::start(vec![WatchSpec::file(PathBuf::from("relative.json"),vec![0])]).is_err());
    // A source id past the list (six sources then; eleven now) is refused.
    let f=Fixture::new();assert!(StateNotifications::start(vec![WatchSpec::file(f.0.join("state"),vec![crate::proxy::state_notifications::SOURCES.len()])]).is_err());
}

#[test] fn external_folder_deletion_and_replacement_invalidate_without_traversing_project_content() {
    let f=Fixture::new();let registry=f.0.join("registry");fs::create_dir_all(registry.join("cws_a/.creator")).unwrap();
    let external=f.0.join("external");fs::create_dir(&external).unwrap();
    fs::write(registry.join("cws_a/.creator/workspace-root.json"),serde_json::json!({"schemaVersion":2,"rootDir":external}).to_string()).unwrap();
    let broker=StateNotifications::start(vec![WatchSpec::tree(registry,vec![2,3,4])]).unwrap();
    let before=broker.versions().unwrap()[2];fs::remove_dir(&external).unwrap();await_change(&broker,2,before);
    let before=broker.versions().unwrap()[2];fs::create_dir(&external).unwrap();await_change(&broker,2,before);
    let before=broker.versions().unwrap();fs::write(external.join("project.json"),b"opaque project data").unwrap();
    scans(&broker,2);assert_eq!(broker.versions().unwrap(),before);
}

#[test] fn failed_or_expired_producer_health_revokes_coverage_and_recovery_resynchronizes() {
    use std::collections::BTreeMap;
    let f=Fixture::new();let signals=f.0.join(".state-notifications");fs::create_dir(&signals).unwrap();let health=signals.join("producer-health.json");
    fs::write(&health,serde_json::json!({"pid":std::process::id(),"failed":false}).to_string()).unwrap();
    let env=BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),f.0.to_string_lossy().into_owned()),("CODEVALANCHE_WORKSPACE_ROOT".into(),f.0.join("workspaces").to_string_lossy().into_owned()),("CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(),f.0.join("agent").to_string_lossy().into_owned())]);
    let broker=StateNotifications::for_profile(&env,&f.0.join("settings.json")).unwrap();
    fs::write(&health,serde_json::json!({"pid":std::process::id(),"failed":true}).to_string()).unwrap();
    scans(&broker,2);assert!(broker.versions().is_none(),"failed publisher must resume legacy polling");
    fs::write(&health,serde_json::json!({"pid":std::process::id(),"failed":false}).to_string()).unwrap();
    scans(&broker,2);assert!(broker.versions().is_some());
    let file=fs::OpenOptions::new().write(true).open(&health).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(std::time::SystemTime::now()-Duration::from_secs(5))).unwrap();
    scans(&broker,2);assert!(broker.versions().is_none(),"silent producer stalls must resume polling");
    use crate::sidecar_supervisor::{SidecarStatus,SidecarPhase,SidecarReason,demand::{NodeDemand,DemandConfig}};
    use std::sync::Arc;
    let demand=NodeDemand::new(DemandConfig::from_values(Some("1"),None),false,Arc::new(||Ok(())),Arc::new(||Ok(())));
    broker.bind_sidecar_status(Some(Arc::new(SidecarStatus::pinned(SidecarPhase::Stopped,SidecarReason::Shutdown))),Some(demand.clone()));
    scans(&broker,2);assert!(broker.versions().is_some(),"intentional Node sleep does not invalidate a kept observation");
    demand.stop();scans(&broker,2);assert!(broker.versions().is_none(),"a stopped backend cannot masquerade as intentional sleep");
    let entered=Arc::new(std::sync::Barrier::new(2));let release=Arc::new(std::sync::Barrier::new(2));
    let signal=entered.clone();let wait=release.clone();
    let mut config=DemandConfig::from_values(Some("1"),None);config.idle_timeout=Duration::ZERO;
    let sleeping=NodeDemand::new(config,true,Arc::new(||Ok(())),Arc::new(move||{signal.wait();wait.wait();Ok(())}));
    sleeping.set_observer(Arc::new(||crate::sidecar_supervisor::demand::IdleObservation::Idle));
    broker.bind_sidecar_status(Some(Arc::new(SidecarStatus::pinned(SidecarPhase::Stopped,SidecarReason::Shutdown))),Some(sleeping.clone()));
    let worker=thread::spawn(move||sleeping.try_sleep(Instant::now()).unwrap());entered.wait();
    scans(&broker,2);let retained=broker.versions().is_some();release.wait();assert!(worker.join().unwrap());
    assert!(retained,"a committed sleep with PID0 must not make UI fallback wake Node again");
}

#[test] fn a_running_workers_lease_heartbeat_does_not_wake_every_observer_twice_a_second() {
    let f=Fixture::new();let leases=f.0.join("worker-leases");fs::create_dir(&leases).unwrap();
    let lease=leases.join("run_a.worker.json");fs::write(&lease,b"{}").unwrap();
    let broker=StateNotifications::start(vec![WatchSpec::tree(f.0.clone(),vec![2,3,4])]).unwrap();
    scans(&broker,2);let before=broker.versions().unwrap();
    for beat in 0..4 { fs::write(&lease,format!("{{\"beat\":{beat}}}")).unwrap();scans(&broker,1); }
    past_a_tree_period(&broker);
    assert_eq!(broker.versions().unwrap(),before,"a liveness heartbeat is not unread, running or automation state");
    fs::write(f.0.join("events.jsonl"),b"{}\n").unwrap();await_change(&broker,3,before[3]);
}
