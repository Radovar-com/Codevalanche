// FN-2's CLI census from the run owner (`readCodevalancheHarnessActiveCli`):
// only a live worker holds its harness's CLI; a journal run without one does not.
include!("support/run_runtime.rs");
#[test]
fn only_a_live_worker_holds_its_harness_cli() {
    let (_temp, rt, ctx, run, _log) = execution_fixture(Arc::new(ParkedActor), false);
    // The run is in the journal and not ended, but no worker runs it here.
    assert_eq!(rt.cli_in_use("claude"), Ok(false));
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.retained, "the parked fixture keeps its worker");
    // The exact model choice names claude-code: Claude is in use, Codex is not.
    assert_eq!(rt.cli_in_use("claude"), Ok(true));
    assert_eq!(rt.cli_in_use("codex"), Ok(false));
    rt.revoke(&run).unwrap();
    let started = std::time::Instant::now();
    while rt.execution_status(&ctx, &run).unwrap().retained {
        assert!(started.elapsed().as_secs() < 10);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(rt.cli_in_use("claude"), Ok(false));
}

// Private integration probe. Only the data port is compiled, without a desktop shell.
#[path = "../../../../src-tauri/src/native_ai_connections_activity.rs"]
mod native_ai_connections_activity;

mod native_update {
    use super::*;
    use codevalanche_ai_connections as connections;
    use connections::qualification::{QualificationService, UpdateLeaseGate};
    use std::{sync::mpsc, time::Duration};

    struct Offline;
    impl connections::HttpTransport for Offline {
        fn execute(&self, _: connections::HttpRequest) -> Result<connections::HttpResponse, connections::TransportError> {
            Err(connections::TransportError::Upstream)
        }
    }
    impl connections::SecretCustody for Offline {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("offline".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("offline".into()) }
    }

    struct IdleAfterAnswer {
        tasks: usize,
        started: mpsc::Sender<()>,
        retired: mpsc::Sender<bool>,
        finish: Mutex<Option<mpsc::Receiver<()>>>,
    }
    impl ActorFactory for IdleAfterAnswer {
        fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
            let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
            let (done, completion) = mpsc::channel();
            let finish = self.finish.lock().unwrap().take().unwrap();
            let started = self.started.clone();
            let retired = self.retired.clone();
            let tasks = self.tasks;
            std::thread::spawn(move || {
                started.send(()).unwrap();
                finish.recv_timeout(Duration::from_secs(10)).unwrap();
                inbox.set_retained(true);
                inbox.completed_answer.store(true, std::sync::atomic::Ordering::Release);
                resources.sink.commit(json!({"kind":"actor_parked","sessionId":"fixture-session",
                    "taskCount":tasks,"answer":"Done","answerComplete":true,
                    "result":{"answer":"Done","liveTasks":vec![json!({"id":"fixture"}); tasks]}})).unwrap();
                // The second signal follows revoke. Check the real actor flag before completion.
                finish.recv_timeout(Duration::from_secs(10)).unwrap();
                let requested = inbox.retire_requested();
                retired.send(requested).unwrap();
                assert!(requested);
                let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: true, failure: None });
            });
            Ok(RunningActor { handle, completion })
        }
    }

    fn defers_when_parked(tasks: usize) -> bool {
        defers_on_route(tasks, false)
    }

    fn defers_on_route(tasks: usize, through_port: bool) -> bool {
        let (started, ready) = mpsc::channel();
        let (finish, release) = mpsc::channel();
        let (retired, observed) = mpsc::channel();
        let actor = IdleAfterAnswer { tasks, started, retired, finish: Mutex::new(Some(release)) };
        let (root, runtime, ctx, id, _) = execution_fixture(Arc::new(actor), false);
        let owner: Arc<dyn connections::qualification::CliActivity> = runtime.clone();
        let activity: Arc<dyn connections::qualification::CliActivity> = if through_port {
            let port = Arc::new(native_ai_connections_activity::ActivityPort::default());
            port.attach(&owner);
            port
        } else {
            owner.clone()
        };
        let service = QualificationService::with_activity(activity, Arc::new(UpdateLeaseGate::new()));
        let profile = root.path().join("offline");
        std::fs::create_dir_all(&profile).unwrap();
        let local = connections::Context::new(profile, Default::default(), 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
        let busy = || {
            let mut request = connections::Request::new("GET", "/api/codevalanche-desktop/providers/qualification/updates/active", connections::json::Value::Null);
            request.query.insert("cliId".into(), "claude".into());
            let response = service.handle(&local, &request).unwrap();
            assert_eq!(response.status, 200);
            serde_json::from_slice::<Value>(&response.body).unwrap()["inUse"].as_bool().unwrap()
        };
        runtime.execute(&ctx, &id).unwrap();
        ready.recv_timeout(Duration::from_secs(10)).unwrap();
        let running = busy();
        finish.send(()).unwrap();
        assert!(wait_settled(&runtime, &ctx, &id).retained);
        let general = runtime.cli_in_use("claude");
        let deferred = busy();
        let request = connections::Request::new("POST", "/api/codevalanche-desktop/providers/qualification/updates/active",
            connections::json::json!({"cliId":"claude"}));
        let lease = service.handle(&local, &request).unwrap();
        runtime.revoke(&id).unwrap();
        finish.send(()).unwrap();
        assert!(observed.recv_timeout(Duration::from_secs(10)).unwrap());
        assert!(running, "a foreground turn must defer an update");
        assert_eq!(general, Ok(true));
        assert_eq!(lease.status, 409, "a retained worker still blocks exclusive replacement");
        deferred
    }

    #[test]
    fn retained_claude_is_in_use_but_idle_for_native_update() {
        assert!(!defers_when_parked(0));
    }

    #[test]
    fn desktop_activity_port_preserves_the_native_update_decision() {
        assert!(defers_on_route(1, true));
        assert!(!defers_on_route(0, true));
    }

    #[test]
    fn background_claude_tasks_still_defer_native_update() {
        assert!(defers_when_parked(1));
    }
}
