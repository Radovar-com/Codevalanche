use super::*;
use crate::{HttpResponse, SecretCustody, TransportError};
use std::sync::mpsc;

#[derive(Clone)]
pub(super) struct StartGate {
    open: Arc<(Mutex<bool>, std::sync::Condvar)>,
    finished: Option<mpsc::Sender<()>>,
}

impl StartGate {
    pub(super) fn new(open: Arc<(Mutex<bool>, std::sync::Condvar)>) -> Self {
        Self {
            open,
            finished: None,
        }
    }

    pub(super) fn wait(self) -> Option<mpsc::Sender<()>> {
        let open = self.open.0.lock().unwrap_or_else(|e| e.into_inner());
        let (open, _) = self
            .open
            .1
            .wait_timeout_while(open, std::time::Duration::from_secs(10), |open| !*open)
            .unwrap_or_else(|e| e.into_inner());
        assert!(*open, "test did not release the queued download");
        self.finished
    }
}

struct Offline;
impl crate::HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("no transport call is expected")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("offline".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("offline".into())
    }
}

fn fixture() -> (tempfile::TempDir, Context, Value, CatalogEntry) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(
        dir.path().into(),
        BTreeMap::new(),
        1_793_145_600_000,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    let artifact = json!({
        "repoId":"fixture/model", "file":"model.gguf", "quant":"Q4_K_M",
        "sha256":"a".repeat(64), "sizeBytes":1000, "revision":"b".repeat(40),
        "displayName":"Fixture", "architecture":null, "licenseId":"apache-2.0"
    });
    let entry = browse_entry(&browse::artifact_spec(&artifact, ctx.now_ms).unwrap()).unwrap();
    (dir, ctx, artifact, entry)
}

#[test]
fn status_keeps_missing_vision_part() {
    let (_dir, ctx, ..) = fixture();
    let entry = load_catalog().unwrap().into_iter().find(|e| e.vision_adapter().is_some()).unwrap();
    let adapter = entry.vision_adapter().unwrap();
    let store = model_store(&ctx).unwrap();
    let installed = transfer::final_model_dir(&store, &entry);
    fs::create_dir_all(&installed).unwrap();
    fs::write(installed.join(&entry.file), b"weights").unwrap();
    storage::write_json_atomic(&installed.join("model.json"),
        &json!({"modelId":entry.model_id,"tag":entry.tag,"sha256":entry.sha256,"file":entry.file})).unwrap();
    let first = transfer::staging_partial_path(&store, &entry);
    fs::create_dir_all(first.parent().unwrap()).unwrap();
    let part = first.with_file_name(format!("{}.part", adapter.sha256));
    fs::write(&part, b"adapter prefix").unwrap();
    let runtime = EngineRuntime::new();
    for _ in 0..2 {
        assert!(runtime.jobs(&ctx).is_empty(), "background repair is not a user download");
        assert_eq!(fs::read(&part).unwrap(), b"adapter prefix");
    }
}

#[test]
fn interrupted_update_survives_restart() {
    let (_dir, mut ctx, ..) = fixture();
    let entry = load_catalog().unwrap().into_iter().find(|e| e.extra_parts.is_empty()).unwrap();
    let store = model_store(&ctx).unwrap();
    let installed = transfer::final_model_dir(&store, &entry);
    fs::create_dir_all(&installed).unwrap();
    fs::write(installed.join(&entry.file), b"old").unwrap();
    storage::write_json_atomic(&installed.join("model.json"),
        &json!({"modelId":entry.model_id,"tag":entry.tag,"sha256":"e".repeat(64),"file":entry.file})).unwrap();
    let part = transfer::staging_partial_path(&store, &entry);
    fs::create_dir_all(part.parent().unwrap()).unwrap();
    fs::write(&part, b"new prefix").unwrap();
    let runtime = EngineRuntime::new();
    let mut value = job_owner::queued(&entry, "update", None, ctx.now_ms);
    value["status"] = json!("failed");
    value["finishedAt"] = value["updatedAt"].clone();
    runtime.jobs.lock().unwrap().insert((ctx.user_data.clone(), entry.model_id.clone()), Job {
        value: Arc::new(Mutex::new(value)), control: TransferControl::new(),
        order: next_job_order(), active: Arc::default(),
    });
    ctx.now_ms += 11 * 60 * 1000;
    for owner in [&runtime, &EngineRuntime::new()] {
        let jobs = owner.jobs(&ctx);
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["action"], "update");
        assert_eq!(jobs[0]["status"], "paused");
        assert_eq!(jobs[0]["completedBytes"], 10);
        assert_eq!(fs::read(&part).unwrap(), b"new prefix");
        assert_eq!(fs::read(installed.join(&entry.file)).unwrap(), b"old");
    }
}

#[test]
fn complete_staging_is_resumable() {
    let (_dir, ctx, artifact, entry) = fixture();
    let spec = browse::artifact_spec(&artifact, ctx.now_ms).unwrap();
    update_browse_register(&ctx, &entry.model_id, Some(spec)).unwrap();
    let store = model_store(&ctx).unwrap();
    let part = transfer::staging_partial_path(&store, &entry);
    fs::create_dir_all(part.parent().unwrap()).unwrap();
    fs::write(&part, vec![7; entry.size_bytes as usize]).unwrap();
    let jobs = EngineRuntime::new().jobs(&ctx);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0]["status"], "paused");
    assert_eq!(jobs[0]["completedBytes"], entry.size_bytes);
    assert_eq!(jobs[0]["percent"], 99);
    assert!(part.is_file());
    assert!(!transfer::final_model_dir(&store, &entry).join("model.json").exists());
}

fn poison<T>(lock: &Mutex<T>) {
    let result = std::panic::catch_unwind(|| {
        let _held = lock.lock().unwrap();
        panic!("synthetic lock failure");
    });
    assert!(result.is_err() && lock.is_poisoned());
}

#[test]
fn poisoned_job_refuses_retry_without_poisoning_the_owner() {
    let (_dir, ctx, _, entry) = fixture();
    let owner = EngineRuntime::new();
    let value = Arc::new(Mutex::new(json!({"status":"paused"})));
    poison(&value);
    let key = (ctx.user_data.clone(), entry.model_id.clone());
    owner.jobs.lock().unwrap().insert(
        key.clone(),
        Job {
            value: Arc::clone(&value),
            control: TransferControl::new(),
            order: next_job_order(),
            active: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        },
    );
    let error = owner.download(&ctx, entry, "retry", None).unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (409, "local_models_busy")
    );
    assert!(Arc::ptr_eq(&owner.jobs.lock().unwrap()[&key].value, &value));
}

#[test]
fn poisoned_owner_refuses_pause_and_cancel_before_cleanup() {
    let (_dir, ctx, _, entry) = fixture();
    let owner = EngineRuntime::new();
    let path = browse_installs::path(&ctx.user_data);
    let register =
        json!({"format":browse_installs::FORMAT,"installs":[{"modelId":entry.model_id}]});
    storage::write_json_atomic(&path, &register).unwrap();
    poison(&owner.jobs);
    for action in ["pause", "cancel"] {
        let error = owner
            .execute(&ctx, action, Some(&entry), &json!({}))
            .unwrap_err();
        assert_eq!(
            (error.status, error.code.as_str()),
            (409, "local_models_busy")
        );
        assert_eq!(storage::read_json(&path).unwrap().as_ref(), Some(&register));
    }
}

#[test]
fn invalid_discovery_register_is_rejected_without_rewriting_or_queuing() {
    let (_dir, ctx, artifact, _) = fixture();
    let owner = EngineRuntime::new();
    let path = browse_installs::path(&ctx.user_data);
    let body = json!({"artifact":artifact});
    for register in [
        json!({"format":"unknown","installs":[]}),
        json!({"format":browse_installs::FORMAT}),
        json!({"format":browse_installs::FORMAT,"installs":{}}),
        json!({"format":browse_installs::FORMAT,"installs":null}),
    ] {
        storage::write_json_atomic(&path, &register).unwrap();
        let error = owner
            .execute(&ctx, "install_browse_model", None, &body)
            .unwrap_err();
        assert_eq!(
            (error.status, error.code.as_str()),
            (409, "local_models_corrupt")
        );
        assert_eq!(
            error.message,
            "The discovered model register has an unsupported format."
        );
        remove_from_browse_register(&ctx, "fixture").unwrap();
        assert_eq!(storage::read_json(&path).unwrap(), Some(register));
        assert!(owner.jobs.lock().unwrap().is_empty());
    }
    fs::write(&path, b"{").unwrap();
    let error = owner
        .execute(&ctx, "install_browse_model", None, &body)
        .unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (409, "local_models_corrupt")
    );
    assert_eq!(
        error.message,
        "The discovered model register is unreadable."
    );
    remove_from_browse_register(&ctx, "fixture").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"{");
    assert!(owner.jobs.lock().unwrap().is_empty());
}

#[test]
fn discovery_publishes_before_queueing_and_only_replaces_the_selected_model() {
    let (_dir, ctx, artifact, entry) = fixture();
    let owner = EngineRuntime::new();
    let path = browse_installs::path(&ctx.user_data);
    remove_from_browse_register(&ctx, &entry.model_id).unwrap();
    assert!(!path.exists());
    let spec = browse::artifact_spec(&artifact, ctx.now_ms).unwrap();
    let body = json!({"artifact":artifact});
    let other = json!({"modelId":"another"});
    let stale = json!({"modelId":entry.model_id,"stale":true});
    let initial = json!({
        "format":browse_installs::FORMAT, "metadata":42,
        "installs":[stale,other,stale]
    });
    storage::write_json_atomic(&path, &initial).unwrap();
    poison(&owner.jobs);
    let error = owner
        .execute(&ctx, "install_browse_model", None, &body)
        .unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (409, "local_models_busy")
    );
    let mut expected = initial;
    expected["installs"] = json!([other, spec]);
    assert_eq!(storage::read_json(&path).unwrap().as_ref(), Some(&expected));
    remove_from_browse_register(&ctx, &entry.model_id).unwrap();
    expected["installs"] = json!([other]);
    assert_eq!(storage::read_json(&path).unwrap(), Some(expected));
}

#[test]
fn queued_reply_matches_the_published_job_and_duplicate_requests_reuse_it() {
    let (_dir, ctx, _, entry) = fixture();
    let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let mut owner = EngineRuntime::with_queued_start_gate(Arc::clone(&gate));
    let (finished, completion) = mpsc::channel();
    owner.start_gate.as_mut().unwrap().finished = Some(finished);
    let key = (ctx.user_data.clone(), entry.model_id.clone());
    let first = owner.download(&ctx, entry.clone(), "pull", None).unwrap();
    let value = Arc::clone(&owner.jobs.lock().unwrap()[&key].value);
    let queued = value.lock().unwrap().clone();
    let retry = owner.download(&ctx, entry.clone(), "retry", None).unwrap();
    let same_queued_job = Arc::ptr_eq(&value, &owner.jobs.lock().unwrap()[&key].value);
    {
        let mut current = value.lock().unwrap();
        current["status"] = json!("running");
        current["completedBytes"] = json!(125);
    }
    let resume = owner.download(&ctx, entry.clone(), "resume", None).unwrap();
    let (published, active) = {
        let jobs = owner.jobs.lock().unwrap();
        let job = &jobs[&key];
        job.control.pause.store(true, Ordering::Release);
        (Arc::clone(&job.value), Arc::clone(&job.active))
    };
    assert_eq!(active.load(Ordering::Acquire), 1);
    assert_eq!(completion.try_recv(), Err(mpsc::TryRecvError::Empty));
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    completion
        .recv_timeout(std::time::Duration::from_secs(3))
        .expect("queued download did not finish");
    assert_eq!(active.load(Ordering::Acquire), 0);
    assert!(same_queued_job && Arc::ptr_eq(&value, &published));
    assert_eq!(first["job"], queued);
    assert_eq!(first["job"]["status"], "queued");
    assert_eq!(retry["job"], first["job"]);
    assert_eq!(
        first["message"],
        format!("{} download started.", entry.label)
    );
    assert_eq!(retry["message"], format!("{} retrying.", entry.label));
    assert_eq!(resume["job"], *published.lock().unwrap());
    assert_eq!(resume["job"]["completedBytes"], 125);
    assert_eq!(resume["message"], format!("{} resuming.", entry.label));
}
